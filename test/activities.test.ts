import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createEvidenceFixture } from "./helpers/evidence.js";
import { probeEntryDriver } from "../src/compiler/entry-driver-probe.js";
import { openWorkspaceWorld } from "../src/world/workspace-runtime.js";
import { activityIssues, dueActivities } from "../src/world/activities.js";
import { diffWorldBranches } from "../src/world/diff.js";
import { buildActorScopedActionContext } from "../src/world/player-action.js";
import { buildNarrativeDirection } from "../src/world/narrative-director.js";
import { compareHistoricalOrigins, historicalImpact } from "../src/world/history-impact.js";
import { initialWorldSchema, validateInitialWorldEvidenceAssertions, type HistoryPremise } from "../src/world/initial.js";
import { contentHash } from "../src/world/canonical.js";
import { possibilityToProposal } from "../src/world/frontier.js";
import { possibilityTemplateSchema } from "../src/world/possibility-model.js";
import type { ScopedWorldArtifacts } from "../src/world/context.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });

async function setup(resolution?: HistoryPremise["resolution"], confirmation?: "visible" | "silent") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-activities-")); roots.push(root);
  const text = "两馆各有一名值事，每日只有一个装运名额，久未装运者优先，缺席不补。每批发出两天后到仓。";
  const fixture = await createEvidenceFixture(root, text);
  const evidence = fixture.evidence(text), sourceId = fixture.source.id;
  const pool = { id: "boat", capacity: 1, renewDays: 1, allocation: "longest-absent" };
  const make = (id: string, activity: object, stock: string, actor?: string) => possibilityTemplateSchema.parse({
    id, kind: "obligation", title: id, participants: actor ? [actor, stock] : [stock],
    ...(actor ? { sourceActorId: actor, participantPresence: [{ entityId: actor, mode: "physical" }] } : {}),
    evidence, preconditions: [], blockers: [], causalParents: [], pressure: 0, relevance: 1,
    activity: { startDay: 0, ...activity },
    proposedDelta: { version: 1, operations: [{ op: "adjust-number", entityId: stock, field: "artifact.quantity", amount: 1 }] },
  });
  const repeat = { everyDays: 1, missed: "expire" };
  const possibilities = [
    make("dispatch-a", { repeat, pool, responsibleId: "librarian", priority: 2, instruments: ["seal"] }, "a", "librarian"),
    make("dispatch-b", { repeat, pool, priority: 1 }, "b", "clerk"),
    make("arrival", { after: { templateId: "dispatch-a", delayDays: 2 } }, "arrived"),
  ];
  if (confirmation) {
    const origin = possibilities[0]!.activity!;
    origin.repeat!.occurrences = 1;
    origin.observations = [{ actorId: "librarian", summary: "值事约好两天内回执。" }];
    origin.expects = { actorId: "librarian", withinDays: 2, replyTemplateId: "arrival" };
    if (confirmation === "visible") {
      const reply = possibilities[2]!;
      reply.participants.push("librarian");
      reply.participantPresence = [{ entityId: "librarian", mode: "physical" }];
      reply.activity!.observations = [{ actorId: "librarian", summary: "你拿到了签收单。" }];
    }
    possibilities.push(make("inquiry", { after: { templateId: "dispatch-a", delayDays: 3, unlessObserved: "arrival" } }, "a", "librarian"));
  }
  const artifacts: ScopedWorldArtifacts = {
    entities: ["librarian", "clerk", "seal", "a", "b", "arrived"].map((id, i) =>
      ({ id, kind: i < 2 ? "character" : "artifact", canonicalName: id, aliases: [], evidence })),
    propositions: [], attributions: [], claims: [], events: [], eventParticipations: [], eventRelations: [],
    spatialRelations: [], sceneOccurrences: [], eventFrames: [], actionSchemas: [], rules: [], goals: [], models: [], possibilities,
  };
  const revision = contentHash("everyday-work");
  if (resolution) {
    artifacts.initialWorld = initialWorldSchema.parse({ version: 1, evidence, delta: { version: 1, operations: [] },
      sharedPast: [{ id: "dispatch-rights", evidenceIndex: 0, reviewWhen: "运单原件公开时复核", resolution }] });
    possibilities[0]!.activity!.requiresPast = [{ originId: "dispatch-rights", alternativeId: "registered" }];
  }
  const { engine, runtime } = await openWorkspaceWorld(root, undefined, { sourceId, preparedRevisionHash: revision, artifacts });
  const head = await engine.createBranch("main", "Main", { version: 1, operations: [
    ...["librarian", "clerk"].map(entityId => ({ op: "set" as const, entityId, field: "character.alive", value: true })),
    { op: "set", entityId: "seal", field: "artifact.owner", value: "librarian" },
    ...["a", "b", "arrived"].map(entityId => ({ op: "set" as const, entityId, field: "artifact.quantity", value: 0 })),
  ] }, undefined, sourceId, revision, evidence);
  const advance = async (amount: number, branchId = "main") => {
    const parent = await engine.branches.readHead(branchId);
    const result = await engine.commitProposal({
      branchId, expectedParentCommit: parent, proposalId: "advance-" + parent, source: "background",
      participants: [], title: "等待运送", timeAdvance: { amount, unit: "day" }, proposedTime: { kind: "unknown" },
      proposedDelta: { version: 1, operations: [] }, evidence: [], preconditions: [], causalParents: [],
    });
    expect(result.report.errors).toEqual([]);
  };
  const work = (branchId = "main") => runtime.move({ branchId, maxActorCandidates: 0, maxBackgroundCandidates: 6 });
  return { engine, runtime, possibilities, head, advance, work };
}

