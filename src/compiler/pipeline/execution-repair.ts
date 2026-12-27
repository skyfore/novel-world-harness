import { ACTION_ONTOLOGY_VERSION, type ActionSchema, type ActionStateEffectTemplate } from "../../world/action-ontology.js";
import { contentHash } from "../../world/canonical.js";
import type { CharacterGoal } from "../../world/actors.js";
import type { EventExecution } from "../../world/event-execution.js";
import type { CanonicalEvent, Entity, EventParticipation, StateOperation } from "../../world/model.js";
import { effectsByEvent, observedStock, type SemanticEffect } from "../../world/semantic-effect.js";
import { BID_RESOURCE, occurrenceMeaningIssues } from "../../world/resource-contest.js";
import { directedStateChange, sharedPassage } from "../../world/semantic-state.js";
import { EvidenceAssertionStore } from "../evidence-assertions.js";
import type { CompilerProposalKind } from "../proposals.js";
import { convergeCanonical, submitCanonical } from "./canon.js";
import { PRIORITIZE_DESTINATION } from "./domain-modules.js";
import { openingResourceRequests } from "./opening-resources.js";
import { sharedRouteChoices } from "./shared-plans.js";
import { contestRepairs } from "./contest-repair.js";
import { verifiedPassage } from "./text.js";
import type { StageContext } from "./runner.js";
import type { PipelineView } from "./view.js";
import { installDomainModules } from "./world.js";

type Canon = PipelineView["bundle"]["canonical"];
const byId = <T extends { id: string }>(items: readonly T[]) => new Map(items.map(item => [item.id, item]));

/** A witnessed handoff, not merely a custody assertion, changes both inventories. */
export function handoffOperations(event: CanonicalEvent, roles: readonly EventParticipation[], entities: ReadonlyMap<string, Entity>): StateOperation[] {
  const operations = event.observedOutcome.operations;
  const agents = roles.filter(p => p.role === "agent" && p.presence === "physical");
  if (agents.length !== 1) return [];
  const giver = agents[0]!.entityId, additions: StateOperation[] = [];
  if (entities.get(giver)?.kind !== "character" || !event.participants.includes(giver)) return [];
  for (const op of operations) {
    if (op.op !== "set" || op.field !== "artifact.custodian" || typeof op.value !== "string" || op.value === giver
      || !event.participants.includes(op.entityId) || !event.participants.includes(op.value)
      || operations.some(other => other !== op && "field" in other && other.field === op.field && other.entityId === op.entityId)
      || entities.get(op.value)?.kind !== "character" || entities.get(op.entityId)?.kind !== "artifact"
      || !roles.some(p => p.entityId === op.entityId && p.role === "theme")
      || !roles.some(p => p.entityId === op.value && p.presence === "physical" && (p.role === "destination" || p.role === "beneficiary"))) continue;
    const pair: StateOperation[] = [
      { op: "remove-member", entityId: giver, field: "character.inventory", member: op.entityId },
      { op: "add-member", entityId: op.value, field: "character.inventory", member: op.entityId },
    ];
    if (operations.some(other => "field" in other && other.field === "character.inventory"
      && (!("member" in other) || other.member === op.entityId) && !pair.some(p => contentHash(p) === contentHash(other)))) continue;
    additions.push(...pair.filter(change => !operations.some(other => contentHash(other) === contentHash(change))));
  }
  return additions;
}

