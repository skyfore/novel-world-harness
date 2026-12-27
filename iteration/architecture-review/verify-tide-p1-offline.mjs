// Reviewed evidence for this particular frozen text. The compiler contains no book IDs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGapLoop, pipelineContext, STAGE_DEFINITIONS, runPipelineStage } from "../../src/compiler/pipeline/compile.ts";
import { loadPipelineView, measureView } from "../../src/compiler/pipeline/view.ts";
import { checkPipelineClosure } from "../../src/compiler/pipeline/closure.ts";
import { PreparedNovelCache } from "../../src/compiler/prepared-cache.ts";
import { probeEntryAction } from "../../src/compiler/entry-action-probe.ts";
import { workspaceStateDir } from "../../src/agent/runtime-paths.ts";
import { contentHash } from "../../src/world/canonical.ts";
import { createWorldBranch } from "../../src/world/instance.ts";
import { openWorkspaceWorld } from "../../src/world/workspace-runtime.ts";
import { executeSceneEvent } from "../../src/world/source-history.ts";

import { artifactTools, bindEvidence, buildAssertions } from "../../src/compiler/pipeline/artifacts.ts";
import { identityTools } from "../../src/compiler/pipeline/identity.ts";
import { ScopeText, windowUnits } from "../../src/compiler/pipeline/text.ts";
import { reconcileLife } from "../../src/compiler/life-dependencies.ts";
import { releaseHeldScope } from "../../src/compiler/pipeline/runner.ts";
import { repairExecution } from "../../src/compiler/pipeline/execution-repair.ts";
import { submitCanonical, convergeCanonical } from "../../src/compiler/pipeline/canon.ts";
import { EvidenceAssertionStore } from "../../src/compiler/evidence-assertions.ts";
import { characterModelSchema } from "../../src/world/actors.ts";
import { validateCharacterOntologyEvidenceAssertions } from "../../src/world/character-ontology.ts";
import { semanticEffectSchema, validateSemanticEffectEvidence } from "../../src/world/semantic-effect.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
assert.ok(process.argv[2], "Supply a frozen run directory containing book/ and home/.");
const src = path.resolve(process.argv[2]), filename = "tide-alliance.zh-CN.txt";
const bytes = fs.readFileSync(path.join(src, "book", filename));
assert.deepEqual(bytes, fs.readFileSync(path.join(repo, "fixtures/corpus/representative", filename)));
const hash = createHash("sha256").update(bytes).digest("hex"), id = hash.slice(0, 20);
const workspaces = fs.globSync(src + "/home/workspaces/v1/book-*");
assert.equal(workspaces.length, 1);
fs.mkdirSync(path.join(repo, "run-records"), { recursive: true });
const home = fs.mkdtempSync(path.join(repo, "run-records/p1-tide-"));
process.env.NWH_HOME = home;
const root = home + "/book", ws = workspaceStateDir(root);
assert.ok(ws.startsWith(home + "/"));
const copy = (from, to) => fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
copy(src + "/home/sources", home + "/sources");
for (const name of ["sources", "world"]) copy(workspaces[0] + "/" + name, ws + "/" + name);
copy(src + "/book", root);
const before = await loadPipelineView(root, id), source = before.source;

console.log(home);
assert.equal(hash, source.contentSha256);
let calls = 0;
const reports = [], options = { root, source, agent: { label: "offline", run() { calls++; throw Error("Unexpected provider request"); } },
  report: text => reports.push(text) };
const ctx = await pipelineContext(options);
assert.deepEqual(await repairExecution(ctx, before), []);
const initial = await loadPipelineView(root, id), c = initial.bundle.canonical;
const held = initial.receipts.filter(r => r.status === "held");
assert.equal(held.length, 8);
const reviews = await ctx.store.lifeReviews(source.bytes);
const baseline = reconcileLife(reviews, c);
const missing = baseline.filter(line => line.status === "missing");
assert.equal(missing.length, 8);
const players = ["char-ai-he", "char-bai-chuan"], [ai, bai] = players, cell = "artifact-chao-xi-dian-xin";
const event = key => c.events.find(e => e.id === key);
const scope = { id: "review-" + id, range: { startByte: 0, endByte: bytes.length }, items: [], title: "Review frozen evidence" };
const tools = [...identityTools(ctx, scope), ...artifactTools(ctx, scope)];
async function call(name, input) {
  const { details } = await tools.find(t => t.name === name).execute("offline-" + name, input);
  assert.deepEqual(details.failed ?? [], []);
  assert.deepEqual(details.convergenceIssues ?? [], []);
  return details;
}

