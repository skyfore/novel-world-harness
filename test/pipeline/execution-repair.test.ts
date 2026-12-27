import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { executionRepairs, planTransitions } from "../../src/compiler/pipeline/execution-repair.js";
import { openingResourceRequests } from "../../src/compiler/pipeline/opening-resources.js";
import type { PreparedNovelBundle } from "../../src/compiler/prepared-cache.js";
import { evaluateCharacterGoal } from "../../src/world/actors.js";
import type { CanonicalEvent, EventParticipation, EvidenceRef, StateOperation } from "../../src/world/model.js";
import { directedStateChange } from "../../src/world/semantic-state.js";
import { semanticEffectSchema, validateSemanticEffect } from "../../src/world/semantic-effect.js";
import { emptyWorldState } from "../../src/world/state.js";

type Canon = PreparedNovelBundle["canonical"];
const bytes = Buffer.from("Both need one generator. It can power only one machine at a time.");
const evidence: EvidenceRef[] = [{ span: { sourceId: "book", startByte: 0, endByte: bytes.length, startLine: 1, endLine: 1,
  quoteHash: createHash("sha256").update(bytes).digest("hex") }, strength: "explicit" }];
const actors = ["lin", "mo"];
function event(id: string, participants: string[], operations: StateOperation[] = []): CanonicalEvent {
  return { id, title: id, participants, observedOutcome: { version: 1, operations }, preconditions: [], causalParents: [],
    storyTime: { kind: "unknown" }, sceneOccurrenceIds: ["scene"], confidence: 1, evidence };
}
function role(eventId: string, entityId: string, role: EventParticipation["role"]): EventParticipation {
  return { id: [eventId, entityId, role].join("-"), eventId, entityId, role, confidence: 1, evidence,
    ...(actors.includes(entityId) ? { presence: "physical" as const } : {}) };
}
function sample(): Canon {
  return {
    entities: [...actors, "generator"].map(id => ({ id, kind: actors.includes(id) ? "character" : "artifact", aliases: [], canonicalName: id, evidence })),
    events: [event("stock", ["generator"], [{ op: "set", entityId: "generator", field: "artifact.quantity", value: 1 }]),
      event("need", [...actors, "generator"]), { ...event("limit", ["generator"]), title: "It can power only one machine at a time." }],
    initialWorld: { participantPresence: actors.map(entityId => ({ entityId, mode: "physical" })), evidence,
      delta: { version: 1, operations: actors.flatMap(entityId => [
        { op: "set", entityId, field: "character.alive", value: true },
        { op: "set", entityId, field: "character.location", value: "lab" },
      ]) } },
    goals: actors.map(id => ({ id: "need-" + id, actorId: id, targetIds: ["generator"], description: "Need the generator", priority: 1, requiresKnowledge: [], evidence })),
    eventParticipations: [role("need", "generator", "instrument"), ...actors.map(id => role("need", id, "experiencer")), role("limit", "generator", "theme")],
    semanticEffects: [], eventRelations: [], eventExecutions: [], normTemplates: [],
  } as unknown as Canon;
}