function mechanism(event: CanonicalEvent, actorId: string, statement: string, transfer: boolean) {
  const key = contentHash([event.id, event.evidence, event.observedOutcome]).slice(0, 24);
  const stateEffects: ActionStateEffectTemplate[] = [];
  for (const op of event.observedOutcome.operations) {
    if (op.op !== "set" && op.op !== "add-member" && !(transfer && op.op === "remove-member")) return;
    const entity = op.entityId === actorId ? { kind: "role" as const, roleId: "actor" } : { kind: "entity" as const, entityId: op.entityId };
    stateEffects.push(op.op === "set"
      ? { op: "set", entity, field: op.field, value: { source: "literal", value: op.value }, required: true }
      : { op: op.op, entity, field: op.field, member: { kind: "entity", entityId: op.member }, required: true });
  }
  // Private execution of one occurrence. Never disclose an observed result as a general player ability.
  const schema: ActionSchema = {
    ontologyVersion: ACTION_ONTOLOGY_VERSION, id: "occurrence-action-" + key, visibility: "engine", name: event.title,
    initiatorRoleId: "actor", roles: [{ id: "actor", label: "Actor", allowedEntityKinds: ["character"], minCardinality: 1, maxCardinality: 1 }],
    parameters: [], preconditions: [], stateEffects, evidence: event.evidence,
    effectEnvelope: { allowedStateFields: [...new Set(stateEffects.map(op => op.field))], maxStateOperations: stateEffects.length,
      allowsKnowledge: false, allowsTimeAdvance: false, allowsSceneTransition: false },
    induction: { kind: "source-statement", statement },
  };
  const binding: EventExecution = {
    id: "execution-" + key, actorId, canonicalEventId: event.id, evidence: event.evidence,
    action: { lane: "schema-bound", schemaId: schema.id, roleBindings: [{ roleId: "actor", entityIds: [actorId] }], parameters: {} },
  };
  return { schema, binding };
}

export function executionRepairs(c: Canon, bytes: Uint8Array) {
  const catalog = { entities: byId(c.entities), goals: byId(c.goals), normTemplates: byId(c.normTemplates) };
  const effects = effectsByEvent(c.semanticEffects ?? []);
  const bound = new Set(c.eventExecutions.filter(x => x.action).map(x => x.canonicalEventId));
  const participants = new Map<string, EventParticipation[]>();
  for (const p of c.eventParticipations) {
    const list = participants.get(p.eventId) ?? [];
    list.push(p);
    participants.set(p.eventId, list);
  }
  const events: CanonicalEvent[] = [], actions: ActionSchema[] = [], bindings: EventExecution[] = [], mapped: SemanticEffect[] = [];
  for (const original of c.events) {
    if (original.action || bound.has(original.id)) continue;
    const roles = participants.get(original.id) ?? [];
    const pending = effects.get(original.id);
    const handoff = handoffOperations(original, roles, catalog.entities);
    if (!handoff.length && !pending?.length) continue;
    const passages = original.evidence.map(ref => verifiedPassage(bytes, ref));
    if (!passages.length || !passages.every(Boolean)) continue;
    const ops = [...original.observedOutcome.operations, ...handoff];
    if (handoff.length) events.push({ ...original, observedOutcome: { version: 1, operations: ops } });
    const [stock] = pending ?? [];
    if (pending?.length === 1 && stock?.kind === "state-change" && stock.lowering.status === "unmapped"
      && stock.lowering.reason === "missing-execution" && stock.evidence.every(ref => verifiedPassage(bytes, ref))
      && observedStock(stock, original, catalog, roles)) {
      mapped.push({ ...stock, lowering: { status: "observed-stock" } });
      continue;
    }
    const agents = roles.filter(p => p.role === "agent" && p.presence === "physical");
    if (!pending?.length || agents.length !== 1 || original.observedKnowledge || original.timeAdvance) continue;
    const actorId = agents[0]!.entityId;
    const statement = passages.length === 1 && passages[0];
    if (!statement || statement.length > 500 || catalog.entities.get(actorId)?.kind !== "character" || !original.participants.includes(actorId)) continue;
    const custody = ops.filter(op => op.op === "set" && op.field === "artifact.custodian");
    const pair = custody.length === 1 ? handoffOperations({ ...original, observedOutcome: { version: 1, operations: custody } }, roles, catalog.entities) : [];
    const transfer = ops.length === 3 && pair.length === 2 && pair.every(change => ops.some(op => contentHash(change) === contentHash(op)));
    const projected = new Set<string>();
    const supported = pending.every(effect => {
      if (effect.kind !== "state-change" || effect.lowering.status !== "unmapped" || !sharedPassage(effect.evidence, original.evidence)
        || !effect.evidence.every(ref => verifiedPassage(bytes, ref)) || contentHash(effect.validTime) !== contentHash(original.storyTime)) return false;
      const { field, value } = effect.args, entityId = effect.subjectEntityId;
      if (!original.participants.includes(entityId)) return false;
      let op = directedStateChange(effect, original, catalog);
      if (op && entityId === actorId) projected.add(effect.id);
      else if (field === "artifact.operatingState" && (value === "started" || value === "stopped")
        && roles.some(p => p.entityId === entityId && p.role === "patient") && catalog.entities.get(entityId)?.kind === "artifact") {
        op = { op: "set", entityId, field, value };
      } else if (transfer && field === "artifact.custodian" && effect.lowering.reason === "missing-execution"
        && custody.some(x => x.op === "set" && x.entityId === entityId && x.value === value)) {
        op = { op: "set", entityId, field, value };
      } else if (field === "character.plan" && entityId === actorId && typeof value === "string"
        && original.observedOutcome.operations.some(x => x.op === "set" && x.entityId === entityId && x.field === field && x.value === value)) {
        op = { op: "set", entityId, field, value };
      } else return false;
      if (!("field" in op)) return false;
      if (ops.some(previous => contentHash(previous) === contentHash(op))) return true;
      if (ops.some(previous => "field" in previous && previous.entityId === entityId && previous.field === op.field)) return false;
      ops.push(op);
      return true;
    });
    if (!supported) continue;
    const event = { ...original, observedOutcome: { version: 1 as const, operations: ops } };
    const execution = mechanism(event, actorId, statement, transfer);
    if (!execution) continue;
    if (!handoff.length && ops.length !== original.observedOutcome.operations.length) events.push(event);
    actions.push(execution.schema);
    bindings.push(execution.binding);
    for (const effect of pending) if (effect.kind === "state-change") {
      mapped.push({ ...effect, lowering: { status: "mapped", executionId: execution.binding.id,
        ...(projected.has(effect.id) ? { projection: "directed-member" as const } : {}) } });
    }
  }
  return { events, actions, bindings, mapped };
}