it("shares a daily place, counts missed opportunities and delivers only actual dispatches after the delay", async () => {
  const { engine, runtime, head, work, advance } = await setup();
  const offer = (await runtime.refreshFrontier("main", head)).evaluated.find(e => e.status === "eligible")!;
  const stale = possibilityToProposal(offer)!;
  expect((await engine.previewProposal(stale)).report.errors).toEqual([]);
  const day0 = await work();
  expect(day0.rejectedProposals).toEqual([]);
  expect(day0.committedEvents).toHaveLength(1);
  const twice = await engine.commitProposal({ ...stale, expectedParentCommit: day0.newHead, proposalId: "use-again" });
  expect(twice.report.errors.map(error => error.code)).toContain("ACTIVITY_NOT_AUTHORIZED");
  await runtime.forkBranch("main", day0.newHead, "away", "away");
  expect((await work("away")).committedEvents).toEqual([]);
  await advance(1);
  expect((await work()).committedEvents).toHaveLength(1);
  await advance(1);
  const day2 = await work();
  const replay = await engine.projections.project(day2.newHead, { fresh: true, useCheckpoints: false });
  const receipts = replay.history.flatMap(({ event }) => event.activityReceipt ?? []);
  expect(receipts.slice(0, 2).map(r => r.templateId)).toEqual(["dispatch-a", "dispatch-b"]);
  expect(receipts[1]).toMatchObject({ consecutiveAbsences: 1, skipped: 1, poolPeriod: 1 });
  expect(receipts.find(r => r.templateId === "arrival")?.triggerEventId).toBe(replay.history[1]!.event.eventId);
  expect(replay.history.find(({ event }) => event.activityReceipt?.templateId === "arrival")?.event.causalRelations)
    .toEqual([expect.objectContaining({ fromEventId: replay.history[1]!.event.eventId, type: "enables", operationality: "necessary" })]);
  expect(replay.state.values.arrived?.["artifact.quantity"]).toBe(1);
  expect(replay.state.values.a?.["artifact.quantity"]).toBe(2);
  expect(replay.state.values.b?.["artifact.quantity"]).toBe(1);
  await advance(10, "away");
  const late = await engine.projections.project((await work("away")).newHead);
  expect(late.history.find(({ event }) => event.activityReceipt?.templateId === "dispatch-b")?.event.activityReceipt)
    .toMatchObject({ occurrence: 10, skipped: 10, consecutiveAbsences: 10 });
  expect(late.state.values.arrived?.["artifact.quantity"]).toBe(1);
});

