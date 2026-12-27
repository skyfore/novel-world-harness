import assert from "node:assert/strict";
import { tierAtLeast } from "../../src/compiler/cut-admission-schema.ts";
import { probeEntryAction } from "../../src/compiler/entry-action-probe.ts";
import { createWorldBranch } from "../../src/world/instance.ts";
import { openWorkspaceWorld } from "../../src/world/workspace-runtime.ts";
import { executeSceneEvent } from "../../src/world/source-history.ts";

/** Prove the same gameplay properties on reviewed and automatically compiled revisions. */
export async function verifyTideBranches({ root, id, cacheRoot, bundleHash, bundle, admission, players, cell, destinations, decision, attempt, roleKeys }) {
  const [ai, bai] = players;
  const adjudicator = bundle.canonical.events.find(e => e.id === decision.id).resourceContest.adjudicatorId;
  const history = new Map();
  for (const { eventId } of bundle.canonical.timeline.entries) {
    const e = bundle.canonical.events.find(item => item.id === eventId);
    const { before, after } = executeSceneEvent(bundle, e, undefined, { canonOccurrences: true });
    history.set(eventId, after);
    for (const op of e.observedOutcome.operations) {
      if (op.field !== "artifact.custodian" || op.entityId !== cell) continue;
      assert.equal(after.values[cell]["artifact.custodian"], op.value);
      assert.ok(after.values[op.value]["character.inventory"].includes(cell));
      assert.equal(Object.values(after.values).filter(facts => facts["character.inventory"]?.includes(cell)).length, 1);
    }
    if (e.negatedJourney) assert.equal(after.values[ai]["character.location"], before.values[ai]["character.location"]);
  }
  assert.equal(history.size, 18);
  assert.equal(history.get(decision.id).values[cell]["artifact.custodian"], "char-cen-lan");
  assert.equal(history.get(decision.id).values[cell]["artifact.approvedRecipient"], undefined);
  const branches = [];
  for (const cut of admission.cuts.filter(c => tierAtLeast(c.tier, "enterable"))) {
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
      const other = players.find(p => p !== actorId);
      const field = cut.index === 0 ? "character.resourceRequests" : cut.index === 7 ? "character.priorityDestination" : "character.resourceBids";
      const solo = await engine.projector.project(await head(), { fresh: true, useCheckpoints: false });
      assert.deepEqual(solo.values[actorId][field], cut.index === 7 ? destinations[0] : [cell]);
      assert.deepEqual(solo.values[other][field], initialState.values[other][field]);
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
      assert.equal(state.values[cell]["artifact.quantity"], 1);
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
      assert.equal(result.roles[roleKeys.higher], high);
      assert.equal(result.roles[roleKeys.other], low);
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
      assert.equal(grant.actorId, adjudicator);
      assert.equal(state.values[cell]["artifact.quantity"], 1);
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
  return { branches, contests };
}