/** A withdrawal tells us when support ends, not when it first became active.
 * Attach an earlier commitment only if a goal covering both passages and a
 * separately event-gated plan for the same pair identify one unique anchor. */
function anchoredSupportGoals(c: Canon, changes: readonly CanonicalEvent[]) {
  const events = byId([...c.events, ...changes]);
  const result: CharacterGoal[] = [];
  for (const goal of c.goals) {
    if (goal.activation || goal.candidateAction || goal.actionPatterns?.length || goal.targetIds?.length !== 1) continue;
    const expiry = goal.expiry?.length === 1 && goal.expiry[0];
    if (!expiry || expiry.op !== "story-time-at-or-after" || expiry.time.kind !== "relative"
      || expiry.time.relation !== "during" || expiry.time.offset) continue;
    const actor = goal.actorId, target = goal.targetIds[0]!;
    const end = events.get(expiry.time.anchorEventId);
    if (!end?.observedOutcome.operations.some(op => op.op === "add-member" && op.entityId === actor
      && op.field === "character.withdrawnSupport" && op.member === target)) continue;
    const related = c.goals.filter(other => other.id !== goal.id && other.actorId === actor && other.targetIds?.includes(target));
    const anchors = new Set<string>();
    for (const plan of related) {
      if (plan.activation?.afterCanonicalEventIds.length !== 1) continue;
      const start = events.get(plan.activation.afterCanonicalEventIds[0]!);
      if (!start || start.id === end.id || !start.participants.includes(target)
        || !start.observedOutcome.operations.some(op => op.op === "set" && op.entityId === actor && op.field === "character.plan")
        || !sharedPassage(plan.evidence, start.evidence)
        || !related.some(link => link.id !== plan.id && sharedPassage(link.evidence, start.evidence) && sharedPassage(link.evidence, goal.evidence))
        || !c.eventParticipations.some(p => p.eventId === start.id && p.entityId === actor && p.role === "agent" && p.presence === "physical")) continue;
      anchors.add(start.id);
    }
    if (anchors.size === 1) {
      const start = events.get([...anchors][0]!)!;
      result.push({ ...goal, activation: { preconditions: [], afterCanonicalEventIds: [start.id] },
        evidence: [...goal.evidence, ...start.evidence] });
    }
  }
  return result;
}