it("freezes a disputed right before a fork and traces a later contradiction through the delivered batch", async () => {
  const { engine, runtime, head, work, advance } = await setup({ basis: "assumption", alternativeId: "registered" });
  await runtime.forkBranch("main", head, "away", "away");
  await work();
  await advance(2);
  const { newHead } = await work();
  const context = await engine.contextForCommit(newHead);
  const projection = await engine.projections.project(newHead, { fresh: true, useCheckpoints: false });
  const first = projection.history[1]!.event, last = projection.history.find(e => e.event.activityReceipt?.templateId === "arrival")!.event;
  expect(first.activityReceipt?.origins).toEqual([{ originId: "dispatch-rights", alternativeId: "registered", basis: "assumption" }]);
  const history = historicalImpact(context, projection);
  expect(history[0]).toMatchObject({ affectedEvents: 2, firstEventId: first.eventId, lastEventId: last.eventId,
    lastEventByPerson: { librarian: first.eventId } });
  const premise = context.initialWorld!.sharedPast![0]!;
  expect(compareHistoricalOrigins(history, [{ ...premise, resolution: { basis: "text", alternativeId: "revoked" } }])[0])
    .toMatchObject({ status: "different-past", affectedEvents: 2 });
  expect(compareHistoricalOrigins(history, [{ ...premise, resolution: { basis: "text", alternativeId: "registered" } }])[0]?.status)
    .toBe("confirmed-by-text");
  expect(await engine.branches.readHead("main")).toBe(newHead);
  const comparison = await diffWorldBranches(engine, "main", "away");
  expect(comparison.comparison).toBe("shared-history");
  expect(comparison.historicalDependencies.left[0]).toMatchObject({ status: "unchanged", affectedEvents: 2 });
  expect(comparison.historicalDependencies.right[0]?.affectedEvents).toBe(0);
});

it("keeps an unsupported past unresolved, even when a shipment is otherwise possible", async () => {
  const { engine, possibilities, head, work } = await setup({ basis: "unresolved" });
  const initial = (await engine.contextForCommit(head)).initialWorld!;
  expect(validateInitialWorldEvidenceAssertions(initial, []).map(issue => issue.code)).toContain("HISTORY_PREMISE_EVIDENCE");
  expect(activityIssues(possibilities, []).map(issue => issue.message)).toContain("Missing historical origin dispatch-rights");
  expect(initialWorldSchema.safeParse({ ...initial, sharedPast: [...initial.sharedPast!, ...initial.sharedPast!] }).success).toBe(false);
  const projection = await engine.projections.project((await work()).newHead);
  expect(projection.state.values.a?.["artifact.quantity"]).toBe(0);
  expect(projection.state.values.b?.["artifact.quantity"]).toBe(1);
});

it("checks body, control, actual learning and shared capacity independent of names", async () => {
  const { engine, possibilities, head } = await setup();
  const projection = await engine.projections.project(head);
  const absentSeal = structuredClone(projection.state);
  absentSeal.values.seal!["artifact.custodian"] = "clerk";
  expect(dueActivities(possibilities, { ...projection, state: absentSeal }).map(o => o.template.id)).toEqual(["dispatch-b"]);
  expect(dueActivities(possibilities, projection, "librarian").map(o => o.template.id)).toEqual(["dispatch-b"]);
  const rules = structuredClone(possibilities);
  rules[0]!.activity!.requiresKnowledge = ["letter"];
  expect(dueActivities(rules, projection).map(o => o.template.id)).toEqual(["dispatch-b"]);
  rules[1]!.activity!.pool!.capacity = 2;
  expect(activityIssues(rules).map(e => e.message)).toContain("Conflicting capacity, renewal or allocation for pool boat");
});