// Resolve the set, its distributed members and the unnamed group without creating a fictional person.
await call("resolve_mentions", { items: [
  { mention: "em-127-133", status: "joint", candidates: players, rationale: "“两人”共同指同抵储藏室的艾禾和柏川。" },
  { mention: "em-151-157", status: "distributive", candidates: players, rationale: "“各自”分指上述两人，泵的归属分别陈述。" },
  { mention: "em-248-254", status: "joint", candidates: players, rationale: "“我们”包含发话人艾禾与受话人柏川。" },
  { mention: "em-583-595", status: "collective", rationale: "“低地居民”是未枚举成员的受警告群体。" },
] });

// Only inspect recorded compiler tool arguments and their validation failures.
const traces = workspaces[0] + "/observability/v1";
const traceEvents = fs.globSync(traces + "/runs/*/*/events.jsonl").sort().flatMap(file =>
  fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)));
function blob(event) {
  const sha = event?.blobRef?.sha256;
  if (!sha) return;
  assert.match(sha, /^[a-f0-9]{64}$/);
  return JSON.parse(fs.readFileSync(path.join(traces, "blobs/sha256", sha.slice(0, 2), sha + ".json"), "utf8")).content;
}
const replies = new Map(traceEvents.filter(e => ["tool.call.failed", "tool.call.completed"].includes(e.type)).map(e => [e.toolCallId, e]));
const rejected = traceEvents.filter(e => e.type === "tool.call.started" && e.data.toolName === "propose_artifacts").flatMap(e => {
  const result = blob(replies.get(e.toolCallId));
  return (blob(e)?.items ?? []).map((item, i) => ({ item, error: result?.details?.failed?.find(f => f.index === i)?.error }));
});
const text = new ScopeText(id, bytes, windowUnits(initial.structure, bytes, scope.range));
const models = rejected.filter(({ item, error }) => error?.includes("CHARACTER_SUPPORT_BINDING_MISMATCH")
  && item.kind === "character-model" && item.payload.actorId === ai && item.support?.some(s => s.strength === "strong-inference"));
assert.equal(models.length, 2);
for (const { item } of models) {
  const bindings = item.support.map(s => ({ relation: "supports", ...s }));
  const model = characterModelSchema.parse(bindEvidence(item.payload, text, item.evidence, bindings));
  const assertions = buildAssertions(ctx, scope.id, text, item.kind, model, item.evidence, bindings);
  assert.deepEqual(validateCharacterOntologyEvidenceAssertions(model, assertions), []);
  assert.ok(model.dispositions[0].evidence.every(ref => ref.strength === "strong-inference"));
}
const complete = models.find(({ item }) => item.support[0].citations.length === 2);
await call("propose_artifacts", { items: [complete.item] });
const unsupported = rejected.filter(({ error }) => error?.includes("SEMANTIC_EFFECT_EVIDENCE_MISSING"));
assert.equal(unsupported.length, 12);
const { requiredSupport } = await call("describe_artifact", { kind: "semantic-effect" });
for (const { item } of unsupported) {
  const effect = semanticEffectSchema.parse(bindEvidence(item.payload, text, item.evidence));
  const assertions = buildAssertions(ctx, scope.id, text, item.kind, effect, item.evidence, []);
  const issues = validateSemanticEffectEvidence(effect, assertions);
  assert.deepEqual(issues.map(issue => issue.path), requiredSupport[effect.kind]);
  assert.equal(issues.length, 6);
  // Exercise the returned contract in memory only. A shape check cannot justify promoting an effect.
  const bindings = requiredSupport[effect.kind].map(path => ({ path, citations: item.evidence, relation: "supports", strength: "explicit" }));
  const supported = buildAssertions(ctx, scope.id, text, item.kind, effect, item.evidence, bindings);
  assert.deepEqual(validateSemanticEffectEvidence(effect, supported), []);
  assert.deepEqual(validateSemanticEffectEvidence(effect, supported.slice(1)).map(issue => issue.path), [bindings[0].path]);
}

