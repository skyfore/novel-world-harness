import type { ProcessTemplate } from "./process-ontology.js";
import { z } from "zod";
import { contentHash } from "./canonical.js";
import { evidenceRefSchema, idSchema, stateValueSchema, storyTimeSchema, type CanonicalEvent, type EventParticipation, type EvidenceAssertion, type ValidationIssue } from "./model.js";
import { validateEventExecutions, type EventExecution } from "./event-execution.js";
import type { ActionSchema } from "./action-ontology.js";
import { directedStateChange, type StateMeaningCatalog } from "./semantic-state.js";

export const SEMANTIC_EFFECT_VERSION = "semantic-effect-v1" as const;
const common = {
  ontologyVersion: z.literal(SEMANTIC_EFFECT_VERSION), id: idSchema,
  canonicalEventId: idSchema, subjectEntityId: idSchema, validTime: storyTimeSchema,
  evidence: z.array(evidenceRefSchema).min(1),
};
const unmapped = z.object({ status: z.literal("unmapped"), reason: z.enum(["unsupported-mechanism", "unknown-duration", "missing-execution"]) }).strict();
export const semanticEffectSchema = z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("state-change"), args: z.object({ field: z.string().trim().min(1), value: stateValueSchema }).strict(),
    lowering: z.discriminatedUnion("status", [unmapped, z.object({ status: z.literal("observed-stock") }).strict(),
      z.object({ status: z.literal("mapped"), executionId: idSchema, projection: z.literal("directed-member").optional() }).strict()]) }).strict(),
  z.object({ ...common, kind: z.literal("temporary-incapacity"), args: z.object({ capacity: z.enum(["action", "speech", "perception"]),
    duration: z.discriminatedUnion("kind", [z.object({ kind: z.literal("unknown") }).strict(), z.object({ kind: z.literal("days"), days: z.number().finite().positive() }).strict()]) }).strict(), lowering: z.discriminatedUnion("status", [unmapped, z.object({ status: z.literal("mapped"), processTemplateId: idSchema }).strict()]) }).strict(),
]);
export type SemanticEffect = z.infer<typeof semanticEffectSchema>;

/** A stock count can be an observed fact with no initiator. It grants no action. */
export function observedStock(effect: SemanticEffect, event: CanonicalEvent, catalog: StateMeaningCatalog, roles: readonly EventParticipation[]): boolean {
  const [op] = event.observedOutcome.operations;
  return effect.kind === "state-change" && event.id === effect.canonicalEventId && !event.action && !event.observedKnowledge && !event.timeAdvance
    && event.observedOutcome.operations.length === 1 && op?.op === "set" && op.field === "artifact.quantity"
    && typeof op.value === "number" && Number.isSafeInteger(op.value) && op.value >= 0
    && op.entityId === effect.subjectEntityId && op.field === effect.args.field && op.value === effect.args.value
    && catalog.entities.get(op.entityId)?.kind === "artifact" && event.participants.includes(op.entityId)
    && !roles.some(p => p.eventId === event.id && p.role === "agent")
    && roles.some(p => p.eventId === event.id && p.role === "theme" && p.entityId === op.entityId)
    && contentHash(event.storyTime) === contentHash(effect.validTime)
    && event.evidence.length > 0 && effect.evidence.length > 0 && event.evidence.every(r => r.strength === "explicit")
    && effect.evidence.every(r => r.strength === "explicit" && r.span.startByte! < r.span.endByte!
      && event.evidence.some(other => other.span.sourceId === r.span.sourceId
        && other.span.startByte! <= r.span.startByte! && other.span.endByte! >= r.span.endByte!));
}

export function effectsByEvent(effects: Iterable<SemanticEffect>): Map<string, SemanticEffect[]> {
  const index = new Map<string, SemanticEffect[]>();
  for (const effect of effects) {
    const group = index.get(effect.canonicalEventId);
    if (group) group.push(effect);
    else index.set(effect.canonicalEventId, [effect]);
  }
  return index;
}

/** Check both directions. An event may be edited after its effects were accepted. */
export function effectOccurrenceIssues(event: CanonicalEvent, effects: Iterable<SemanticEffect>, editing: "event" | "effect"): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const effect of effects) {
    if (effect.canonicalEventId !== event.id) continue;
    if (!event.participants.includes(effect.subjectEntityId)) issues.push({
      code: "SEMANTIC_EFFECT_SUBJECT_OUTSIDE_EVENT", path: editing === "event" ? "participants" : "subjectEntityId",
      message: `Effect ${effect.id} requires participant ${effect.subjectEntityId} in ${event.id}`,
    });
    if (contentHash(event.storyTime) !== contentHash(effect.validTime)) issues.push({
      code: "SEMANTIC_EFFECT_TIME_MISMATCH", path: editing === "event" ? "storyTime" : "validTime",
      message: `Event ${event.id} and effect ${effect.id} must share the same time. Retain ${JSON.stringify(editing === "event" ? effect.validTime : event.storyTime)}`,
    });
  }
  return issues;
}

