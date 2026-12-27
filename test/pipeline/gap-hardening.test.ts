import { afterEach, expect, it, vi } from "vitest";
import { PiAgentSession } from "../../src/agent/pi-session.js";
import { ModelRequestBudget } from "../../src/agent/model-request-budget.js";
import { gapModelBudget, PiStageAgent, type StageAgent } from "../../src/compiler/pipeline/agent.js";
import { dependencySupport } from "../../src/compiler/life-dependencies.js";
import { summarizeGapRounds } from "../../src/compiler/pipeline/compile.js";
import { closureFailureSummary } from "../../src/compiler/pipeline/closure.js";
import { gapsStage, planGapScopes, type GapItem } from "../../src/compiler/pipeline/gaps.js";
import { gateOf, releaseHeldScope, runStage, type StageDefinition } from "../../src/compiler/pipeline/runner.js";
import { boundEvents, scenesStage } from "../../src/compiler/pipeline/scenes.js";
import { emptyUsage, type ScopeReceipt } from "../../src/compiler/pipeline/store.js";
import { loadPipelineView } from "../../src/compiler/pipeline/view.js";
import { CompilerValidator } from "../../src/compiler/validator.js";
import { TraceStore } from "../../src/trace/store.js";
import { CanonicalModelStore, ProposalStore } from "../../src/world/canonical-model.js";
import { SEMANTIC_EFFECT_VERSION } from "../../src/world/semantic-effect.js";
import { identifiedWorkspace, pipelineWorkspace, scenedWorkspace, stageContext } from "./fixture.js";

vi.setConfig({ testTimeout: 60_000 });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

it("shows an unavailable entry assessment ahead of a long list of held scopes", () => {
  const issues = Array.from({ length: 24 }, (_, index) => `scope ${index} held for host review`);
  issues.push("entry assessment unavailable: SEMANTIC_EFFECT_TIME_MISMATCH");
  const message = closureFailureSummary({ issues, admission: null });
  expect(message).toContain("SEMANTIC_EFFECT_TIME_MISMATCH");
  expect(message).toContain("24 held or unfinished scopes");
});

it("keeps a committed occurrence and its effect time intact across failed beat and resolution retries", async () => {
  const { root, source, cleanup } = await scenedWorkspace();
  cleanups.push(cleanup);
  const ctx = stageContext(root, source.id, async () => undefined, source.bytes);
  const canon = new CanonicalModelStore(root);
  const event = (await canon.listEvents()).find(item => item.id === "event-walk-north-gate")!;
  const effect = { ontologyVersion: SEMANTIC_EFFECT_VERSION, id: "effect-walk", canonicalEventId: event.id,
    subjectEntityId: "char-lin-qi", kind: "state-change", args: { field: "character.location", value: "loc-north-gate" },
    validTime: event.storyTime, lowering: { status: "unmapped", reason: "missing-execution" }, evidence: event.evidence } as const;
  await canon.putSemanticEffect(effect);
  const validator = new CompilerValidator(canon);
  const changed = { kind: "unknown" };
  expect((await validator.validate("canonical-event", { ...event, storyTime: changed })).errors)
    .toContainEqual(expect.objectContaining({ code: "SEMANTIC_EFFECT_TIME_MISMATCH", path: "storyTime" }));
  expect((await validator.validate("semantic-effect", { ...effect, validTime: changed })).errors)
    .toContainEqual(expect.objectContaining({ code: "SEMANTIC_EFFECT_TIME_MISMATCH", path: "validTime" }));
  const before = await loadPipelineView(root, source.id);
  const mention = [...boundEvents(before)].find(([, id]) => id === event.id)![0];
  const scope = (await scenesStage.plan(ctx, before))[0]!;
  const tools = scenesStage.tools(ctx, scope, { calls: 0, finished: false });
  const call = async (name: string, input: unknown) =>
    (await tools.find(tool => tool.name === name)!.execute("test", input as never, undefined, undefined, undefined as never)).details;
  const beat = { id: event.id, title: event.title, mentions: [mention], storyTime: event.storyTime,
    participants: [{ entity: "char-lin-qi", role: "agent" }, { entity: "char-mo-yan", role: "theme" }], effects: event.observedOutcome.operations };
  expect(await call("propose_beats", { items: [{ ...beat, id: "duplicate" }, { ...beat, storyTime: changed }] }))
    .toMatchObject({ proposed: [], failed: [{ index: 0, error: expect.stringContaining(event.id) }, { index: 1, error: expect.stringContaining("effect-walk") }] });
  expect(await call("resolve_event_mentions", { items: [
    { mention, status: "resolved", event: "event-hurry", rationale: "Change owner." },
    { mention, status: "non-referential", rationale: "Erase owner." },
  ] })).toMatchObject({ resolved: [], failed: [{ index: 0 }, { index: 1 }] });
  const after = await loadPipelineView(root, source.id);
  expect(after.bundle.compilerSnapshot.eventResolutions).toEqual(before.bundle.compilerSnapshot.eventResolutions);
  expect(after.bundle.canonical.events).toEqual(before.bundle.canonical.events);
  expect(await call("propose_beats", { items: [beat] })).toMatchObject({ proposed: [event.id], failed: [], convergenceIssues: [] });
});