describe("source-grounded execution repair", () => {
  it("proposes once per actor without transferring, operating or reserving the instrument", () => {
    const c = sample(), before = structuredClone(c);
    const { goals, additions } = openingResourceRequests(c, bytes);
    expect(goals.map(g => g.actorId)).toEqual(actors);
    expect(additions.map(op => "field" in op && op.field)).toEqual(["artifact.quantity", "artifact.deviceLimit", "character.resourceNeeds", "character.resourceNeeds"]);
    expect(c).toEqual(before);
    c.goals.push(...goals);
    c.initialWorld.delta.operations.push(...additions);
    expect(openingResourceRequests(c, bytes)).toEqual({ goals: [], additions: [] });
    const unconstrained = sample();
    unconstrained.events.pop();
    expect(openingResourceRequests(unconstrained, bytes).additions).not.toContainEqual(expect.objectContaining({ field: "artifact.deviceLimit" }));
  });

  it("never infers an opening need from future intention, remote actors, mere presence or a stale citation", () => {
    const c = sample();
    expect(openingResourceRequests(c, bytes.subarray(0, 8)).goals).toEqual([]);
    c.goals[0]!.activation = { afterCanonicalEventIds: ["later"], preconditions: [] };
    expect(openingResourceRequests(c, bytes).additions).toEqual([]);
    const absent = sample();
    absent.eventParticipations = absent.eventParticipations.filter(p => p.entityId !== "mo");
    expect(openingResourceRequests(absent, bytes).goals).toEqual([]);
    const away = sample();
    away.initialWorld.delta.operations[3] = { op: "set", entityId: "mo", field: "character.location", value: "elsewhere" };
    expect(openingResourceRequests(away, bytes).goals).toEqual([]);
  });

  it("accepts only exact, explicit agentless stock observations without granting an action", () => {
    const c = sample(), stock = c.events[0]!;
    c.eventParticipations.push(role("stock", "generator", "theme"));
    const effect = semanticEffectSchema.parse({ ontologyVersion: "semantic-effect-v1", id: "count", kind: "state-change",
      canonicalEventId: stock.id, subjectEntityId: "generator", validTime: stock.storyTime, evidence,
      args: { field: "artifact.quantity", value: 1 }, lowering: { status: "unmapped", reason: "missing-execution" } });
    c.semanticEffects = [effect];
    const repairs = executionRepairs(c, bytes);
    expect(repairs).toMatchObject({ actions: [], bindings: [], events: [], mapped: [{ lowering: { status: "observed-stock" } }] });
    const catalog = { entities: new Map(c.entities.map(e => [e.id, e])), events: new Map([[stock.id, stock]]),
      eventParticipations: new Map(c.eventParticipations.map(p => [p.id, p])) };
    const checked = repairs.mapped[0]!;
    expect(validateSemanticEffect(checked, catalog)).toEqual([]);
    for (const change of [
      { args: { field: "artifact.quantity", value: 2 } },
      { args: { field: "artifact.deviceLimit", value: 1 } },
      { evidence: [{ ...evidence[0], strength: "weak-inference" }] },
      { evidence: [{ ...evidence[0], span: { ...evidence[0]!.span, endByte: bytes.length + 1 } }] },
    ]) {
      const invalid = semanticEffectSchema.parse({ ...checked, ...change });
      expect(validateSemanticEffect(invalid, catalog)).toContainEqual(expect.objectContaining({ code: "SEMANTIC_EFFECT_LOWERING_MISMATCH" }));
    }
    c.eventParticipations.push(role("stock", "lin", "agent"));
    expect(executionRepairs(c, bytes).mapped).toEqual([]);
  });

  it("binds only the exact witnessed handoff including both inventory changes", () => {
    const c = sample();
    const custody = { op: "set", entityId: "generator", field: "artifact.custodian", value: "mo" } as const;
    const move = event("pass", [...actors, "generator"], [custody]);
    c.events = [move];
    c.eventParticipations = [role("pass", "lin", "agent"), role("pass", "generator", "theme"), role("pass", "mo", "beneficiary")];
    c.semanticEffects = [semanticEffectSchema.parse({ ontologyVersion: "semantic-effect-v1", id: "pass-1", kind: "state-change",
      canonicalEventId: move.id, subjectEntityId: "generator", validTime: move.storyTime, evidence,
      args: { field: custody.field, value: custody.value }, lowering: { status: "unmapped", reason: "missing-execution" } })];
    const result = executionRepairs(c, bytes);
    expect(result.mapped).toHaveLength(1);
    expect(result.actions[0]?.visibility).toEqual("engine");
    expect(result.events[0]?.observedOutcome.operations).toEqual([custody,
      { op: "remove-member", entityId: "lin", field: "character.inventory", member: "generator" },
      { op: "add-member", entityId: "mo", field: "character.inventory", member: "generator" }]);
    c.events = result.events;
    expect(executionRepairs(c, bytes).mapped).toHaveLength(1);
    c.events[0]!.observedOutcome.operations.push({ op: "remove-member", entityId: "mo", field: "character.inventory", member: "extra" });
    expect(executionRepairs(c, bytes).mapped).toEqual([]);
    c.events = [move];
    c.eventParticipations.pop();
    expect(executionRepairs(c, bytes).bindings).toEqual([]);
  });

  it("requires a common witnessed opening anchor for contemporaneous typed needs", () => {
    const c = sample();
    const need = c.events[1]!, arrival = event("arrive", actors, c.initialWorld.delta.operations);
    c.events.push(arrival);
    for (const goal of c.goals) {
      goal.activation = { afterCanonicalEventIds: [need.id], preconditions: [] };
      need.observedOutcome.operations.push({ op: "add-member", entityId: goal.actorId, field: "character.resourceNeeds", member: "generator" });
    }
    need.storyTime = { kind: "relative", anchorEventId: arrival.id, relation: "during" };
    expect(openingResourceRequests(c, bytes).goals.map(g => g.actorId)).toEqual(actors);
    c.goals[0]!.activation!.afterCanonicalEventIds.push("later");
    expect(openingResourceRequests(c, bytes).goals).toEqual([]);
    c.goals[0]!.activation!.afterCanonicalEventIds.pop();
    need.storyTime.relation = "after";
    expect(openingResourceRequests(c, bytes).goals).toEqual([]);
  });

  it("binds compatible duplicates to one private execution and checks the projection against the original operands", () => {
    const c = sample();
    c.events = [event("loss", actors)];
    c.eventParticipations = [role("loss", "lin", "agent")];
    c.semanticEffects = ["one", "two"].map(id => semanticEffectSchema.parse({ ontologyVersion: "semantic-effect-v1", id, kind: "state-change",
      canonicalEventId: "loss", subjectEntityId: "lin", validTime: { kind: "unknown" }, evidence,
      args: { field: "character.trust.mo", value: false }, lowering: { status: "unmapped", reason: "missing-execution" } }));
    const result = executionRepairs(c, bytes);
    expect(result.mapped).toHaveLength(2);
    expect(result.actions.map(a => a.visibility)).toEqual(["engine"]);
    expect(result.bindings).toHaveLength(1);
    const changed = result.events[0]!;
    expect(changed.observedOutcome.operations).toEqual([{ op: "add-member", entityId: "lin", field: "character.trustLostIn", member: "mo" }]);
    const catalog = { entities: new Map(c.entities.map(e => [e.id, e])), events: new Map([[changed.id, changed]]),
      eventParticipations: new Map(c.eventParticipations.map(r => [r.id, r])), eventExecutions: new Map(result.bindings.map(e => [e.id, e])),
      actionSchemas: new Map(result.actions.map(a => [a.id, a])) };
    const [effect] = result.mapped;
    expect(validateSemanticEffect(effect!, catalog)).toEqual([]);
    const forged = semanticEffectSchema.parse({ ...effect, args: { field: "character.trust.lin", value: false } });
    expect(validateSemanticEffect(forged, catalog).map(i => i.code)).toContain("SEMANTIC_EFFECT_LOWERING_MISMATCH");
    expect(executionRepairs(c, Buffer.alloc(bytes.length)).mapped).toEqual([]);
    c.semanticEffects[1] = semanticEffectSchema.parse({ ...c.semanticEffects[1], args: { field: "character.unregistered", value: false } });
    expect(executionRepairs(c, bytes)).toEqual({ events: [], mapped: [], bindings: [], actions: [] });
    expect(c.semanticEffects.every(e => e.lowering.status === "unmapped")).toBe(true);
  });

  it("requires a uniquely grounded goal expiry and personal experience before switching plans", () => {
    const c = sample();
    const loss = event("loss", actors, [{ op: "add-member", entityId: "lin", field: "character.withdrawnSupport", member: "mo" }]);
    const goal = { ...c.goals[0]!, id: "goal-help-mo", targetIds: ["mo"] };
    const catalog = { entities: new Map(c.entities.map(e => [e.id, e])), goals: new Map([[goal.id, goal]]) };
    const effect = semanticEffectSchema.parse({ ontologyVersion: "semantic-effect-v1", id: "end", kind: "state-change",
      canonicalEventId: "loss", subjectEntityId: "lin", validTime: { kind: "unknown" }, evidence,
      args: { field: "character.goal.help-mo.active", value: false }, lowering: { status: "unmapped", reason: "missing-execution" } });
    expect(directedStateChange(effect, loss, catalog)).toBeUndefined();
    goal.expiry = [{ op: "story-time-at-or-after", time: { kind: "relative", relation: "during", anchorEventId: "loss" } }];
    expect(directedStateChange(effect, loss, catalog)).toEqual(loss.observedOutcome.operations[0]);
    catalog.goals.set("also-help-mo", { ...goal, id: "also-help-mo" });
    expect(directedStateChange(effect, loss, catalog)).toBeUndefined();
    c.events = [event("seen", ["lin"]), loss, event("plan", ["lin"], [{ op: "set", entityId: "lin", field: "character.plan", value: "warn" }])];
    c.eventParticipations = [role("seen", "lin", "experiencer"), role("plan", "lin", "agent")];
    c.eventRelations = ["loss", "plan"].map(toEventId => ({ id: "relation-" + toEventId, fromEventId: "seen", toEventId,
      type: "motivates", operationality: "motivational", motivatedActorIds: ["lin"], status: "explicit", confidence: 1, evidence, mechanism: "witness" }));
    const transitions = planTransitions(c, []);
    expect(transitions).toHaveLength(1);
    const state = emptyWorldState("fork");
    state.values.lin = { "character.withdrawnSupport": ["mo"] };
    const phase = { state, knownClaimIds: new Set<string>(), realizedCanonicalEventIds: new Set(["seen", "loss"]) };
    expect(evaluateCharacterGoal(goal, phase).expired).toBe(true);
    expect(evaluateCharacterGoal(transitions[0]!, phase).active).toBe(false);
    expect(evaluateCharacterGoal(transitions[0]!, { ...phase, experiencedCanonicalEventIds: new Set(["seen"]) }).active).toBe(true);
    c.eventRelations[0]!.status = "inferred";
    expect(planTransitions(c, [])).toEqual([]);
  });
});