// Preserve the independent reading, adding the reviewed sense of each cited clause.
const aspects = new Map([
  ["避难站只剩一枚潮汐电芯", "stock"], ["两人都需要它启动各自的抽水机", "requirement"],
  ["但一枚电芯一次只能供一台机器使用", "capacity"], ["柏川接受了承诺", "commitment"],
  ["艾禾没有去低地。", "negated"], ["改为警告低地居民", "intention"],
  ["下一次潮水上涨时", "trigger"], ["艾禾和柏川又同时伸手争夺电芯", "attempt"],
]);
const quote = f => bytes.subarray(f.evidence.span.startByte, f.evidence.span.endByte).toString();
assert.deepEqual(missing.map(m => quote(m.finding)), [...aspects.keys()]);
for (const reading of reviews) {
  const findings = reading.findings.map(f => aspects.has(quote(f)) ? { ...f, aspect: aspects.get(quote(f)) } : f);
  await ctx.store.writeLifeReview({ ...reading, findings });
}

const bindingStore = new EvidenceAssertionStore(root);
async function revise(kind, prior, payload) {
  const binding = await bindingStore.bindingForArtifact(kind, prior.id);
  if (binding) assert.equal(binding.artifactHash, contentHash(prior));
  await submitCanonical(ctx, scope.id, kind, payload, "reviewed-evidence", binding?.assertions);
}
const tide = event("event-next-tide-rise");
const decision = event("event-priority-approval");
const attempt = event("event-contest-cell-again");
const contest = { resourceId: cell, contenderIds: players, adjudicatorId: "char-diao-du-yuan",
  triggerEventId: tide.id, attemptEventId: attempt.id, allocation: "unique-higher-priority",
  relativeRoles: { higher: "char-you-xian-ji-geng-gao-de-yi-ren", other: "char-ling-yi-ren" } };
