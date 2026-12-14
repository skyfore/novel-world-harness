import { routeContext, hallCampWalkAction } from "./helpers/travel.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ActorModelStore, deterministicActorProposalSource, evaluateCharacterGoal, type ActorProposalCandidate, type CharacterGoal } from "../src/world/actors.js";
import { WorldEngine, type WorldModelContext } from "../src/world/engine.js";
import { actionSchemaSchema } from "../src/world/action-ontology.js";
import type { Claim, Entity, EventProposal } from "../src/world/model.js";
import { WorldRuntime, adjudicateActorCandidates } from "../src/world/runtime.js";
import { DEFAULT_STATE_FIELDS, StateSchemaRegistry } from "../src/world/state.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });

const novelEvidence = [{
  span: { sourceId: "novel", startLine: 1, endLine: 1, quoteHash: "actor-policy" },
  strength: "explicit" as const,
}];

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-actor-"));
  roots.push(root);
  const entities: Entity[] = [
    { id: "alice", kind: "character", canonicalName: "Alice", aliases: [], evidence: novelEvidence },
    { id: "home", kind: "location", canonicalName: "Home", aliases: [], evidence: novelEvidence },
    { id: "meeting", kind: "location", canonicalName: "Meeting", aliases: [], evidence: novelEvidence },
  ];
  const invitation: Claim = { id: "invited", subject: "alice", predicate: "invited-to-meeting", object: true, epistemicType: "explicit-fact", evidence: novelEvidence };
  const context: WorldModelContext = {
    sourceId: "novel",
    entities: new Map(entities.map((entity) => [entity.id, entity])),
    claims: new Map([[invitation.id, invitation]]),
    rules: new Map(),
    stateSchema: new StateSchemaRegistry(DEFAULT_STATE_FIELDS),
    ...routeContext("home", "meeting"),
  };
  const engine = new WorldEngine(root, context);
  const head = await engine.createBranch("main", "Main", {
    version: 1,
    operations: [
      { op: "set", entityId: "alice", field: "character.alive", value: true },
      { op: "set", entityId: "alice", field: "character.location", value: "home" },
    ],
  });
  const actorStore = new ActorModelStore(root);
  await actorStore.putGoal({
    id: "attend-meeting",
    actorId: "alice",
    description: "Attend the meeting after learning about it",
    priority: 0.9,
    requiresKnowledge: ["invited"],
    candidateAction: {
      title: "Alice goes to the meeting",
      action: { ...hallCampWalkAction, footprint: { reads: [{ entityId: "alice", field: "character.location" }], writes: [{ entityId: "alice", field: "character.location" }], resources: [] } },
      timeAdvance: { amount: 1, unit: "minute" },
      preconditions: [{ op: "fact-equals", entityId: "alice", field: "character.location", value: "home" }],
      proposedDelta: { version: 1, operations: [{ op: "set", entityId: "alice", field: "character.location", value: "meeting" }] },
    },
    evidence: [{ span: { sourceId: "novel", startLine: 1, endLine: 1, quoteHash: "goal-evidence" }, strength: "strong-inference" }],
  });
  const runtime = new WorldRuntime(engine, () => [], undefined, deterministicActorProposalSource(engine, actorStore));
  return { engine, runtime, head };
}