/** A personally witnessed cause may motivate both withdrawal and a new plan.
 * Reuse the actual prior state change, not a paraphrase of the old plan.
 * This action adopts the intention only; it cannot realize the later deed. */
export function planTransitions(c: Canon, changedEvents: readonly CanonicalEvent[]): CharacterGoal[] {
  const events = byId([...c.events, ...changedEvents]);
  const motivations = c.eventRelations.filter(r => r.type === "motivates" && r.status === "explicit" && r.operationality === "motivational");
  const goals: CharacterGoal[] = [];
  for (const cause of motivations) {
    const withdrawal = events.get(cause.toEventId);
    if (!withdrawal) continue;
    for (const withdrawalOp of withdrawal.observedOutcome.operations) {
      if (withdrawalOp.op !== "add-member" || withdrawalOp.field !== "character.withdrawnSupport") continue;
      const actorId = withdrawalOp.entityId;
      if (!cause.motivatedActorIds?.includes(actorId) || !c.eventParticipations.some(p => p.eventId === cause.fromEventId
        && p.role === "experiencer" && p.presence === "physical" && p.entityId === actorId)) continue;
      const changes = motivations.filter(other => other.fromEventId === cause.fromEventId && other.toEventId !== cause.toEventId
        && other.motivatedActorIds?.includes(actorId)).map(other => events.get(other.toEventId)).filter((next): next is CanonicalEvent =>
        Boolean(next && !next.preconditions.length && !next.observedKnowledge && next.observedOutcome.operations.length === 1
          && sharedPassage(next.evidence, withdrawal.evidence) && contentHash(next.storyTime) === contentHash(withdrawal.storyTime)));
      if (changes.length !== 1) continue;
      const next = changes[0]!, op = next.observedOutcome.operations[0]!;
      if (op.op !== "set" || op.field !== "character.plan" || op.entityId !== actorId || typeof op.value !== "string"
        || !c.eventParticipations.some(p => p.eventId === next.id && p.entityId === actorId && p.role === "agent" && p.presence === "physical")) continue;
      const id = "plan-change-" + contentHash([actorId, cause.fromEventId, withdrawal.id, next.id]).slice(0, 24);
      if (goals.some(g => g.id === id) || c.goals.some(g => g.id === id)) continue;
      const prior = { op: "entity-in" as const, entityId: actorId, field: withdrawalOp.field, member: withdrawalOp.member };
      goals.push({ id, actorId, description: next.title, priority: 1, requiresKnowledge: [], evidence: [...cause.evidence, ...next.evidence],
        activation: { afterExperiencedCanonicalEventIds: [cause.fromEventId], afterCanonicalEventIds: [withdrawal.id], preconditions: [prior] },
        completion: [{ op: "fact-equals", entityId: actorId, field: op.field, value: op.value }],
        expiry: [{ op: "story-time-at-or-after", time: { kind: "relative", relation: "during", anchorEventId: next.id } }],
        candidateAction: { title: next.title, preconditions: [prior], proposedDelta: next.observedOutcome } });
    }
  }
  return goals;
}

/** Lower only an explicit planning goal. The selected destination comes from
 * its completion predicate, never from the order of a set, a journey or the
 * eventual outcome of the wider commitment. */