const destinations = ["loc-di-di", "loc-dong-jing"];
for (const original of c.events) {
  const e = structuredClone(original);
  e.readerSummary = original.title;
  if (e.id === "event-ai-he-not-go") e.negatedJourney = { actorId: ai, destinationId: destinations[0] };
  if (e.id === "event-alliance-proposal") {
    for (const entityId of players) e.observedOutcome.operations.push({ op: "set", entityId, field: "character.proposedDestinations", value: destinations });
  }
  if (e.id === attempt.id) {
    for (const entityId of players) e.observedOutcome.operations.push({ op: "add-member", entityId, field: "character.resourceBids", member: cell });
    e.readerSummary = "艾禾和柏川再次同时伸手争夺电芯，归属未定。";
  }
  if (e.id === decision.id) {
    e.resourceContest = contest;
    e.readerSummary = "调度员仅批准优先级更高者，另一人须按新状态重新判断。原文未指明胜者。";
  }
  await revise("canonical-event", original, e);
}
for (const actorId of players) {
  const plan = c.goals.find(g => g.actorId === actorId && g.id.endsWith("-rescue-order"));
  const route = { op: "entity-in", entityId: actorId, field: "character.proposedDestinations", member: destinations[0] };
  // The original rescue goal stays open. The reviewer specifies only the decision and its window.
  await submitCanonical(ctx, scope.id, "character-goal", {
    id: plan.id + "-first-stop", actorId, description: "将低地列为救援第一站", targetIds: [destinations[0]],
    priority: plan.priority, requiresKnowledge: plan.requiresKnowledge,
    activation: { afterCanonicalEventIds: ["event-alliance-proposal", "event-accept-promise", "event-transfer-cell"], preconditions: [route] },
    completion: [{ op: "fact-equals", entityId: actorId, field: "character.priorityDestination", value: destinations[0] }],
    expiry: [{ op: "story-time-at-or-after", time: { kind: "relative", anchorEventId: "event-cell-transfer", relation: "during" } }],
    evidence: plan.evidence,
  }, "reviewed-evidence");
}
const convergence = await convergeCanonical(ctx);
assert.deepEqual(convergence, []);
assert.deepEqual(await repairExecution(ctx, await loadPipelineView(root, id)), []);
const view = await loadPipelineView(root, id);
assert.deepEqual(view.bundle.canonical.goals.filter(g => g.id.endsWith("-rescue-order")), c.goals.filter(g => g.id.endsWith("-rescue-order")));
assert.equal(view.bundle.canonical.goals.filter(g => g.id.endsWith("-first-stop") && g.candidateAction).length, 2);
const reviewed = await ctx.store.lifeReviews(bytes.length);
const reading = reconcileLife(reviewed, view.bundle.canonical);
assert.equal(reading.filter(i => i.status === "linked").length, 18);
assert.deepEqual(reading.filter(i => i.finding.aspect).map(i => i.matches), [
  ["event-cell-remaining"], ["event-need-cell"], ["event-cell-limit"], ["event-accept-promise"],
  ["event-ai-he-not-go"], ["event-warn-goal"], [tide.id], [attempt.id],
]);
// The same annotated clauses must fail if their typed support is removed.
// Exercise each loss separately, leaving the stored world and reviews intact.
const controls = [];
for (const line of reading.filter(line => line.finding.aspect)) {
  const copy = structuredClone(view.bundle.canonical);
  const occurrence = copy.events.find(event => event.id === line.matches[0]);
  switch (line.finding.aspect) {
    case "negated": delete occurrence.negatedJourney; break;
    case "trigger": copy.eventRelations = copy.eventRelations.filter(r => r.fromEventId !== occurrence.id); break;
    case "requirement": case "capacity":
      copy.initialWorld.delta.operations = copy.initialWorld.delta.operations.filter(op =>
        op.field !== (line.finding.aspect === "requirement" ? "character.resourceNeeds" : "artifact.deviceLimit"));
      break;
    case "attempt": occurrence.observedOutcome.operations.pop(); break;
    default: occurrence.observedOutcome.operations = [];
  }
  const check = reconcileLife(reviewed, copy).find(item => item.finding.aspect === line.finding.aspect);
  assert.equal(check.status, "missing", line.finding.aspect);
  controls.push(line.finding.aspect);
}
assert.equal(controls.length, 8);
assert.deepEqual(await repairExecution(ctx, view), []);
assert.equal(contentHash((await loadPipelineView(root, id)).bundle.canonical), contentHash(view.bundle.canonical));
const rechecked = [];
for (const stage of ["identity", "gaps"]) {
  const scopes = held.filter(r => r.stage === stage);
  for (const r of scopes) {
    const gate = await STAGE_DEFINITIONS[stage].gate(ctx, await loadPipelineView(root, id), { ...r, title: "Review " + r.id });
    assert.equal(gate.passed, true, JSON.stringify(gate));
    const note = stage === "identity" ? "Verified plural and collective readings at their cited mentions."
      : r.items.some(key => key.startsWith("life-")) ? "Reconciled the original findings against typed consequences at their source spans."
      : r.items.some(key => key.startsWith("mentions@")) ? "Verified in-force group resolutions." : "Replayed the cited character model and validated inference strengths.";
    await releaseHeldScope(ctx.store, r.id, note);
    rechecked.push({ id: r.id, items: r.items, prior: r.gate, gate, note });
  }
  const result = await runPipelineStage(options, stage, scopes.map(r => r.id));
  assert.deepEqual([...result.skipped].sort(), scopes.map(r => r.id).sort());
}
await runGapLoop(options);
assert.equal(calls, 0);
for (const prior of held) {
  const receipt = await ctx.store.receipt(prior.id);
  assert.equal(receipt.status, "completed");
  assert.ok(receipt.gate.passed);
  assert.equal(receipt.releases.at(-1).attempts, prior.attempts);
  assert.deepEqual(receipt.traceRunIds, prior.traceRunIds);
}
const cacheRoot = home + "/cache", cache = new PreparedNovelCache(root, cacheRoot);
const closure = await checkPipelineClosure(root, id, bytes.length, { cacheRoot });
console.log("closure", closure.passed, closure.issues, closure.admission?.enterable);
assert.deepEqual(closure.issues, []);
assert.equal(closure.passed, true);
assert.equal(closure.independentReading.linked, 18);
assert.equal(closure.admission.enterable, 6);
assert.equal(closure.limit, bytes.length);
assert.deepEqual(closure.structural.heldScopes, []);
assert.deepEqual(closure.completeness.gaps, []);
const { bundle, baselineIssues } = await cache.repairCandidateSnapshot(source);
assert.deepEqual(baselineIssues, []);
assert.equal(bundle.canonical.semanticEffects.length, 9);
assert.equal(bundle.canonical.eventExecutions.length, 5);
assert.deepEqual(bundle.canonical.semanticEffects, c.semanticEffects);
assert.deepEqual(bundle.canonical.eventExecutions, c.eventExecutions);
const { admission, bundleHash } = await cache.admitCandidate(source);
await cache.activate(source, bundleHash);
assert.deepEqual(admission.replay, { limitIndex: 18 });
const history = new Map();
for (const { eventId } of bundle.canonical.timeline.entries) {
  const e = bundle.canonical.events.find(item => item.id === eventId);
  const { before, after } = executeSceneEvent(bundle, e, undefined, { canonOccurrences: true });
  history.set(eventId, after);
  if (e.negatedJourney) assert.equal(after.values[ai]["character.location"], before.values[ai]["character.location"]);
}
assert.equal(history.size, 18);
assert.equal(history.get(decision.id).values[cell]["artifact.custodian"], "char-cen-lan");
assert.equal(history.get(decision.id).values[cell]["artifact.approvedRecipient"], undefined);
const branches = [];
for (const cut of admission.cuts) {
  assert.deepEqual(cut.blocking, []);
  for (const actorId of players) {
    const actor = cut.actors.find(a => a.actorId === actorId);
    assert.deepEqual(actor.probes.filter(p => p.passed).map(p => p.kind), ["genesis", "decision", "driver", "intent", "wait", "resume", "fork"]);
    const branchId = "chapter-" + cut.index + "-" + actorId;
    await createWorldBranch(root, branchId, undefined, id, cacheRoot, actorId, bundleHash, actor.entryCutHash, { entryCutId: cut.cutId });
    const { engine, runtime } = await openWorkspaceWorld(root, undefined, { controlledActorId: actorId });
    const head = () => engine.branches.readHead(branchId);
    const start = await head();
    const genesis = await engine.objects.getCommit(start);
    const initialState = await engine.projector.project(start);
    for (const hash of genesis.eventHashes) {
      const realized = (await engine.objects.getEvent(hash)).realizesCanonicalEventIds ?? [];
      assert.ok(!realized.some(id => id === attempt.id || id === decision.id));
    }
    for (const actor of players) assert.ok(!initialState.values[actor]["character.resourceBids"]?.length);
    const action = await probeEntryAction(engine, root, { actorId, branchId, head: start, sourceId: id, subjectSnapshotHash: admission.subjectHash, entryCutHash: actor.entryCutHash });
    if (cut.index === 15) {
      const expectedHead = await head();
      const pending = await runtime.resolveResourceContest({ branchId, expectedHead, ruleEventId: decision.id, priorities: { [ai]: 2, [bai]: 1 } });
      assert.deepEqual(pending, { status: "pending", reason: "missing-bid", head: expectedHead });
      assert.equal(await head(), expectedHead);
    }
    const move = await runtime.move({ branchId, maxActorCandidates: 32, maxBackgroundCandidates: 0, temporalMode: "current-window" });
    const events = [action.event, ...await Promise.all(move.committedEvents.map(hash => engine.objects.getEvent(hash)))];
    console.log(branchId, events.map(e => [e.actorId, e.title]));
    assert.deepEqual(events.map(e => e.proposalSource), ["player", "actor"]);
    assert.deepEqual(events.map(e => e.actorId), [actorId, players.find(p => p !== actorId)]);
    assert.ok(events.every(e => !e.realizesCanonicalEventIds?.length));
    const end = await head(), state = await engine.projector.project(end, { fresh: true, useCheckpoints: false });
    const field = cut.index === 0 ? "character.resourceRequests" : cut.index === 7 ? "character.priorityDestination" : "character.resourceBids";
    for (const actor of players) assert.deepEqual(state.values[actor][field], cut.index === 7 ? destinations[0] : [cell]);
    if (cut.index === 7) for (const actor of players) {
      assert.equal(state.values[actor]["character.location"], initialState.values[actor]["character.location"]);
      assert.equal(state.values[actor]["character.plan"], initialState.values[actor]["character.plan"]);
    }
    assert.equal(state.values[cell]["artifact.approvedRecipient"], undefined);
    assert.equal(state.values[cell]["artifact.custodian"], cut.index === 0 ? undefined : cut.index === 7 ? ai : "char-cen-lan");
    branches.push({ branchId, start, end, field, actions: events.map(e => [e.actorId, e.title]) });
  }
}

