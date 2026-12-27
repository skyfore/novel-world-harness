import type { CharacterGoal } from "./actors.js";
import type { CanonicalEvent, Entity, EvidenceRef, StateOperation } from "./model.js";
import type { NormTemplate } from "./norm-ontology.js";
import type { SemanticEffect } from "./semantic-effect.js";

export type StateMeaningCatalog = {
  entities: ReadonlyMap<string, Entity>;
  goals?: ReadonlyMap<string, CharacterGoal>;
  normTemplates?: ReadonlyMap<string, NormTemplate>;
};

export function sharedPassage(left: readonly EvidenceRef[], right: readonly EvidenceRef[]): boolean {
  return left.some(({ span: a }) => right.some(({ span: b }) => a.sourceId === b.sourceId
    && a.startByte !== undefined && a.endByte !== undefined && b.startByte !== undefined && b.endByte !== undefined
    && a.startByte < b.endByte && b.startByte < a.endByte));
}

/**
 * Convert only recognised, grounded directed changes. The original field and
 * value stay in the semantic record. A goal or norm ID is never an entity ID.
 * Both the compiler and the frozen-world validator resolve the same operation.
 */
export function directedStateChange(
  effect: SemanticEffect, event: CanonicalEvent, catalog: StateMeaningCatalog,
): StateOperation | undefined {
  if (effect.kind !== "state-change" || effect.canonicalEventId !== event.id || !sharedPassage(event.evidence, effect.evidence)) return;
  const { field, value } = effect.args, entityId = effect.subjectEntityId;
  if (catalog.entities.get(entityId)?.kind !== "character" || !event.participants.includes(entityId)) return;
  const memberChange = (key: string, member: string, kind: "character" | "artifact"): StateOperation | undefined =>
    member !== entityId && event.participants.includes(member) && catalog.entities.get(member)?.kind === kind
      ? { op: "add-member", entityId, field: key, member } : undefined;

  if (field.startsWith("character.trust.") && value === false) {
    return memberChange("character.trustLostIn", field.slice("character.trust.".length), "character");
  }
  const goalField = /^character\.goal\.(.+)\.(status|active)$/u.exec(field);
  if (goalField && ((goalField[2] === "status" && value === "abandoned") || (goalField[2] === "active" && value === false))) {
    const matches = [...(catalog.goals?.values() ?? [])].filter(goal => goal.actorId === entityId
      && (goal.id === goalField[1] || goal.id.endsWith("-" + goalField[1]))
      && goal.expiry?.some(p => p.op === "story-time-at-or-after" && p.time.kind === "relative"
        && p.time.anchorEventId === event.id && !p.time.offset && p.time.relation === "during")
      && sharedPassage(goal.evidence, effect.evidence));
    const goal = matches[0];
    if (matches.length !== 1 || !goal || !/(?:^|-)(?:help|assist|support)-/u.test(goal.id) || goal.targetIds?.length !== 1) return;
    return memberChange("character.withdrawnSupport", goal.targetIds[0]!, "character");
  }
  const obligation = field.startsWith("character.obligation.") && value === true ? field.slice("character.obligation.".length) : undefined;
  const normId = field === "character.obligations" && Array.isArray(value) && value.length === 1 ? value[0] : undefined;
  if (!obligation && !normId) return;
  const matches = [...(catalog.normTemplates?.values() ?? [])].filter(norm => norm.status === "supported" && norm.modality === "obligation"
    && !norm.appliesWhen.length && !norm.exceptions.length && norm.induction.kind === "source-statement"
    && norm.actionPattern.kind === "ad-hoc" && /^return(?:-|$)/u.test(norm.actionPattern.actionKindId)
    && (normId ? norm.id === normId : norm.actionPattern.actionKindId === obligation)
    && sharedPassage(norm.evidence, effect.evidence));
  const objects = event.participants.filter(id => catalog.entities.get(id)?.kind === "artifact");
  if (matches.length !== 1 || objects.length !== 1) return;
  return memberChange("character.returnsDue", objects[0]!, "artifact");
}