it("quarantines a gap noChange before replacing the beat or writing a disposition", async () => {
  const { root, source, cleanup } = await scenedWorkspace();
  cleanups.push(cleanup);
  const ctx = stageContext(root, source.id, async () => undefined, source.bytes);
  const view = await loadPipelineView(root, source.id);
  const event = view.bundle.canonical.events.find(e => e.id === "event-walk-north-gate")!;
  const mention = [...boundEvents(view)].find(([, id]) => id === event.id)![0];
  const scope = (await scenesStage.plan(ctx, view))[0]!;
  const tool = scenesStage.tools(ctx, { ...scope, id: "gaps-test" }, { calls: 0, finished: false }).find(t => t.name === "propose_beats")!;
  const change = { id: event.id, title: event.title, mentions: [mention], storyTime: event.storyTime,
    participants: [{ entity: "char-lin-qi", role: "agent" }, { entity: "char-mo-yan", role: "theme" }],
    effects: [], noChange: "Erase this destination." };
  const response = await tool.execute("test", { items: [change] } as never, undefined, undefined, undefined as never);
  expect(response.details).toMatchObject({ proposed: [], failed: [{ index: 0, error: expect.stringContaining("GAP_REPAIR_REGRESSION") }] });
  const after = await loadPipelineView(root, source.id);
  expect(after.bundle.canonical.events).toEqual(view.bundle.canonical.events);
  expect(after.bundle.compilerSnapshot.eventResolutions).toEqual(view.bundle.compilerSnapshot.eventResolutions);
  expect(after.dispositions).toEqual(view.dispositions);
  const drafts = new ProposalStore(root);
  expect(await drafts.list("pending", source.id)).toEqual([]);
  expect(await drafts.list("rejected", source.id)).toContainEqual(expect.objectContaining({ kind: "canonical-event" }));
});

it("isolates an unsupported classification for review without spending a model attempt", async () => {
  const { root, source, cleanup } = await pipelineWorkspace();
  cleanups.push(cleanup);
  const ctx = stageContext(root, source.id, async () => { throw new Error("Unexpected model retry"); }, source.bytes);
  const range = { startByte: 0, endByte: source.bytes };
  const { reviewOnly } = dependencySupport({ kind: "identity", aspect: "attempt" });
  expect(reviewOnly).toContain("identity/attempt");
  expect(dependencySupport({ kind: "transfer", aspect: "attempt" }).reviewOnly).toBeUndefined();
  const scopes = planGapScopes(source.id, [
    { key: "life-identity-0-4", layer: "world", describe: "invalid combination", range, reviewOnly },
    { key: "life-transfer-1-5", layer: "world", describe: "witness", range },
  ], []);
  expect(scopes).toHaveLength(2);
  const run = vi.spyOn(ctx.agent, "run");
  const summary = await runStage({ ...gapsStage, plan: () => [scopes[0]!],
    gate: () => gateOf([{ id: "missing", passed: false, detail: "unsupported" }]) }, ctx);
  expect(summary.held).toEqual([scopes[0]!.id]);
  expect(await ctx.store.receipt(scopes[0]!.id)).toMatchObject({ attempts: 0, status: "held", error: reviewOnly });
  expect(run).not.toHaveBeenCalled();
});

