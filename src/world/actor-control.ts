import type { WorldModelContext } from "./engine.js";
import type { ActionInvocation, CanonicalEvent, EventParticipation, EventProposal } from "./model.js";

function initiators(action: ActionInvocation | undefined, roles: ReadonlyMap<string, string>): string[] {
  if (action?.lane !== "schema-bound") return [];
  const role = roles.get(action.schemaId);
  return action.roleBindings.find(binding => binding.roleId === role)?.entityIds ?? [];
}

/** A bound initiator and an independently evidenced co-agent both need authority. */
export function canonEventAgents(event: CanonicalEvent, participations: readonly EventParticipation[], roles: ReadonlyMap<string, string> = new Map()): string[] {
  return [...new Set([
    ...initiators(event.action, roles),
    ...participations.filter(p => p.eventId === event.id && p.role === "agent").map(p => p.entityId),
  ])].sort();
}

export function eventAgents(context: WorldModelContext, eventId: string): string[] {
  const event = context.events?.get(eventId);
  if (!event) return [];
  const action = event.action;
  const roles = new Map<string, string>();
  if (action?.lane === "schema-bound") {
    const schema = context.actionSchemas?.get(action.schemaId);
    if (schema) roles.set(schema.id, schema.initiatorRoleId);
  }
  return canonEventAgents(event, context.eventParticipations ?? [], roles);
}

/** Participation, receiving news and involuntary consequences do not grant the world control. */
export function takesPlayerChoice(proposal: EventProposal, actorId: string, context: WorldModelContext): boolean {
  if (proposal.actorId === actorId
    || proposal.spokenUtterances?.some(line => line.speakerId === actorId)
    || proposal.writtenMessages?.some(line => line.authorId === actorId)
    || proposal.proposedDelta.operations.some(op => "entityId" in op && op.entityId === actorId
      && "field" in op && op.field === "character.plan")) return true;
  if (proposal.action?.lane === "schema-bound") {
    const schema = context.actionSchemas?.get(proposal.action.schemaId);
    if (schema && initiators(proposal.action, new Map([[schema.id, schema.initiatorRoleId]])).includes(actorId)) return true;
  }
  const adaptation = proposal.canonicalAdaptation;
  const eventId = adaptation?.adaptedFromCanonicalEventId
    ?? (proposal.possibilityId?.startsWith("canon-") ? proposal.possibilityId.slice(6) : undefined);
  return Boolean(eventId && eventAgents(context, eventId).some(id =>
    (adaptation?.roleBindings.find(binding => binding.canonicalEntityId === id)?.boundEntityId ?? id) === actorId));
}