it("uses the same controlled actor for entry probes and live allocation, without erasing old shipments", async () => {
  const { engine, head, work, advance } = await setup();
  const probe = async (at: string, branchId: string) => probeEntryDriver(engine, engine.workspaceRoot, {
    head: at, actorId: "librarian", branchId, sourceId: (await engine.contextForCommit(at)).sourceId!,
    entryCutHash: contentHash(at), subjectSnapshotHash: contentHash("everyday-work"),
  });
  const witness = await probe(head, "main");
  expect(witness.events.map(({ event }) => event.activityReceipt?.templateId)).toEqual(["dispatch-b"]);
  expect(await engine.branches.readHead("main")).toBe(head);
  await work();
  await advance(2);
  const after = await engine.branches.readHead("main");
  const context = await engine.contextForCommit(after);
  const offers = dueActivities(context.possibilityTemplates!, await engine.projections.project(after), "librarian");
  expect(offers.find(offer => offer.template.id === "arrival")?.receipt.triggerEventId).toBeDefined();
});

it("distinguishes accumulated work from expired seats and requires witnessed practice for subsequent work", async () => {
  const { possibilities, head, engine, advance, work } = await setup();
  const training = structuredClone(possibilities);
  const teach = training[1]!;
  teach.activity!.requiresPractice = { templateId: "dispatch-a", count: 2, withinDays: 3 };
  teach.sourceActorId = "librarian";
  teach.participantPresence = [{ entityId: "librarian", mode: "physical" }];
  teach.participants = ["librarian", "b"];
  delete teach.activity!.pool;
  const canTeach = async (id: string) => dueActivities(training, await engine.projections.project(id)).some(o => o.template.id === teach.id);
  expect(await canTeach(head)).toBe(false);
  expect(await canTeach((await work()).newHead)).toBe(false);
  await advance(1); await work();
  await advance(1);
  expect(await canTeach((await work()).newHead)).toBe(true);
  await advance(6);
  const later = await engine.branches.readHead("main");
  expect(await canTeach(later)).toBe(false);
  training[0]!.activity!.repeat!.missed = "accumulate";
  const oldest = dueActivities(training, await engine.projections.project(later)).find(item => item.template.id === "dispatch-a")!;
  expect(oldest.receipt).toMatchObject({ occurrence: 3, dueDay: 3 });
});

it.each(["silent", "visible"] as const)("keeps expectations actor-local and revises future decisions after a %s delivery", async confirmation => {
  const { engine, runtime, work, advance } = await setup(undefined, confirmation);
  const expectations = async (actorId: string) => (await buildActorScopedActionContext(
    engine, actorId, await engine.branches.readHead("main"))).decision?.expectations;
  await work();
  expect(await expectations("librarian")).toEqual([{ observation: "值事约好两天内回执。", status: "waiting" }]);
  expect(await expectations("clerk")).toBeUndefined();
  await advance(2);
  const unconfirmed = await expectations("librarian");
  expect(unconfirmed?.[0]?.status).toBe("unconfirmed");
  const { newHead } = await work();
  const state = await engine.projector.project(newHead);
  expect(state.values.arrived?.["artifact.quantity"]).toBe(1);
  const direction = await buildNarrativeDirection(engine, runtime, "librarian", newHead);
  const threads = direction.threads.map(item => item.summary).join("");
  if (confirmation === "visible") {
    expect(await expectations("librarian")).toEqual([{ observation: "值事约好两天内回执。", status: "acknowledged", reply: "你拿到了签收单。" }]);
    expect(threads).toContain("你拿到了签收单");
  } else {
    expect(await expectations("librarian")).toEqual(unconfirmed);
    expect(threads).toContain("尚未得到确认");
    expect(threads).not.toContain("签收单");
  }
  await advance(1);
  const replay = await engine.projections.project((await work()).newHead, { fresh: true });
  expect(replay.history.some(entry => entry.event.activityReceipt?.templateId === "inquiry")).toBe(confirmation === "silent");
});