it("reserves a mention as soon as its first beat is staged and exposes the host schemas", async () => {
  const { root, source, cleanup } = await identifiedWorkspace();
  cleanups.push(cleanup);
  const ctx = stageContext(root, source.id, async () => undefined, source.bytes);
  const view = await loadPipelineView(root, source.id);
  const scope = (await scenesStage.plan(ctx, view))[0]!;
  const tools = scenesStage.tools(ctx, scope, { calls: 0, finished: false });
  const tool = (name: string) => tools.find(item => item.name === name)!;
  const call = async (name: string, input: unknown) =>
    (await tool(name).execute("test", input as never, undefined, undefined, undefined as never)).details;
  const mention = view.bundle.compilerSnapshot.annotations.find(a => a.annotationType === "event-mention" && a.trigger === "走向")!;
  const beat = { title: "走向北门", mentions: [mention.id], storyTime: { kind: "unknown" },
    participants: [{ entity: "char-lin-qi", role: "agent" }], noChange: "Arrival is not stated." };
  expect(await call("propose_beats", { items: [{ ...beat, id: "walk" }, { ...beat, id: "walk-again" }] }))
    .toMatchObject({ proposed: ["walk"], failed: [{ index: 1, error: expect.stringContaining("walk") }] });
  expect(JSON.stringify(tool("propose_beats").parameters)).toContain("character.location");
  expect(JSON.stringify(tool("propose_beats").parameters)).toContain("ordinal");
  const schema = await call("describe_artifact", { kind: "event-relation" });
  expect(schema).toMatchObject({ schema: { required: expect.arrayContaining(["fromEventId", "toEventId", "operationality"]) } });
  expect(JSON.stringify(schema)).toContain("motivates");
  expect(await call("propose_entities", { items: [{ id: "both", kind: "character", canonicalName: "林岐与墨砚" }] }))
    .toMatchObject({ proposed: 0, failed: [{ error: expect.stringContaining("group") }] });
});

it("batches at most six targets per family and scene without bypassing a prior review on partial progress", () => {
  const range = { startByte: 0, endByte: 100 };
  const events: GapItem[] = Array.from({ length: 7 }, (_, index) => ({
    key: "world:key-event:e" + index, layer: "world", describe: "event " + index, range, segmentId: "one",
  }));
  const scopes = planGapScopes("src", [...events, { ...events[0]!, key: "life-duty-22-35" },
    { ...events[1]!, key: "world:key-event:e8", segmentId: "two" }], []);
  expect(scopes.map(scope => scope.items.length - 1)).toEqual([6, 1, 1, 1]);
  const first = scopes[0]!;
  const previous: ScopeReceipt = { id: first.id, range, items: first.items, stage: "gaps", status: "held", attempts: 1,
    startedAt: new Date().toISOString(), traceRunIds: [], usage: emptyUsage() };
  for (const status of ["held", "running"] as const) {
    const replanned = planGapScopes("src", events.slice(4), [{ ...previous, status }]);
    expect(replanned).toHaveLength(2);
    expect(replanned[0]).toMatchObject({ id: first.id, items: ["world:key-event:e4", "world:key-event:e5", "segment:one"] });
    expect(replanned[1]!.id).toBe(scopes[1]!.id);
  }
});