export function destinationChoices(c: Canon, bytes: Uint8Array): CharacterGoal[] {
  const entities = byId(c.entities), events = byId(c.events);
  const result: CharacterGoal[] = [];
  for (const goal of c.goals) {
    if (goal.candidateAction || goal.actionPatterns?.length || goal.completion?.length !== 1) continue;
    const choice = goal.completion[0]!, id = goal.actorId;
    if (choice.op !== "fact-equals" || choice.entityId !== id || choice.field !== "character.priorityDestination"
      || typeof choice.value !== "string" || entities.get(choice.value)?.kind !== "location"
      || !goal.targetIds?.includes(choice.value) || !goal.evidence.every(ref => verifiedPassage(bytes, ref))) continue;
    const place = choice.value;
    const route = goal.activation?.preconditions.find(p => p.op === "entity-in" && p.entityId === id
      && p.field === "character.proposedDestinations" && p.member === place);
    if (route?.op !== "entity-in" || !goal.activation?.afterCanonicalEventIds.some(anchor => {
      const e = events.get(anchor);
      return e?.participants.includes(id) && e.participants.includes(place)
        && sharedPassage(goal.evidence, e.evidence) && e.evidence.every(ref => verifiedPassage(bytes, ref))
        && e.observedOutcome.operations.some(op => op.op === "set" && op.entityId === id
          && op.field === route.field && Array.isArray(op.value) && op.value.includes(place));
    })) continue;
    result.push({ ...goal, candidateAction: {
      title: goal.description, participants: [id, place], preconditions: [route],
      action: { lane: "schema-bound", schemaId: PRIORITIZE_DESTINATION, parameters: {}, roleBindings: [
        { roleId: "planner", entityIds: [id] }, { roleId: "place", entityIds: [place] },
      ] }, proposedDelta: { version: 1, operations: [{ op: "set", entityId: id, field: choice.field, value: place }] },
    } });
  }
  return result;
}

/** Lift a source-described attempt into a choice, never into an approval.
 * The scene clock can reach the trigger before its canonical outcome is
 * committed. A role must have its own witnessed need and grounded bid. */
export function contestGoals(c: Canon, bytes: Uint8Array): CharacterGoal[] {
  const events = byId(c.events), entities = byId(c.entities);
  const result: CharacterGoal[] = [];
  for (const event of c.events) {
    const rule = event.resourceContest;
    if (!rule || occurrenceMeaningIssues(event, entities, events).length) continue;
    const trigger = events.get(rule.triggerEventId)!, attempt = events.get(rule.attemptEventId)!;
    if (trigger.storyTime.kind === "unknown" || trigger.storyTime.kind === "relative"
      || ![trigger, attempt, event].every(e => e.evidence.length && e.evidence.every(ref => verifiedPassage(bytes, ref)))) continue;
    for (const id of rule.contenderIds) {
      const resource = rule.resourceId;
      if (!attempt.observedOutcome.operations.some(op => op.op === "add-member" && op.entityId === id
        && op.field === "character.resourceBids" && op.member === resource)) continue;
      const candidates = c.goals.filter(g => {
        const window = g.activation?.storyWindow, action = g.candidateAction;
        return g.actorId === id && g.targetIds?.includes(resource) && sharedPassage(g.evidence, attempt.evidence)
          && g.evidence.every(ref => verifiedPassage(bytes, ref)) && window?.kind === "relative"
          && window.relation === "during" && window.anchorEventId === trigger.id && !window.offset
          && !g.completion?.length && !g.actionPatterns?.length && action && !action.proposedDelta.operations.length
          && Object.keys(action).every(key => ["participants", "title", "proposedDelta", "preconditions"].includes(key));
      });
      if (candidates.length > 1) continue;
      let goal = candidates.at(0);
      if (!goal && c.eventParticipations.some(p => p.eventId === attempt.id && p.entityId === id && p.role === "agent" && p.presence === "physical")
        && c.eventParticipations.some(p => p.eventId === attempt.id && p.entityId === resource && p.role === "theme")) {
        const key = "bid-" + contentHash([attempt.id, id, resource]).slice(0, 24);
        if (!c.goals.some(g => g.id === key || g.actorId === id && g.targetIds?.includes(resource) && sharedPassage(g.evidence, attempt.evidence))) {
          const name = entities.get(resource)!.canonicalName;
          const description = /\p{Script=Han}/u.test(name) ? "争取使用" + name : "Bid for " + name;
          goal = { id: key, actorId: id, description, priority: 1, requiresKnowledge: [], targetIds: [resource],
            activation: { afterCanonicalEventIds: [], preconditions: [] }, evidence: attempt.evidence };
        }
      }
      if (!goal) continue;
      const need = { op: "entity-in" as const, entityId: id, field: "character.resourceNeeds", member: resource };
      const bid = { op: "add-member" as const, entityId: id, field: "character.resourceBids", member: resource };
      result.push({ ...goal, activation: { ...goal.activation!, storyWindow: trigger.storyTime },
        completion: [{ ...bid, op: "entity-in" }], candidateAction: {
          title: goal.candidateAction?.title ?? goal.description, participants: [id, resource], preconditions: [...(goal.candidateAction?.preconditions ?? []), need],
          action: { lane: "schema-bound", schemaId: BID_RESOURCE, parameters: {}, roleBindings: [
            { roleId: "bidder", entityIds: [id] }, { roleId: "item", entityIds: [resource] },
          ] }, proposedDelta: { version: 1, operations: [bid] },
        } });
    }
  }
  return result;
}