/** Meaning is source data. Only an independently validated execution can lower it. */
export function validateSemanticEffect(effect: SemanticEffect, catalog: StateMeaningCatalog & {
  processTemplates?: ReadonlyMap<string, ProcessTemplate>;
  events: ReadonlyMap<string, CanonicalEvent>; eventExecutions?: ReadonlyMap<string, EventExecution>; actionSchemas?: ReadonlyMap<string, ActionSchema>; eventParticipations?: ReadonlyMap<string, EventParticipation>;
}): ValidationIssue[] {
  const issues: ValidationIssue[] = [], event = catalog.events.get(effect.canonicalEventId);
  const fail = (code: string, message: string, path: string) => issues.push({ code, message, path });
  if (!event) fail("SEMANTIC_EFFECT_EVENT_MISSING", `Semantic effect ${effect.id} requires occurrence ${effect.canonicalEventId}`, "canonicalEventId");
  if (!catalog.entities.has(effect.subjectEntityId)) fail("SEMANTIC_EFFECT_SUBJECT_MISSING", `Unknown effect subject ${effect.subjectEntityId}`, "subjectEntityId");
  if (event) issues.push(...effectOccurrenceIssues(event, [effect], "effect"));
  if (effect.kind === "temporary-incapacity" && catalog.entities.get(effect.subjectEntityId)?.kind !== "character") fail("SEMANTIC_EFFECT_SUBJECT_KIND", "Incapacity requires a character subject", "subjectEntityId");
  if (effect.kind === "temporary-incapacity" && effect.lowering.status === "mapped") {
    const template = catalog.processTemplates?.get(effect.lowering.processTemplateId);
    if (!event?.participantPresence?.some(item => item.entityId === effect.subjectEntityId && item.mode === "physical")) fail("SEMANTIC_EFFECT_PRESENCE_UNPROVEN", "Executable bodily incapacity requires the actual physical subject, not a picture or represented identity", "subjectEntityId");
    if (!template?.incapacity || template.incapacity.capacity !== effect.args.capacity || contentHash(template.incapacity.duration) !== contentHash(effect.args.duration)
      || template.induction.kind !== "source-pattern" || !template.induction.supportingEventIds.includes(effect.canonicalEventId)) fail("SEMANTIC_EFFECT_PROCESS_MISMATCH", "Mapped incapacity requires its source-backed capacity and exact known/unknown duration in an onset-supported process template", "lowering.processTemplateId");
  }
  if (effect.lowering.status === "observed-stock" && (!event || !observedStock(effect, event, catalog, [...(catalog.eventParticipations?.values() ?? [])])
    || [...(catalog.eventExecutions?.values() ?? [])].some(x => x.canonicalEventId === event.id && x.action))) {
    fail("SEMANTIC_EFFECT_LOWERING_MISMATCH", "A stock observation requires the same explicit quantity, item, time and agentless occurrence", "lowering");
  }
  if (effect.kind === "state-change" && effect.lowering.status === "mapped") {
    const execution = catalog.eventExecutions?.get(effect.lowering.executionId);
    if (!execution?.action || execution.canonicalEventId !== effect.canonicalEventId) fail("SEMANTIC_EFFECT_EXECUTION_MISSING", "Mapped effect requires an action execution of the same occurrence", "lowering.executionId");
    if (execution) issues.push(...validateEventExecutions([execution], { entities: catalog.entities, events: catalog.events, actionSchemas: catalog.actionSchemas ?? new Map(), processTemplates: catalog.processTemplates, participations: [...(catalog.eventParticipations?.values() ?? [])] }));
    const expected = effect.lowering.projection === "directed-member"
      ? event && directedStateChange(effect, event, catalog)
      : { op: "set", entityId: effect.subjectEntityId, field: effect.args.field, value: effect.args.value };
    if (!expected || !event?.observedOutcome.operations.some(op => contentHash(op) === contentHash(expected))) {
      fail("SEMANTIC_EFFECT_LOWERING_MISMATCH", "Mapped effect must match the exact supported operation in the validated occurrence", "args");
    }
  }
  return issues;
}

export function semanticSupportPaths(kind: SemanticEffect["kind"]): string[] {
  return ["/canonicalEventId", "/subjectEntityId", "/kind", "/validTime",
    ...(kind === "state-change" ? ["/args/field", "/args/value"] : ["/args/capacity", "/args/duration"])];
}

/** Every semantic field needs this artifact's own exact source support. */
export function validateSemanticEffectEvidence(effect: SemanticEffect, assertions: readonly EvidenceAssertion[]): ValidationIssue[] {
  const paths = semanticSupportPaths(effect.kind);
  return paths.filter(pointer => !assertions.some(a => a.target.artifactKind === "semantic-effect" && a.target.artifactId === effect.id && a.target.jsonPointer === pointer && a.relation === "supports" && a.strength !== "weak-inference" && a.anchors.length > 0))
    .map(pointer => ({ code: "SEMANTIC_EFFECT_EVIDENCE_MISSING", message: `Semantic effect ${effect.id} requires exact support at ${pointer}`, path: pointer }));
}

/** Called only for attempted canonical realization, never to activate future canon. */
export function semanticEffectRealizationIssues(effects: Iterable<SemanticEffect>, eventIds: ReadonlySet<string>): ValidationIssue[] {
  return [...effects].filter(effect => eventIds.has(effect.canonicalEventId) && effect.lowering.status === "unmapped")
    .map(effect => ({ code: "SEMANTIC_EFFECT_UNMAPPED", message: `Occurrence ${effect.canonicalEventId} has unmapped semantic effect ${effect.id}; stop realization until its original mechanism is supported`, path: "semanticEffects" }));
}