it("rechecks each target and gives key-event repairs the live binding, relation types and legal disposition", async () => {
  const { root, source, cleanup } = await scenedWorkspace();
  cleanups.push(cleanup);
  const ctx = stageContext(root, source.id, async () => undefined, source.bytes);
  const view = await loadPipelineView(root, source.id);
  const scope = (await gapsStage.plan(ctx, view)).find(item => item.items.includes("world:key-event:event-walk-north-gate"))!;
  const prompt = gapsStage.prompt(ctx, view, scope);
  expect(prompt).toContain("causality.conditioned-key-events");
  expect(prompt).toContain("motivates");
  expect(prompt).toContain("第七声钟前");
  expect(gapsStage.tools(ctx, scope, { calls: 0, finished: false }).map(tool => tool.name)).not.toContain("propose_beats");
  const partial = { ...scope, items: ["world:key-event:already-closed", ...scope.items] };
  const gate = await gapsStage.gate(ctx, view, partial);
  expect(gate.passed).toBe(false);
  expect(gate.checks[0]!.detail).toContain("event-walk-north-gate");
  expect(gate.checks[0]!.detail).not.toContain("already-closed");
  await ctx.store.recordDispositions([{ measureId: "causality.conditioned-key-events", subject: "event:event-walk-north-gate",
    verdict: "unconditioned", scopeId: scope.id, rationale: "Reviewed the scene." }]);
  expect((await gapsStage.gate(ctx, await loadPipelineView(root, source.id), partial)).passed).toBe(true);
});

it("records the failed Pi trace when the gap budget prevents another model call", async () => {
  const { root, source, cleanup } = await pipelineWorkspace();
  cleanups.push(cleanup);
  const create = vi.spyOn(PiAgentSession, "create").mockImplementation(async options => {
    const budget = options.requestBudget;
    if (!(budget instanceof ModelRequestBudget)) throw new Error("Missing gap budget");
    for (let i = 0; i <= 12; i++) budget.beginCall({});
    throw new Error("Unexpected dispatch");
  });
  try {
    const result = await new PiStageAgent({ root }).run({
      stage: "gaps", sourceId: source.id, scopeId: "exercise-budget", tools: [], systemPrompt: "test", prompt: "test",
    });
    expect(result.budgetError).toContain("model-call limit");
    expect(await new TraceStore(root).getRun(result.traceRunId!)).toMatchObject({
      status: "failed", error: { code: "PIPELINE_GAP_BUDGET", retryable: false },
    });
  } finally { create.mockRestore(); }
});

it("halts runaway repairs, saves failed usage and traces, and totals every round including the last idle one", async () => {
  const budget = gapModelBudget();
  for (let i = 0; i < 12; i++) budget.beginCall({});
  expect(() => budget.beginCall({})).toThrow(/model-call limit/u);
  const { root, source, cleanup } = await pipelineWorkspace();
  cleanups.push(cleanup);
  const ctx = stageContext(root, source.id, async () => undefined, source.bytes);
  const usage = { ...emptyUsage(), requests: 12, cost: 0.125 };
  const run = vi.fn<StageAgent["run"]>(async () => ({ text: "", usage, traceRunId: "trace-budget", budgetError: "budget exhausted" }));
  const definition: StageDefinition = {
    stage: "gaps", plan: () => [{ id: "repair", items: ["life-duty-1-2"], title: "repair", range: { startByte: 0, endByte: source.bytes } }],
    tools: () => [], prompt: () => "", gate: () => gateOf([{ id: "gap", passed: false, detail: "still open" }]),
  };
  const first = await runStage(definition, { ...ctx, agent: { label: "limited", run } });
  expect(run).toHaveBeenCalledTimes(1);
  expect(await ctx.store.receipt("repair")).toMatchObject({ status: "held", attempts: 1, usage, error: "budget exhausted", traceRunIds: ["trace-budget"] });
  const idle = await runStage(definition, ctx);
  expect(summarizeGapRounds([first, idle])).toMatchObject({ usage, held: ["repair"] });
  await releaseHeldScope(ctx.store, "repair", "Reviewed");
  expect((await ctx.store.receipt("repair"))?.attempts).toBe(0);
  const released = await runStage(gapsStage, ctx, { scopeIds: ["repair"] });
  expect(released.skipped).toEqual(["repair"]);
  expect((await ctx.store.receipt("repair"))?.status).toBe("completed");
  expect(ctx.agent.runs).toHaveLength(0);
});