/** Apply only through the usual source-scoped proposal, evidence and convergence checks. */
export async function repairExecution(ctx: StageContext, view: PipelineView) {
  const original = view.bundle.canonical, bytes = view.bytes.subarray(0, ctx.limit);
  const contest = contestRepairs(view, bytes, await ctx.store.lifeReviews(ctx.limit));
  const c = { ...original, events: [...byId([...original.events, ...contest.prerequisites, ...contest.events]).values()] };
  const opening = openingResourceRequests(c, bytes);
  const repairs = executionRepairs(c, bytes);
  const transitions = planTransitions(c, repairs.events);
  const routes = sharedRouteChoices(c, bytes);
  const choices = destinationChoices({ ...c, events: [...byId([...c.events, ...routes.events]).values()], goals: [...c.goals, ...routes.goals] }, bytes);
  const support = [...anchoredSupportGoals(c, repairs.events), ...choices, ...contestGoals(c, bytes)];
  const evidence = new EvidenceAssertionStore(ctx.root);
  const scope = "mechanisms-" + ctx.sourceId;
  const submit = async (kind: CompilerProposalKind, payload: { id: string } | Canon["initialWorld"], original?: unknown) => {
    const id = "id" in payload ? payload.id : "initial-world";
    const prior = original !== undefined ? await evidence.bindingForArtifact(kind, id,
      kind === "initial-world" ? contentHash(original) : undefined) : null;
    if (prior && prior.artifactHash !== contentHash(original)) throw new Error("Stale evidence for " + kind + "/" + id);
    await submitCanonical({ ...ctx, generatedBy: {} }, scope, kind, payload, "pipeline-mechanisms", prior?.assertions);
  };
  // An adjudication is validated against the committed attempt. Repair this
  // prerequisite before proposing any scene links or conditional references.
  const events = byId(original.events), effects = byId(c.semanticEffects ?? []), goals = byId(c.goals), scenes = byId(c.sceneOccurrences);
  if (contest.prerequisites.length) {
    for (const attempt of contest.prerequisites) {
      await submit("canonical-event", attempt, events.get(attempt.id));
      events.set(attempt.id, attempt);
    }
    const issues = await convergeCanonical(ctx);
    if (issues.length) return issues;
  }
  if (opening.goals.length || support.some(g => g.candidateAction?.action?.lane === "schema-bound")) await installDomainModules(ctx);
  if (opening.additions.length) await submit("initial-world", { ...c.initialWorld,
    delta: { version: 1, operations: [...c.initialWorld.delta.operations, ...opening.additions] } }, c.initialWorld);
  for (const goal of [...opening.goals, ...transitions]) await submit("character-goal", goal);
  for (const scene of contest.scenes) await submit("scene-occurrence", scene, scenes.get(scene.id));
  for (const goal of support) await submit("character-goal", goal, goals.get(goal.id));
  for (const event of byId([...contest.events, ...routes.events, ...repairs.events]).values()) await submit("canonical-event", event, events.get(event.id));
  for (const schema of repairs.actions) await submit("action-schema", schema);
  for (const binding of repairs.bindings) await submit("event-execution", binding);
  for (const effect of repairs.mapped) await submit("semantic-effect", effect, effects.get(effect.id));
  if (!opening.goals.length && !transitions.length && !support.length && !contest.events.length && !repairs.events.length && !repairs.bindings.length && !repairs.mapped.length) return [];
  return convergeCanonical(ctx);
}
