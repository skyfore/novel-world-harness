import { contentHash } from "./canonical.js";
import type { WorldModelContext } from "./engine.js";
import type { HistoryPremise } from "./initial.js";
import type { Predicate } from "./model.js";
import type { WorldProjectionBundle } from "./projection-service.js";

export type HistoricalImpact = {
  originId: string;
  resolution: HistoryPremise["resolution"];
  reviewWhen: string;
  firstEventId?: string;
  lastEventId?: string;
  affectedEvents: number;
  lastEventByPerson: Record<string, string>;
};

function addresses(predicate: Predicate): string[] {
  if (predicate.op === "any" || predicate.op === "all") return predicate.items.flatMap(addresses);
  if (predicate.op === "not") return addresses(predicate.item);
  return "entityId" in predicate && "field" in predicate ? [predicate.entityId + "/" + predicate.field] : [];
}

/** Host audit only. Traces recorded dependencies, without giving actors access to the underlying explanation. */
export function historicalImpact(context: WorldModelContext, projection: Pick<WorldProjectionBundle, "history">): HistoricalImpact[] {
  const results = new Map<string, HistoricalImpact>();
  for (const premise of context.initialWorld?.sharedPast ?? []) {
    results.set(premise.id, { originId: premise.id, resolution: premise.resolution,
      reviewWhen: premise.reviewWhen, affectedEvents: 0, lastEventByPerson: {} });
  }
  if (!results.size) return [];
  const templates = new Map(context.possibilityTemplates?.map(item => [item.id, item]));
  const events = new Map<string, Set<string>>(), state = new Map<string, Set<string>>();
  const knowledge = new Map<string, Set<string>>();
  const completed = new Map<string, string[]>();
  for (const { event, delta, knowledgeDelta } of projection.history) {
    const receipt = event.activityReceipt;
    const inherited = new Set(receipt?.origins?.map(origin => origin.originId));
    const inherit = (from?: Set<string>) => from?.forEach(id => inherited.add(id));
    for (const edge of event.causalRelations) inherit(events.get(edge.fromEventId));
    if (receipt?.triggerEventId) inherit(events.get(receipt.triggerEventId));
    const template = receipt ? templates.get(receipt.templateId) : undefined;
    for (const predicate of [...(template?.preconditions ?? []), ...(template?.blockers ?? []), ...(template?.expiry ?? [])]) {
      for (const address of addresses(predicate)) inherit(state.get(address));
    }
    for (const instrument of template?.activity?.instruments ?? []) {
      for (const field of ["artifact.owner", "artifact.custodian", "artifact.location"]) inherit(state.get(instrument + "/" + field));
    }
    const practice = template?.activity?.requiresPractice;
    if (practice) for (const eventId of completed.get(practice.templateId)?.slice(-practice.count) ?? []) inherit(events.get(eventId));
    if (receipt) {
      const recorded = completed.get(receipt.templateId) ?? [];
      recorded.push(event.eventId);
      completed.set(receipt.templateId, recorded);
    }
    for (const claim of template?.activity?.requiresKnowledge ?? []) inherit(knowledge.get(event.actorId + "/" + claim));
    if (event.action?.lane === "ad-hoc") for (const read of event.action.footprint.reads) inherit(state.get(read.entityId + "/" + read.field));
    const people = new Set(event.participants);
    if (event.actorId) people.add(event.actorId);
    if (receipt?.responsibleId) people.add(receipt.responsibleId);
    for (const operation of delta.operations) {
      if (!("entityId" in operation)) continue;
      people.add(operation.entityId);
      if (operation.op !== "set" && operation.op !== "unset") inherit(state.get(operation.entityId + "/" + operation.field));
      if (operation.op === "set" && typeof operation.value === "string" && operation.field === "artifact.owner") people.add(operation.value);
    }
    for (const op of knowledgeDelta?.operations ?? []) {
      people.add(op.actorId);
      if (op.op === "learn" && op.sourceActorId) inherit(knowledge.get(op.sourceActorId + "/" + op.claimId));
    }
    for (const op of delta.operations) if ("entityId" in op) state.set(op.entityId + "/" + op.field, inherited);
    for (const op of knowledgeDelta?.operations ?? []) {
      const key = op.actorId + "/" + op.claimId;
      if (op.op === "learn") knowledge.set(key, inherited);
      else knowledge.delete(key);
    }
    if (!inherited.size) continue;
    events.set(event.eventId, inherited);
    for (const id of inherited) {
      const result = results.get(id);
      if (!result) continue;
      result.firstEventId ??= event.eventId;
      result.lastEventId = event.eventId;
      result.affectedEvents++;
      for (const person of people) if (context.entities.get(person)?.kind === "character") {
        result.lastEventByPerson[person] = event.eventId;
      }
    }
  }
  return [...results.values()].sort((a, b) => a.originId.localeCompare(b.originId));
}

/** A later edition proposes a comparison, never a retroactive write or automatic correction of witnesses. */
export function compareHistoricalOrigins(prior: HistoricalImpact[], next: readonly HistoryPremise[]) {
  const incoming = new Map(next.map(item => [item.id, item.resolution]));
  return prior.map(history => {
    const before = history.resolution, after = incoming.get(history.originId);
    const status = !after ? "not-addressed" : after.basis === "unresolved" ? "open"
      : before.basis === "unresolved" ? "new-evidence"
      : before.alternativeId !== after.alternativeId ? "different-past"
      : after.basis === "text" && before.basis === "assumption" ? "confirmed-by-text"
      : after.basis === "assumption" && before.basis === "text" ? "support-withdrawn" : "unchanged";
    return { ...history, status, ...(after ? { proposed: after } : {}) };
  });
}

export function compareOrigins(left: WorldModelContext, right: WorldModelContext, commonAncestor?: string) {
  const origins = (context: WorldModelContext) => (context.initialWorld?.sharedPast ?? []).map(p => [p.id, p.resolution])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const samePast = contentHash(origins(left)) === contentHash(origins(right));
  if (commonAncestor && samePast) return "shared-history";
  if (!samePast) return "different-interpretations";
  if (left.sourceId !== right.sourceId || left.preparedRevisionHash !== right.preparedRevisionHash) return "different-editions";
  return "independent-starts";
}