assert.equal(branches.length, 6);
assert.deepEqual(admission.cuts.map(cut => cut.index), [0, 7, 15]);
assert.ok(!admission.cuts.at(-1).actors.some(a => Object.values(contest.relativeRoles).includes(a.actorId)));
for (const [index, actor] of [[7, "char-cen-lan"], [15, contest.adjudicatorId]]) {
  const entry = admission.cuts.find(cut => cut.index === index).actors.find(a => a.actorId === actor);
  assert.equal(entry.tier, "blocked");
  assert.ok(entry.issues.some(i => i.code === "ENTRY_CONTEXT_MISSING"));
}
const contests = [];
for (const parent of branches.filter(b => b.field === "character.resourceBids")) {
  const { engine, runtime } = await openWorkspaceWorld(root, undefined, { controlledActorId: parent.actions[0][0] });
  const ruleEventId = decision.id;
  const base = { branchId: parent.branchId, expectedHead: parent.end, ruleEventId };
  for (const priorities of [undefined, { [ai]: 1 }, { [ai]: 1, [bai]: 1 }]) {
    const pending = await runtime.resolveResourceContest({ ...base, priorities });
    assert.equal(pending.status, "pending");
    assert.equal(pending.reason, priorities?.[bai] ? "tied-priority" : "missing-priority");
    assert.equal(await engine.branches.readHead(parent.branchId), parent.end);
    contests.push({ parent: parent.branchId, priorities, reason: pending.reason });
  }
  for (const high of players) {
    const low = players.find(id => id !== high);
    const branchId = parent.branchId + "-higher-" + high;
    await runtime.forkBranch(parent.branchId, parent.end, branchId, branchId);
    const priorities = { [high]: 2, [low]: 1 };
    const result = await runtime.resolveResourceContest({ ...base, branchId, priorities });
    assert.equal(result.status, "approved");
    assert.equal(result.recipient, high);
    assert.equal(result.roles[contest.relativeRoles.higher], high);
    assert.equal(result.roles[contest.relativeRoles.other], low);
    assert.equal(result.reassessment.actorId, low);
    assert.equal(result.reassessment.head, result.head);
    assert.ok(result.reassessment.reasons.includes("RESOURCE_ALREADY_APPROVED"));
    const state = await engine.projector.project(result.head, { fresh: true, useCheckpoints: false });
    assert.equal(state.values[cell]["artifact.approvedRecipient"], high);
    assert.equal(state.values[cell]["artifact.custodian"], "char-cen-lan");
    const commit = await engine.objects.getCommit(result.head);
    assert.equal(commit.parentCommitId, parent.end);
    assert.deepEqual(commit.eventHashes, [result.eventHash]);
    const grant = await engine.objects.getEvent(result.eventHash);
    assert.equal(grant.actorId, contest.adjudicatorId);
    assert.deepEqual((await engine.objects.getDelta(grant.effects.stateDeltaHash)).operations, [{ op: "set", field: "artifact.approvedRecipient", entityId: cell, value: high }]);
    assert.deepEqual(grant.resourceDecision.priorities, players.map(id => priorities[id]));
    await assert.rejects(() => runtime.resolveResourceContest({ ...base, branchId, priorities }), /STALE_PARENT/);
    const retry = await runtime.resolveResourceContest({ branchId, ruleEventId, expectedHead: result.head, priorities: { [high]: 1, [low]: 2 } });
    assert.equal(retry.reason, "already-approved");
    assert.equal(await engine.branches.readHead(branchId), result.head);
    contests.push({ branchId, priorities, result });
  }
}
assert.equal(contests.length, 10);
assert.equal(calls, 0);
const metrics = snapshot => measureView(snapshot).measures.filter(m =>
  ["events.typed-agent", "identity.mentions-resolved", "characters.roster-modelled"].includes(m.id));
const counts = lines => ({ linked: lines.filter(line => line.status === "linked").length, missing: lines.filter(line => line.status === "missing").length });
const result = {
  sourceHash: hash, bundleHash, providerCalls: calls, repairs: reports,
  before: { held: held.length, ...counts(baseline), measures: metrics(initial) },
  after: { held: closure.structural.heldScopes.length, ...counts(reading), measures: metrics(view) },
  life: reading.map(({ finding: f, matches, status }) => ({ quote: quote(f), kind: f.kind, aspect: f.aspect, span: f.evidence.span, matches, status })),
  rechecked, controls, traceChecks: { inferredModels: models.length, fieldSupportContracts: unsupported.length },
  closure, replay: admission.replay, cuts: admission.cuts.map(({ index, beforeEventId, tier, blocking, actors }) =>
    ({ index, beforeEventId, tier, blocking, actors: actors.map(({ actorId, tier, probes, issues }) =>
      ({ actorId, tier, probes, issues: [...new Set(issues.map(i => i.code))] })) })),
  branches, contests,
};
const output = path.join(home, "regression.json");
fs.writeFileSync(output, JSON.stringify(result, null, 2) + "\n");
console.log("contest cases", contests.length, "report", output);
