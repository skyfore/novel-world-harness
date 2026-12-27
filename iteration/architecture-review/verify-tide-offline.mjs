// node --import tsx iteration/architecture-review/verify-tide-offline.mjs <frozen run directory>
// No provider. Never resume a compiler, publish a revision or create a branch in the input workspace.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGapLoop } from "../../src/compiler/pipeline/compile.ts";
import { executionGaps } from "../../src/compiler/pipeline/gaps.ts";
import { loadPipelineView } from "../../src/compiler/pipeline/view.ts";
import { checkPipelineClosure } from "../../src/compiler/pipeline/closure.ts";
import { PreparedNovelCache } from "../../src/compiler/prepared-cache.ts";
import { buildAdmissionManifest } from "../../src/compiler/cut-admission.ts";
import { probeEntryAction } from "../../src/compiler/entry-action-probe.ts";
import { workspaceStateDir } from "../../src/agent/runtime-paths.ts";
import { contentHash } from "../../src/world/canonical.ts";
import { evaluateCharacterGoal } from "../../src/world/actors.ts";
import { createWorldBranch } from "../../src/world/instance.ts";
import { openWorkspaceWorld } from "../../src/world/workspace-runtime.ts";
import { executeSceneEvent } from "../../src/world/source-history.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
assert.ok(process.argv[2], "Supply a frozen run directory containing book/ and home/.");
const src = path.resolve(process.argv[2]), filename = "tide-alliance.zh-CN.txt";
const bytes = fs.readFileSync(path.join(src, "book", filename));
assert.deepEqual(bytes, fs.readFileSync(path.join(repo, "fixtures/corpus/representative", filename)));
const hash = createHash("sha256").update(bytes).digest("hex"), id = hash.slice(0, 20);
const workspaces = fs.globSync(src + "/home/workspaces/v1/book-*");
assert.equal(workspaces.length, 1);
fs.mkdirSync(path.join(repo, "run-records"), { recursive: true });
const home = fs.mkdtempSync(path.join(repo, "run-records/p0-tide-"));
process.env.NWH_HOME = home;
const root = home + "/book", ws = workspaceStateDir(root);
assert.ok(ws.startsWith(home + "/"));
const copy = (from, to) => fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
copy(src + "/home/sources", home + "/sources");
for (const name of ["sources", "world"]) copy(workspaces[0] + "/" + name, ws + "/" + name);
copy(src + "/book", root);
const before = await loadPipelineView(root, id), source = before.source;
assert.equal(source.contentSha256, hash);
const cacheRoot = home + "/cache", cache = new PreparedNovelCache(root, cacheRoot);
const original = await cache.repairCandidateSnapshot(source);
const prior = await buildAdmissionManifest(original.bundle, { inputIssues: original.baselineIssues });
assert.equal(prior.replay.limitIndex, 9);
assert.equal(prior.replay.failedEventId, "event-pump-start");
const gaps = await executionGaps(before, source.bytes);
const players = ["char-ai-he", "char-bai-chuan"], cell = "artifact-chao-xi-dian-xin";
for (const actor of players) {
  const issue = gaps.find(item => item.key === "entry@" + actor);
  assert.match(issue?.describe, /ENTRY_DRIVER_UNPROVEN/);
  assert.match(issue?.describe, /ENTRY_ACTION_UNPROVEN/);
  assert.match(issue.describe, /no compiled action/);
}
assert.ok(gaps.some(item => item.key === "replay@event-pump-start"));

let calls = 0;
const reports = [], options = { root, source, agent: { label: "offline", run() { calls++; throw Error("Unexpected model call"); } },
  report: message => reports.push(message) };