describe("actor policy", () => {
  it("keeps future-window goals latent until branch story time or their relative anchor is committed", () => {
    const base: CharacterGoal = {
      id: "future-goal",
      actorId: "alice",
      description: "Act in a later phase",
      priority: 0.8,
      requiresKnowledge: [],
      activation: {
        preconditions: [],
        afterCanonicalEventIds: [],
        storyWindow: { kind: "exact", value: "2050", precision: "year" },
      },
      evidence: [{ span: { sourceId: "novel", startLine: 50, endLine: 50, quoteHash: "future-goal" }, strength: "explicit" }],
    };
    const state = { atCommit: "head", logicalTime: { step: 0 }, values: {}, activeRuleIds: [] };

    expect(evaluateCharacterGoal(base, { state, knownClaimIds: new Set() }).active).toBe(false);
    expect(evaluateCharacterGoal(base, {
      state,
      knownClaimIds: new Set(),
      storyTime: { kind: "exact", value: "2050", precision: "year" },
    }).active).toBe(true);

    const relative: CharacterGoal = {
      ...base,
      activation: {
        preconditions: [],
        afterCanonicalEventIds: [],
        storyWindow: { kind: "relative", anchorEventId: "phase-anchor", relation: "after" },
      },
    };
    expect(evaluateCharacterGoal(relative, { state, knownClaimIds: new Set() }).active).toBe(false);
    expect(evaluateCharacterGoal(relative, {
      state,
      knownClaimIds: new Set(),
      realizedCanonicalEventIds: new Set(["phase-anchor"]),
    }).active).toBe(true);

    const personal: CharacterGoal = {
      ...base,
      activation: {
        preconditions: [],
        afterCanonicalEventIds: [],
        afterExperiencedCanonicalEventIds: ["betrayal"],
      },
    };
    expect(evaluateCharacterGoal(personal, {
      state,
      knownClaimIds: new Set(),
      realizedCanonicalEventIds: new Set(["betrayal"]),
      experiencedCanonicalEventIds: new Set(),
    })).toMatchObject({
      active: false,
      reasons: [expect.stringContaining("personally experienced")],
    });
    expect(evaluateCharacterGoal(personal, {
      state,
      knownClaimIds: new Set(),
      realizedCanonicalEventIds: new Set(["betrayal"]),
      experiencedCanonicalEventIds: new Set(["betrayal"]),
    }).active).toBe(true);
  });

  it("does not act on compiler knowledge the actor has not acquired", async () => {
    const { engine, runtime, head } = await fixture();
    const beforeKnowledge = await runtime.move({ branchId: "main", maxActorCandidates: 1, maxBackgroundCandidates: 0 });
    expect(beforeKnowledge.newHead).toBe(head);

    const learned = await engine.commitProposal({
      proposalId: "learn-invitation",
      branchId: "main",
      expectedParentCommit: head,
      source: "background",
      title: "Alice receives the invitation",
      participants: ["alice"],
      proposedTime: { kind: "unknown" },
      preconditions: [],
      proposedDelta: { version: 1, operations: [] },
      proposedKnowledge: { version: 1, operations: [{ op: "learn", actorId: "alice", claimId: "invited", status: "knows", confidence: 1 }] },
      causalParents: [],
      evidence: [],
    });
    expect(learned.report.accepted).toBe(true);

    const afterKnowledge = await runtime.move({ branchId: "main", maxActorCandidates: 1, maxBackgroundCandidates: 0 });
    expect(afterKnowledge.committedEvents).toHaveLength(1);
    expect((await engine.projector.project(afterKnowledge.newHead)).values.alice?.["character.location"]).toBe("meeting");
  });

  it("does not treat a disbelieved claim as actionable knowledge", async () => {
    const { engine, runtime, head } = await fixture();
    const learned = await engine.commitProposal({
      proposalId: "reject-invitation",
      branchId: "main",
      expectedParentCommit: head,
      source: "background",
      title: "Alice dismisses the invitation as false",
      participants: ["alice"],
      proposedTime: { kind: "unknown" },
      preconditions: [],
      proposedDelta: { version: 1, operations: [] },
      proposedKnowledge: { version: 1, operations: [{ op: "learn", actorId: "alice", claimId: "invited", status: "disbelieves", confidence: 1 }] },
      causalParents: [],
      evidence: [],
    });
    expect(learned.report.accepted).toBe(true);
    const result = await runtime.move({ branchId: "main", maxActorCandidates: 1, maxBackgroundCandidates: 0 });
    expect(result.newHead).toBe(learned.newHead);
    expect((await engine.projector.project(result.newHead)).values.alice?.["character.location"]).toBe("home");
  });

  it("lets distant workers cover local shortages without seeing a player's private decision", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-distant-"));
    roots.push(root);
    const workers = [["weaver", "cloth"], ["baker", "bread"]] as const;
    const entities: Entity[] = ["traveller", "weaver", "baker", "town", "village", "cloth", "bread"].map((id, i) => ({
      id, kind: i < 3 ? "character" : i < 5 ? "location" : "artifact", aliases: [], canonicalName: id, evidence: novelEvidence,
    }));
    const replenish = actionSchemaSchema.parse({
      ontologyVersion: "action-schema-v1", id: "replenish", name: "Replenish stock", initiatorRoleId: "worker",
      roles: [
        { id: "worker", label: "Worker", allowedEntityKinds: ["character"], minCardinality: 1, maxCardinality: 1 },
        { id: "stock", label: "Stock", allowedEntityKinds: ["artifact"], minCardinality: 1, maxCardinality: 1 },
      ], parameters: [], preconditions: [
        { op: "fact-gte", entity: { kind: "role", roleId: "worker" }, field: "character.wealth", value: 1 },
        { op: "fact-equals", entity: { kind: "role", roleId: "stock" }, field: "artifact.owner", value: { source: "role", roleId: "worker" } },
      ], stateEffects: [
        { op: "adjust-number", entity: { kind: "role", roleId: "worker" }, field: "character.wealth", amount: -1 },
        { op: "adjust-number", entity: { kind: "role", roleId: "stock" }, field: "artifact.quantity", amount: 1 },
      ], effectEnvelope: { maxStateOperations: 2, allowedStateFields: ["character.wealth", "artifact.quantity"],
        allowsKnowledge: false, allowsTimeAdvance: false, allowsSceneTransition: false },
      induction: { kind: "domain-module", moduleId: "test-work", moduleVersion: "1" }, evidence: [],
    });
    const engine = new WorldEngine(root, { sourceId: "novel", entities: new Map(entities.map(e => [e.id, e])),
      actionSchemas: new Map([[replenish.id, replenish]]),
      rules: new Map(), stateSchema: new StateSchemaRegistry(DEFAULT_STATE_FIELDS) });
    const store = new ActorModelStore(root);
    const genesis = await engine.createBranch("main", "main", { version: 1, operations: [
      { op: "set", entityId: "traveller", field: "character.alive", value: true },
      { op: "set", entityId: "traveller", field: "character.location", value: "town" },
      ...workers.flatMap(([actor, stock]) => [
        { op: "set" as const, entityId: actor, field: "character.alive", value: true },
        { op: "set" as const, entityId: actor, field: "character.location", value: "village" },
        { op: "set" as const, entityId: actor, field: "character.wealth", value: 1 },
        { op: "set" as const, entityId: stock, field: "artifact.owner", value: actor },
        { op: "set" as const, entityId: stock, field: "artifact.quantity", value: 0 },
      ]),
    ] });
    const player = await engine.commitProposal({ proposalId: "quiet", source: "player", actorId: "traveller",
      title: "Make a private plan", branchId: "main", expectedParentCommit: genesis, participants: ["traveller"],
      proposedTime: { kind: "unknown" }, preconditions: [], proposedDelta: { version: 1, operations: [
        { op: "set", entityId: "traveller", field: "character.plan", value: "visit" },
      ] }, evidence: [], causalParents: [] });
    expect(player.report.accepted).toBe(true);
    for (const [actor, stock] of workers) {
      const goal: CharacterGoal = {
        id: "supply-" + stock, actorId: actor, description: "Replace missing stock from local funds", priority: 0.5,
        requiresKnowledge: [], evidence: novelEvidence,
        activation: { afterCanonicalEventIds: [], preconditions: [{ op: "fact-lte", entityId: stock, field: "artifact.quantity", value: 0 }] },
        completion: [{ op: "fact-gte", entityId: stock, field: "artifact.quantity", value: 1 }],
        candidateAction: { title: "Make " + stock, participants: [actor, stock],
          action: { lane: "schema-bound", schemaId: replenish.id, parameters: {}, roleBindings: [
            { roleId: "worker", entityIds: [actor] }, { roleId: "stock", entityIds: [stock] },
          ] },
          preconditions: [{ op: "fact-gte", entityId: actor, field: "character.wealth", value: 1 }],
          proposedDelta: { version: 1, operations: [
            { op: "adjust-number", entityId: actor, field: "character.wealth", amount: -1 },
            { op: "adjust-number", entityId: stock, field: "artifact.quantity", amount: 1 },
          ] } },
      };
      await store.putGoal(goal);
      await store.putGoal({ ...goal, id: "private-" + stock, priority: 1, activation: { afterCanonicalEventIds: [],
        preconditions: [{ op: "fact-equals", entityId: "traveller", field: "character.plan", value: "visit" }] },
        candidateAction: { ...goal.candidateAction!, title: "React to the secret" } });
    }
    const runtime = new WorldRuntime(engine, () => [], undefined, deterministicActorProposalSource(engine, store));
    for (const count of [1, 1, 0]) {
      const result = await runtime.move({ branchId: "main", maxActorCandidates: 1, maxBackgroundCandidates: 0 });
      expect(result.committedEvents).toHaveLength(count);
    }
    const result = await engine.projections.project(await engine.branches.readHead("main"), { fresh: true });
    expect(result.history.slice(1).map(({ event }) => event.proposalSource)).toEqual(["player", "actor", "actor"]);
    for (const { event } of result.history.slice(2)) {
      expect(event.causalParents).toEqual([]);
      expect(event.participants).not.toContain("traveller");
      expect(event.title).not.toContain("secret");
    }
    for (const [actor, stock] of workers) {
      expect(result.state.values[actor]?.["character.wealth"]).toBe(0);
      expect(result.state.values[stock]?.["artifact.quantity"]).toBe(1);
    }
  });

  it("does not turn a model profile alone into a generic NPC reaction event", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-actor-reaction-"));
    roots.push(root);
    const entities: Entity[] = [
      { id: "hero", kind: "character", canonicalName: "Hero", aliases: [], evidence: novelEvidence },
      { id: "rival", kind: "character", canonicalName: "Rival", aliases: [], evidence: novelEvidence },
      { id: "room", kind: "location", canonicalName: "Room", aliases: [], evidence: novelEvidence },
    ];
    const context: WorldModelContext = {
      sourceId: "novel",
      entities: new Map(entities.map((entity) => [entity.id, entity])),
      rules: new Map(),
      stateSchema: new StateSchemaRegistry(DEFAULT_STATE_FIELDS),
    ...routeContext("home", "meeting"),
    };
    const engine = new WorldEngine(root, context);
    const genesis = await engine.createBranch("main", "Main", {
      version: 1,
      operations: [
        { op: "set", entityId: "hero", field: "character.alive", value: true },
        { op: "set", entityId: "hero", field: "character.location", value: "room" },
        { op: "set", entityId: "rival", field: "character.alive", value: true },
        { op: "set", entityId: "rival", field: "character.location", value: "room" },
      ],
    });
    const store = new ActorModelStore(root);
    await store.putModel({
      actorId: "rival",
      traits: { responsive: 0.8 },
      decisionBiases: {},
      evidence: [{ span: { sourceId: "novel", startLine: 1, endLine: 1, quoteHash: "rival-model" }, strength: "strong-inference" }],
    });
    const player = await engine.commitProposal({
      proposalId: "player-confronts-rival",
      branchId: "main",
      expectedParentCommit: genesis,
      source: "player",
      actorId: "hero",
      title: "Hero confronts Rival",
      participants: ["hero", "rival"],
      proposedTime: { kind: "unknown" },
      preconditions: [],
      proposedDelta: { version: 1, operations: [] },
      causalParents: [],
      evidence: [],
      progress: {
        version: 1,
        channels: ["relationship", "thread", "consequence", "scene"],
        threadIds: ["rivalry"],
        noveltyKey: "rivalry:confront",
        outcome: "succeeded",
        scene: { kind: "stay", beat: 2 },
      },
    });
    expect(player.report.accepted).toBe(true);
    const runtime = new WorldRuntime(engine, () => [], undefined, deterministicActorProposalSource(engine, store));

    const result = await runtime.move({ branchId: "main", maxActorCandidates: 1, maxBackgroundCandidates: 0 });

    expect(result.committedEvents).toEqual([]);
    expect(result.newHead).toBe(player.newHead);
    await store.putGoal({ id: "rival-listens", actorId: "rival", description: "Rival decides to listen", priority: 1,
      requiresKnowledge: [], activation: { preconditions: [], afterCanonicalEventIds: [] }, evidence: novelEvidence,
      candidateAction: { title: "Merely remain alive", preconditions: [], proposedDelta: { version: 1, operations: [{ op: "set", entityId: "rival", field: "character.alive", value: true }] } },
      actionPatterns: [{ title: "Listen carefully", preconditions: [], proposedDelta: { version: 1, operations: [{ op: "set", entityId: "rival", field: "character.plan", value: "listen carefully" }] } }],
    });
    const response = await runtime.move({ branchId: "main", maxActorCandidates: 1, maxBackgroundCandidates: 0 });
    expect(response.committedEvents).toHaveLength(1);
    expect((await engine.projector.project(response.newHead)).values.rival?.["character.plan"]).toBe("listen carefully");
    expect((await engine.projector.project(player.newHead)).values.rival?.["character.plan"]).toBeUndefined();
  });
});

describe("actor adjudication", () => {
  it("selects the higher-priority writer and reports the conflicting loser", () => {
    const proposal = (id: string, target: string): EventProposal => ({
      proposalId: id,
      branchId: "main",
      expectedParentCommit: "head",
      source: "actor",
      actorId: id,
      title: id,
      participants: [id],
      proposedTime: { kind: "unknown" },
      preconditions: [],
      proposedDelta: { version: 1, operations: [{ op: "set", entityId: "shared", field: "character.location", value: target }] },
      causalParents: [],
      evidence: [],
    });
    const candidates: ActorProposalCandidate[] = [
      { goalId: "low", priority: 0.2, proposal: proposal("low", "a") },
      { goalId: "high", priority: 0.9, proposal: proposal("high", "b") },
    ];
    const result = adjudicateActorCandidates(candidates, 2);
    expect(result.selected.map((candidate) => candidate.proposal.proposalId)).toEqual(["high"]);
    expect(result.conflicts).toEqual([{
      winnerProposalId: "high",
      loserProposalId: "low",
      writeKeys: ["state:shared:character.location"],
      conflictKinds: ["write-write"],
      keys: ["state:shared:character.location"],
    }]);
  });
});