await runGapLoop(options);
const repaired = await loadPipelineView(root, id);
assert.deepEqual(await executionGaps(repaired, source.bytes), []);
await runGapLoop(options);
const repeat = await loadPipelineView(root, id);
assert.equal(calls, 0);
assert.deepEqual(repeat.receipts, before.receipts);
assert.equal(contentHash(repeat.bundle.canonical), contentHash(repaired.bundle.canonical));
const { bundle, baselineIssues } = await cache.repairCandidateSnapshot(source);
assert.deepEqual(baselineIssues, []);
const c = bundle.canonical;
assert.equal(c.semanticEffects.length, 9);
assert.equal(c.eventExecutions.length, 5);
const meaning = ({ lowering, ...rest }) => rest;
assert.deepEqual(c.semanticEffects.map(meaning), original.bundle.canonical.semanticEffects.map(meaning));
assert.ok(c.semanticEffects.every(effect => effect.lowering.status === "mapped"));
assert.deepEqual(c.timeline.entries.map(x => x.eventId), original.bundle.canonical.timeline.entries.map(x => x.eventId));
const replayed = new Map();
for (const entry of c.timeline.entries) {
  const event = c.events.find(e => e.id === entry.eventId);
  replayed.set(event.id, executeSceneEvent(bundle, event, undefined, { canonOccurrences: true }).after);
}
assert.equal(replayed.size, 18);
const at = event => replayed.get(event).values;
for (const [event, holder] of [["event-transfer-cell", "char-ai-he"], ["event-cell-transfer", "char-cen-lan"]]) {
  assert.equal(at(event)[cell]["artifact.custodian"], holder);
  assert.deepEqual(Object.keys(at(event)).filter(id => at(event)[id]["character.inventory"]?.includes(cell)), [holder]);
}
assert.equal(at("event-pump-start")["artifact-dong-jing-pump"]["artifact.operatingState"], "started");
assert.deepEqual(at("event-trust-lost")["char-bai-chuan"]["character.trustLostIn"], ["char-ai-he"]);
assert.deepEqual(at("event-abandon-help")["char-bai-chuan"]["character.withdrawnSupport"], ["char-ai-he"]);
assert.deepEqual(at("event-cen-obligation")["char-cen-lan"]["character.returnsDue"], [cell]);
assert.equal(at("event-warn-goal")["char-bai-chuan"]["character.plan"], "警告低地居民");
assert.equal(at("event-priority-approval")[cell]["artifact.custodian"], "char-cen-lan");
const transition = c.goals.find(g => g.id.startsWith("plan-change-"));
const phase = (event, experienced) => {
  const ids = [...replayed.keys()];
  return { state: replayed.get(event), knownClaimIds: new Set(), experiencedCanonicalEventIds: new Set(experienced),
    realizedCanonicalEventIds: new Set(ids.slice(0, ids.indexOf(event) + 1)) };
};
const witness = ["event-bai-witness"];
const promise = c.goals.find(g => g.id === "goal-bai-chuan-rescue-promise");
assert.equal(evaluateCharacterGoal(promise, phase("event-alliance-proposal", [])).active, false);
assert.equal(evaluateCharacterGoal(promise, phase("event-accept-promise", [])).active, true);
assert.equal(evaluateCharacterGoal(transition, phase("event-abandon-help", [])).active, false);
assert.equal(evaluateCharacterGoal(transition, phase("event-bai-witness", witness)).active, false);
assert.equal(evaluateCharacterGoal(transition, phase("event-abandon-help", witness)).active, true);
assert.equal(evaluateCharacterGoal(transition, phase("event-warn-goal", witness)).active, false);
const support = c.goals.find(g => g.id === "goal-bai-help-ai-he");
assert.equal(evaluateCharacterGoal(support, phase("event-alliance-proposal", [])).active, false);
assert.equal(evaluateCharacterGoal(support, phase("event-accept-promise", [])).active, true);
assert.equal(evaluateCharacterGoal(support, phase("event-abandon-help", witness)).expired, true);

const closure = await checkPipelineClosure(root, id, source.bytes, { cacheRoot });
assert.equal(closure.admission?.enterable, 2);
const { admission, bundleHash } = await cache.admitCandidate(source);
assert.equal(admission.replay.limitIndex, 18);
assert.equal(admission.replay.failure, undefined);
// A new unsupported meaning in an otherwise replayable history must re-open a
// targeted repair. The negative control is in memory only.
const regression = { ...repaired, bundle: structuredClone(repaired.bundle) };
const pump = regression.bundle.canonical.semanticEffects.find(effect => effect.canonicalEventId === "event-pump-start");
pump.lowering = { status: "unmapped", reason: "unsupported-mechanism" };
const newIssues = await executionGaps(regression, source.bytes, undefined, admission.replay);
assert.deepEqual(newIssues.map(item => item.key), ["replay@event-pump-start"]);
assert.match(newIssues[0].describe, /SEMANTIC_EFFECT_UNMAPPED/);
await cache.activate(source, bundleHash);
const cut = admission.cuts.find(t => t.index === 0);
assert.deepEqual(cut.actors.map(a => a.actorId).sort(), players);
const branches = [];
for (const actor of cut.actors) {
  const { actorId, entryCutHash } = actor;
  assert.deepEqual(actor.probes.filter(p => p.passed).map(p => p.kind), ["genesis", "decision", "driver", "intent", "wait", "resume", "fork"]);
  for (const order of ["npc-first", "player-first"]) {
    const branchId = order + "-" + actorId;
    await createWorldBranch(root, branchId, undefined, id, cacheRoot, actorId, bundleHash, entryCutHash, { entryCutId: cut.cutId });
    const { engine, runtime } = await openWorkspaceWorld(root, undefined, { controlledActorId: actorId });
    const head = async () => (await engine.branches.read(branchId)).headCommitId;
    const initial = await engine.projector.project(await head());
    assert.equal(initial.values[cell]["artifact.quantity"], 1);
    assert.equal(initial.values[cell]["artifact.deviceLimit"], 1);
    assert.equal(initial.values[cell]["artifact.poweredDevices"], undefined);
    assert.equal(initial.values[cell]["artifact.custodian"], undefined);
    assert.equal(initial.values["char-bai-chuan"]["character.plan"], undefined);
    const events = [];
    const autonomously = async () => {
      const move = await runtime.move({ branchId, maxActorCandidates: 32, maxBackgroundCandidates: 0, temporalMode: "current-window" });
      assert.equal(move.committedEvents.length, 1);
      const event = await engine.objects.getEvent(move.committedEvents[0]);
      assert.equal(event.actorId, players.find(id => id !== actorId));
      assert.equal(event.proposalSource, "actor");
      assert.ok(!event.realizesCanonicalEventIds?.length);
      events.push(event);
    };
    if (order === "npc-first") await autonomously();
    const action = await probeEntryAction(engine, root, { actorId, branchId, head: await head(), sourceId: id, subjectSnapshotHash: admission.subjectHash, entryCutHash });
    assert.equal(action.event.actorId, actorId);
    assert.equal(action.event.proposalSource, "player");
    events.push(action.event);
    if (order === "player-first") await autonomously();
    for (const event of events) assert.ok(event.progressCertificate.channels.includes("state"));
    const end = await engine.projector.project(await head(), { fresh: true, useCheckpoints: false });
    for (const id of players) assert.deepEqual(end.values[id]["character.resourceRequests"], [cell]);
    assert.deepEqual(end.values[cell], initial.values[cell]);
    const retry = await runtime.move({ branchId, maxActorCandidates: 32, maxBackgroundCandidates: 0 });
    assert.equal(retry.committedEvents.length, 0, "A fulfilled request must not be repeated");
    branches.push({ branchId, actors: events.map(e => e.actorId), sources: events.map(e => e.proposalSource), actions: events.map(e => e.title) });
  }
}
// Scheduler-level probe from already replayed states, separate from admission.
// The diagnostic snapshots cannot make a later cut enterable.
const transitions = [];
for (const anchor of ["event-pump-start", "event-bai-witness", "event-abandon-help", "event-warn-goal"]) {
  const { engine, runtime } = await openWorkspaceWorld(root, undefined, {
    controlledActorId: "char-ai-he", sourceId: id, preparedRevisionHash: bundleHash, artifacts: c,
  });
  const base = "phase-" + anchor, branchId = base + "-fork";
  const prefix = [...phase(anchor, []).realizedCanonicalEventIds];
  const state = replayed.get(anchor);
  const operations = Object.entries(state.values).flatMap(([entityId, fields]) =>
    Object.entries(fields).map(([field, value]) => ({ op: "set", entityId, field, value })));
  const commit = await engine.createBranch(base, base, { version: 1, operations }, undefined, id, bundleHash,
    c.initialWorld.evidence, { storyTime: state.logicalTime.storyTime }, { realizesCanonicalEventIds: prefix, participantPresence: c.initialWorld.participantPresence });
  await runtime.forkBranch(base, commit, branchId, branchId);
  const result = await runtime.move({ branchId, maxActorCandidates: 32, maxBackgroundCandidates: 0, temporalMode: "current-window" });
  const events = await Promise.all(result.committedEvents.map(hash => engine.objects.getEvent(hash)));
  const switchEvents = events.filter(e => e.progress?.threadIds.includes("goal-" + transition.id));
  assert.equal(switchEvents.length, Number(anchor === "event-abandon-help"), JSON.stringify({ anchor, events, result }).slice(0, 1200));
  if (switchEvents.length) {
    assert.equal(switchEvents[0].actorId, "char-bai-chuan");
    assert.equal(switchEvents[0].proposalSource, "actor");
    assert.ok(!switchEvents[0].realizesCanonicalEventIds?.length);
    const head = (await engine.branches.read(branchId)).headCommitId;
    assert.notEqual(commit, head);
    assert.equal((await engine.projector.project(head)).values["char-bai-chuan"]["character.plan"], "警告低地居民");
  }
  assert.equal((await engine.branches.read(base)).headCommitId, commit);
  transitions.push({ anchor, planChanges: switchEvents.length });
}
const results = { hash, calls, bundleHash, reports, transitions, independentReading: closure.independentReading, original: { replay: prior.replay, gaps: gaps.map(gap => gap.key) },
  repaired: { replay: admission.replay, mapped: c.semanticEffects.length, executions: c.eventExecutions.length, cuts: admission.cuts.map(t => ({
    index: t.index, tier: t.tier, blockers: t.blocking.map(i => i.code), actors: t.actors.map(a => ({ id: a.actorId, probes: a.probes })) })) },
  branches, closurePassed: closure.passed, otherIssues: closure.issues };
fs.writeFileSync(home + "/regression.json", JSON.stringify(results, null, 2));
console.log({ home, calls, replayed: replayed.size, entrants: closure.admission.enterable, branches: branches.length, closurePassed: closure.passed });
