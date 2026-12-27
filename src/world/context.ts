import { InitialWorldStore, initialWorldSchema, type InitialWorld } from "./initial.js";
import { validateAcquisition, type Acquisition } from "./acquisition.js";
import { validatePerceptionObservation, type PerceptionObservation } from "./perception-observation.js";
import { validateAttributionExpressions, validateUtteranceExpression, type UtteranceExpression } from "./utterance-expression.js";
import { SCHEDULING_POLICY_VERSION } from "./scheduling-policy.js";
import { type SemanticEffect, validateSemanticEffect } from "./semantic-effect.js";
import { applyEventExecutions, validateEventExecutions, type EventExecution } from "./event-execution.js";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ActorModelStore, type ActorArtifactKind } from "./actors.js";
import { canonicalJson, contentHash } from "./canonical.js";
import { CanonicalModelStore, type CanonicalKind, type CanonicalRevisionRef } from "./canonical-model.js";
import type { WorldModelContext } from "./engine.js";
import { idSchema, stateFieldSpecSchema, type Attribution, type CanonicalEvent, type Claim, type Entity, type EventParticipation, type EventRelation, type EvidenceRef, type Proposition, type WorldRule } from "./model.js";
import { eventParticipationsByEvent, projectEventParticipations, validateEventParticipationCatalog } from "./event-semantics.js";
import { validateEventRelationCatalog } from "./event-relations.js";
import { characterOntologyEvidence } from "./character-ontology.js";
import { validateSpatialRelationCatalog, type SpatialRelation } from "./spatial-ontology.js";
import { PossibilityTemplateStore, type PossibilityTemplate } from "./possibility-model.js";
import type { CharacterGoal, CharacterModel } from "./actors.js";
import { DEFAULT_STATE_FIELDS, StateSchemaRegistry } from "./state.js";
import { worldStorageRoot } from "./paths.js";
import { assertEvidenceExclusiveToSource } from "./source-scope.js";
import { validateSceneOccurrenceCatalog, type SceneOccurrence } from "./scene-occurrence.js";
import { validateEventFrameInstance, type EventFrame } from "./event-frame.js";
import { resolveActionInvocation, validateActionSchemaCatalog, type ActionSchema } from "./action-ontology.js";
import { validateActionConstraintCatalog, type ActionConstraint } from "./action-constraint.js";
import { validateNormTemplateCatalog, type NormTemplate } from "./norm-ontology.js";
import { validateProcessTemplateCatalog, type ProcessTemplate } from "./process-ontology.js";
import { buildCanonTimeline, canonTimelineProjectionIssues, canonTimelineSchema, type CanonTimeline } from "./canon-timeline.js";
import { buildVoiceIndex, voiceIndexSchema, type VoiceIndex } from "./voice-references.js";

const revisionRefSchema = z.object({ id: z.string().min(1), hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const validatePreparedSnapshotScope = (
  value: { sourceId?: string; preparedRevisionHash?: string },
  ctx: z.RefinementCtx,
) => {
  if (value.preparedRevisionHash && !value.sourceId) {
    ctx.addIssue({ code: "custom", path: ["preparedRevisionHash"], message: "A prepared revision hash requires sourceId" });
  }
};
export const canonicalSnapshotSchema = z.object({
  version: z.literal(9),
  schedulingPolicyVersion: z.enum(["world-pressure-v2", "legality-first-v3", "legal-alternatives-v4", "active-goal-pressure-v5", "host-world-pressure-v6", "effective-norm-scope-v7", "unknown-world-rule-v8", "bounded-rule-time-v9", SCHEDULING_POLICY_VERSION]).optional(),
  sourceId: idSchema.optional(),
  preparedRevisionHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  initialWorld: initialWorldSchema.optional(),
  entities: z.array(revisionRefSchema),
  propositions: z.array(revisionRefSchema),
  attributions: z.array(revisionRefSchema),
  claims: z.array(revisionRefSchema),
  events: z.array(revisionRefSchema),
  eventParticipations: z.array(revisionRefSchema),
  eventRelations: z.array(revisionRefSchema),
  spatialRelations: z.array(revisionRefSchema),
  sceneOccurrences: z.array(revisionRefSchema),
  eventFrames: z.array(revisionRefSchema),
  semanticEffects: z.array(revisionRefSchema).optional(),
  perceptionObservations: z.array(revisionRefSchema).optional(),
  acquisitions: z.array(revisionRefSchema).optional(),
  utteranceExpressions: z.array(revisionRefSchema).optional(),
  actionSchemas: z.array(revisionRefSchema),
  eventExecutions: z.array(revisionRefSchema),
  actionConstraints: z.array(revisionRefSchema),
  normTemplates: z.array(revisionRefSchema),
  processTemplates: z.array(revisionRefSchema),
  rules: z.array(revisionRefSchema),
  actorGoals: z.array(revisionRefSchema),
  actorModels: z.array(revisionRefSchema),
  possibilities: z.array(revisionRefSchema),
  stateFields: z.array(stateFieldSpecSchema),
  /** Frozen host chronology; snapshots captured before timelines keep legacy story-time cuts. */
  timeline: canonTimelineSchema.optional(),
  /** Admission horizon: canonical events at or beyond this timeline index are not playable yet. */
  canonHorizonIndex: z.number().int().min(-1).optional(),
  /** Character-attributed quotation pointers for voice references. */
  voiceIndex: voiceIndexSchema.optional(),
}).strict().superRefine(validatePreparedSnapshotScope);
export type CanonicalSnapshot = z.infer<typeof canonicalSnapshotSchema>;

export type ScopedWorldArtifacts = {
  initialWorld?: InitialWorld;
  entities: readonly Entity[];
  propositions: readonly Proposition[];
  attributions: readonly Attribution[];
  claims: readonly Claim[];
  events: readonly CanonicalEvent[];
  eventParticipations: readonly EventParticipation[];
  eventRelations: readonly EventRelation[];
  spatialRelations: readonly SpatialRelation[];
  sceneOccurrences: readonly SceneOccurrence[];
  eventFrames: readonly EventFrame[];
  semanticEffects?: readonly SemanticEffect[];
  perceptionObservations?: readonly PerceptionObservation[];
  acquisitions?: readonly Acquisition[];
  utteranceExpressions?: readonly UtteranceExpression[];
  actionSchemas: readonly ActionSchema[];
  eventExecutions?: readonly EventExecution[];
  actionConstraints?: readonly ActionConstraint[];
  normTemplates?: readonly NormTemplate[];
  processTemplates?: readonly ProcessTemplate[];
  rules: readonly WorldRule[];
  goals: readonly CharacterGoal[];
  models: readonly CharacterModel[];
  possibilities: readonly PossibilityTemplate[];
  timeline?: CanonTimeline;
  canonHorizonIndex?: number;
  voiceIndex?: VoiceIndex;
};

export class WorldContextStore {
  readonly root: string;
  private readonly actors: ActorModelStore;
  private readonly possibilities: PossibilityTemplateStore;
  constructor(private readonly workspaceRoot: string, private readonly canon = new CanonicalModelStore(workspaceRoot)) {
    this.root = path.join(worldStorageRoot(workspaceRoot), "canon", "snapshots");
    this.actors = new ActorModelStore(workspaceRoot);
    this.possibilities = new PossibilityTemplateStore(workspaceRoot);
  }

  async captureCurrent(sourceId?: string): Promise<WorldModelContext> {
    const [entities, propositions, attributions, claims, events, eventParticipations, eventRelations, spatialRelations, sceneOccurrences, eventFrames, actionSchemas, eventExecutions, actionConstraints, normTemplates, processTemplates, rules, goals, models, possibilities] = await Promise.all([
      this.canon.listEntities(),
      this.canon.listPropositions(),
      this.canon.listAttributions(),
      this.canon.listClaims(),
      this.canon.listEvents(),
      this.canon.listEventParticipations(),
      this.canon.listEventRelations(),
      this.canon.listSpatialRelations(),
      this.canon.listSceneOccurrences(),
      this.canon.listEventFrames(),
      this.canon.listActionSchemas(),
      this.canon.listEventExecutions(),
      this.canon.listActionConstraints(),
      this.canon.listNormTemplates(),
      this.canon.listProcessTemplates(),
      this.canon.listRules(),
      this.actors.listGoals(),
      this.actors.listModels(),
      this.possibilities.list(),
    ]);
    const belongsToSource = (item: { evidence: readonly { span: { sourceId: string } }[] }) =>
      !sourceId || item.evidence.some((reference) => reference.span.sourceId === sourceId);
    const initialWorld = await new InitialWorldStore(this.workspaceRoot).get(sourceId);
    const artifacts: ScopedWorldArtifacts = {
      ...(initialWorld && belongsToSource(initialWorld) ? { initialWorld } : {}),
      entities: entities.filter(belongsToSource),
      propositions: propositions.filter(belongsToSource),
      attributions: attributions.filter(belongsToSource),
      claims: claims.filter(belongsToSource),
      events: events.filter(belongsToSource),
      eventParticipations: eventParticipations.filter(belongsToSource),
      eventRelations: eventRelations.filter(belongsToSource),
      spatialRelations: spatialRelations.filter(belongsToSource),
      sceneOccurrences: sceneOccurrences.filter(belongsToSource),
      eventFrames: eventFrames.filter(belongsToSource),
      semanticEffects: (await this.canon.listSemanticEffects()).filter(belongsToSource),
      perceptionObservations: (await this.canon.listPerceptionObservations()).filter(belongsToSource),
      acquisitions: (await this.canon.listAcquisitions()).filter(belongsToSource),
      utteranceExpressions: (await this.canon.listUtteranceExpressions()).filter(belongsToSource),
      eventExecutions: eventExecutions.filter(belongsToSource),
      actionSchemas: actionSchemas.filter((schema) => schema.induction.kind === "domain-module" || belongsToSource(schema)),
      actionConstraints: actionConstraints.filter((constraint) => constraint.induction.kind === "domain-module" || belongsToSource(constraint)),
      normTemplates: normTemplates.filter((template) => template.induction.kind === "domain-module" || belongsToSource(template)),
      processTemplates: processTemplates.filter((template) => template.induction.kind === "domain-module" || belongsToSource(template)),
      rules: rules.filter(belongsToSource),
      goals: goals.filter(belongsToSource),
      models: models.filter(belongsToSource),
      possibilities: possibilities.filter(belongsToSource),
    };
    if (sourceId) {
      const timeline = await this.currentTimeline(sourceId, artifacts.events, artifacts.eventRelations);
      if (timeline) artifacts.timeline = timeline;
      const voiceIndex = timeline ? await this.currentVoiceIndex(sourceId, artifacts.entities, timeline.compiledThroughByte) : undefined;
      if (voiceIndex?.entries.length) artifacts.voiceIndex = voiceIndex;
    }
    return this.captureArtifacts(artifacts, sourceId);
  }

  /**
   * The chronology a candidate bundle would freeze from the same workspace
   * inputs. Compiler stores load lazily so the world layer keeps no static
   * dependency on them.
   */
  private async currentVoiceIndex(sourceId: string, entities: ScopedWorldArtifacts["entities"], ceiling?: number): Promise<VoiceIndex> {
    const [{ SourceAnnotationStore }, { EntityResolutionStore }, { buildLexicalInventory }, { WorkspaceStore }, { readSourceMaterial }] = await Promise.all([
      import("../compiler/annotations.js"), import("../compiler/entity-resolution.js"), import("../compiler/lexical-inventory.js"),
      import("../storage/workspace-store.js"), import("../storage/source-material-store.js"),
    ]);
    const [annotations, entityResolutions, source] = await Promise.all([
      new SourceAnnotationStore(this.workspaceRoot).list(sourceId), new EntityResolutionStore(this.workspaceRoot).list(sourceId),
      WorkspaceStore.create(this.workspaceRoot).then((store) => store.getSource(sourceId)),
    ]);
    const raw = source ? (await readSourceMaterial(this.workspaceRoot, source)).subarray(0, ceiling) : undefined;
    const { inspectPublication, readingBytes } = await import("../compiler/publication.js");
    const bytes = raw ? readingBytes(raw, inspectPublication(raw)) : undefined;
    const lexical = bytes ? { cues: buildLexicalInventory({ source: bytes, entities, annotations, entityResolutions }).cues, source: bytes } : undefined;
    return buildVoiceIndex({ sourceId, annotations, entityResolutions, entities, ...(lexical ? { lexical } : {}) });
  }

  private async currentTimeline(sourceId: string, events: readonly CanonicalEvent[], relations: readonly EventRelation[]): Promise<CanonTimeline | undefined> {
    if (!events.length) return undefined;
    const [{ SourceAnnotationStore }, { EventResolutionStore }, { SourceStructureStore }] = await Promise.all([
      import("../compiler/annotations.js"), import("../compiler/event-resolution.js"), import("../compiler/structure.js"),
    ]);
    const [annotations, eventResolutions, structure] = await Promise.all([
      new SourceAnnotationStore(this.workspaceRoot).list(sourceId),
      new EventResolutionStore(this.workspaceRoot).list(sourceId),
      new SourceStructureStore(this.workspaceRoot).read(sourceId),
    ]);
    const { PipelineStore } = await import("../compiler/pipeline/store.js");
    const limit = (await new PipelineStore(this.workspaceRoot, sourceId).run())?.limit;
    const compiledThroughByte = limit && structure && limit < structure.sourceBytes ? limit : undefined;
    return buildCanonTimeline({ sourceId, compiledThroughByte, events, relations, annotations, eventResolutions, ...(structure ? { structure } : {}) });
  }

  async capturePrepared(
    sourceId: string,
    preparedRevisionHash: string,
    artifacts: ScopedWorldArtifacts,
  ): Promise<WorldModelContext> {
    if (!/^[a-f0-9]{64}$/.test(preparedRevisionHash)) throw new Error(`Invalid prepared revision hash: ${preparedRevisionHash}`);
    if (sourceId && artifacts.initialWorld) assertEvidenceExclusiveToSource(artifacts.initialWorld.evidence, sourceId, "Frozen opening baseline");
    assertSemanticEffectProjection(artifacts);
    assertPerceptionObservationProjection(artifacts);
    assertAcquisitionProjection(artifacts);
    assertUtteranceExpressionProjection(artifacts);
    assertEventParticipationProjection(artifacts);
    assertEventRelationProjection(artifacts);
    assertSpatialProjection(artifacts);
    assertSceneFrameActionProjection(artifacts);
    assertExecutablePolicyProjection(artifacts);
    await Promise.all([
      ...artifacts.entities.map((item) => this.canon.ensureEntityRevision(item)),
      ...artifacts.propositions.map((item) => this.canon.ensurePropositionRevision(item)),
      ...artifacts.attributions.map((item) => this.canon.ensureAttributionRevision(item)),
      ...artifacts.claims.map((item) => this.canon.ensureClaimRevision(item)),
      ...artifacts.events.map((item) => this.canon.ensureEventRevision(item)),
      ...artifacts.eventParticipations.map((item) => this.canon.ensureEventParticipationRevision(item)),
      ...artifacts.eventRelations.map((item) => this.canon.ensureEventRelationRevision(item)),
      ...artifacts.spatialRelations.map((item) => this.canon.ensureSpatialRelationRevision(item)),
      ...artifacts.sceneOccurrences.map((item) => this.canon.ensureSceneOccurrenceRevision(item)),
      ...artifacts.eventFrames.map((item) => this.canon.ensureEventFrameRevision(item)),
      ...(artifacts.semanticEffects ?? []).map(item => this.canon.ensureSemanticEffectRevision(item)),
      ...(artifacts.perceptionObservations ?? []).map(item => this.canon.ensurePerceptionObservationRevision(item)),
      ...(artifacts.acquisitions ?? []).map(item => this.canon.ensureAcquisitionRevision(item)),
      ...(artifacts.utteranceExpressions ?? []).map(item => this.canon.ensureUtteranceExpressionRevision(item)),
      ...artifacts.actionSchemas.map((item) => this.canon.ensureActionSchemaRevision(item)),
      ...(artifacts.eventExecutions ?? []).map((item) => this.canon.ensureEventExecutionRevision(item)),
      ...(artifacts.actionConstraints ?? []).map((item) => this.canon.ensureActionConstraintRevision(item)),
      ...(artifacts.normTemplates ?? []).map((item) => this.canon.ensureNormTemplateRevision(item)),
      ...(artifacts.processTemplates ?? []).map((item) => this.canon.ensureProcessTemplateRevision(item)),
      ...artifacts.rules.map((item) => this.canon.ensureRuleRevision(item)),
      ...artifacts.goals.map((item) => this.actors.ensureGoalRevision(item)),
      ...artifacts.models.map((item) => this.actors.ensureModelRevision(item)),
      ...artifacts.possibilities.map((item) => this.possibilities.ensureRevision(item)),
    ]);
    return this.captureArtifacts(artifacts, sourceId, preparedRevisionHash, true);
  }

  private async captureArtifacts(
    artifacts: ScopedWorldArtifacts,
    sourceId?: string,
    preparedRevisionHash?: string,
    refsFromContent = false,
  ): Promise<WorldModelContext> {
    if (sourceId && artifacts.initialWorld) assertEvidenceExclusiveToSource(artifacts.initialWorld.evidence, sourceId, "Frozen opening baseline");
    assertSemanticEffectProjection(artifacts);
    assertPerceptionObservationProjection(artifacts);
    assertAcquisitionProjection(artifacts);
    assertUtteranceExpressionProjection(artifacts);
    assertEventParticipationProjection(artifacts);
    assertEventRelationProjection(artifacts);
    assertSpatialProjection(artifacts);
    assertSceneFrameActionProjection(artifacts);
    assertExecutablePolicyProjection(artifacts);
    assertTimelineProjection(artifacts, sourceId);
    const actionConstraints = artifacts.actionConstraints ?? [];
    const normTemplates = artifacts.normTemplates ?? [];
    const processTemplates = artifacts.processTemplates ?? [];
    if (sourceId) {
      assertArtifactCollectionsExclusiveToSource(sourceId, [
        artifacts.entities,
        artifacts.propositions,
        artifacts.attributions,
        artifacts.claims,
        artifacts.events,
        artifacts.eventParticipations,
        artifacts.eventRelations,
        artifacts.spatialRelations,
        artifacts.sceneOccurrences,
        artifacts.eventFrames,
        artifacts.semanticEffects ?? [],
        artifacts.perceptionObservations ?? [],
        artifacts.acquisitions ?? [],
        artifacts.utteranceExpressions ?? [],
        artifacts.eventExecutions ?? [],
        artifacts.actionSchemas.filter((schema) => schema.induction.kind !== "domain-module"),
        actionConstraints.filter((constraint) => constraint.induction.kind !== "domain-module"),
        normTemplates.filter((template) => template.induction.kind !== "domain-module"),
        processTemplates.filter((template) => template.induction.kind !== "domain-module"),
        artifacts.rules,
        artifacts.goals,
        artifacts.models,
        artifacts.possibilities,
      ]);
    }
    const canonicalRefs = async <T extends { id: string }>(kind: CanonicalKind, items: readonly T[]) =>
      refsFromContent
        ? items.map((item) => ({ id: item.id, hash: contentHash(item) })).sort((left, right) => left.id.localeCompare(right.id))
        : this.refs(kind, items.map((item) => item.id));
    const actorRefs = async <T>(kind: ActorArtifactKind, items: readonly T[], idOf: (item: T) => string) =>
      refsFromContent
        ? items.map((item) => ({ id: idOf(item), hash: contentHash(item) })).sort((left, right) => left.id.localeCompare(right.id))
        : this.actorRefs(kind, items.map(idOf));
    const possibilityRefs = async (items: readonly PossibilityTemplate[]) =>
      refsFromContent
        ? items.map((item) => ({ id: item.id, hash: contentHash(item) })).sort((left, right) => left.id.localeCompare(right.id))
        : this.possibilityRefs(items.map((item) => item.id));
    const snapshot = canonicalSnapshotSchema.parse({
      version: 9,
      schedulingPolicyVersion: SCHEDULING_POLICY_VERSION,
      ...(sourceId ? { sourceId } : {}),
      ...(preparedRevisionHash ? { preparedRevisionHash } : {}),
      ...(artifacts.initialWorld ? { initialWorld: artifacts.initialWorld } : {}),
      entities: await canonicalRefs("entities", artifacts.entities),
      propositions: await canonicalRefs("propositions", artifacts.propositions),
      attributions: await canonicalRefs("attributions", artifacts.attributions),
      claims: await canonicalRefs("claims", artifacts.claims),
      events: await canonicalRefs("events", artifacts.events),
      eventParticipations: await canonicalRefs("event-participations", artifacts.eventParticipations),
      eventRelations: await canonicalRefs("event-relations", artifacts.eventRelations),
      spatialRelations: await canonicalRefs("spatial-relations", artifacts.spatialRelations),
      sceneOccurrences: await canonicalRefs("scene-occurrences", artifacts.sceneOccurrences),
      eventFrames: await canonicalRefs("event-frames", artifacts.eventFrames),
      semanticEffects: await canonicalRefs("semantic-effects", artifacts.semanticEffects ?? []),
      perceptionObservations: await canonicalRefs("perception-observations", artifacts.perceptionObservations ?? []),
      acquisitions: await canonicalRefs("acquisitions", artifacts.acquisitions ?? []),
      utteranceExpressions: await canonicalRefs("utterance-expressions", artifacts.utteranceExpressions ?? []),
      actionSchemas: await canonicalRefs("action-schemas", artifacts.actionSchemas),
      eventExecutions: await canonicalRefs("event-executions", artifacts.eventExecutions ?? []),
      actionConstraints: await canonicalRefs("action-constraints", actionConstraints),
      normTemplates: await canonicalRefs("norm-templates", normTemplates),
      processTemplates: await canonicalRefs("process-templates", processTemplates),
      rules: await canonicalRefs("rules", artifacts.rules),
      actorGoals: await actorRefs("goals", artifacts.goals, (item) => item.id),
      actorModels: await actorRefs("models", artifacts.models, (item) => item.actorId),
      possibilities: await possibilityRefs(artifacts.possibilities),
      stateFields: DEFAULT_STATE_FIELDS,
      ...(artifacts.timeline ? { timeline: artifacts.timeline } : {}),
      ...(artifacts.timeline && artifacts.canonHorizonIndex !== undefined ? { canonHorizonIndex: artifacts.canonHorizonIndex } : {}),
      ...(artifacts.voiceIndex ? { voiceIndex: assertVoiceIndexProjection(artifacts.voiceIndex, artifacts.entities, sourceId) } : {}),
    });
    const snapshotHash = contentHash(snapshot);
    await this.writeSnapshot(snapshotHash, snapshot);
    return this.hydrate(snapshotHash, snapshot);
  }

  async load(snapshotHash: string): Promise<WorldModelContext> {
    if (!/^[a-f0-9]{64}$/.test(snapshotHash)) throw new Error(`Invalid canonical snapshot hash: ${snapshotHash}`);
    const snapshot = canonicalSnapshotSchema.parse(JSON.parse(await fs.readFile(path.join(this.root, `${snapshotHash}.json`), "utf8")));
    if (contentHash(snapshot) !== snapshotHash) throw new Error(`Corrupt canonical snapshot ${snapshotHash}`);
    return this.hydrate(snapshotHash, snapshot);
  }

  private async refs(kind: CanonicalKind, ids: string[]): Promise<CanonicalRevisionRef[]> {
    const refs = await Promise.all(ids.map(async (id) => {
      const revision = await this.canon.currentRevision(kind, id);
      if (!revision) throw new Error(`Canonical ${kind} artifact disappeared while capturing snapshot: ${id}`);
      return revision;
    }));
    return refs.sort((left, right) => left.id.localeCompare(right.id));
  }

  private async actorRefs(kind: ActorArtifactKind, ids: string[]): Promise<CanonicalRevisionRef[]> {
    const refs = await Promise.all(ids.map(async (id) => {
      const revision = await this.actors.currentRevision(kind, id);
      if (!revision) throw new Error(`Actor ${kind} artifact disappeared while capturing snapshot: ${id}`);
      return revision;
    }));
    return refs.sort((left, right) => left.id.localeCompare(right.id));
  }

  private async possibilityRefs(ids: string[]): Promise<CanonicalRevisionRef[]> {
    const refs = await Promise.all(ids.map(async (id) => {
      const revision = await this.possibilities.currentRevision(id);
      if (!revision) throw new Error(`Possibility disappeared while capturing snapshot: ${id}`);
      return revision;
    }));
    return refs.sort((left, right) => left.id.localeCompare(right.id));
  }

  private async hydrate(snapshotHash: string, snapshot: CanonicalSnapshot): Promise<WorldModelContext> {
    const [entities, propositions, attributions, claims, events, eventParticipations, eventRelations, spatialRelations, sceneOccurrences, eventFrames, actionSchemas, eventExecutions, actionConstraints, normTemplates, processTemplates, rules, actorGoals, actorModels, possibilities] = await Promise.all([
      Promise.all(snapshot.entities.map((ref) => this.canon.getEntityRevision(ref.id, ref.hash))),
      Promise.all(snapshot.propositions.map((ref) => this.canon.getPropositionRevision(ref.id, ref.hash))),
      Promise.all(snapshot.attributions.map((ref) => this.canon.getAttributionRevision(ref.id, ref.hash))),
      Promise.all(snapshot.claims.map((ref) => this.canon.getClaimRevision(ref.id, ref.hash))),
      Promise.all(snapshot.events.map((ref) => this.canon.getEventRevision(ref.id, ref.hash))),
      Promise.all(snapshot.eventParticipations.map((ref) => this.canon.getEventParticipationRevision(ref.id, ref.hash))),
      Promise.all(snapshot.eventRelations.map((ref) => this.canon.getEventRelationRevision(ref.id, ref.hash))),
      Promise.all(snapshot.spatialRelations.map((ref) => this.canon.getSpatialRelationRevision(ref.id, ref.hash))),
      Promise.all(snapshot.sceneOccurrences.map((ref) => this.canon.getSceneOccurrenceRevision(ref.id, ref.hash))),
      Promise.all(snapshot.eventFrames.map((ref) => this.canon.getEventFrameRevision(ref.id, ref.hash))),
      Promise.all(snapshot.actionSchemas.map((ref) => this.canon.getActionSchemaRevision(ref.id, ref.hash))),
      Promise.all(snapshot.eventExecutions.map((ref) => this.canon.getEventExecutionRevision(ref.id, ref.hash))),
      Promise.all(snapshot.actionConstraints.map((ref) => this.canon.getActionConstraintRevision(ref.id, ref.hash))),
      Promise.all(snapshot.normTemplates.map((ref) => this.canon.getNormTemplateRevision(ref.id, ref.hash))),
      Promise.all(snapshot.processTemplates.map((ref) => this.canon.getProcessTemplateRevision(ref.id, ref.hash))),
      Promise.all(snapshot.rules.map((ref) => this.canon.getRuleRevision(ref.id, ref.hash))),
      Promise.all(snapshot.actorGoals.map((ref) => this.actors.getGoalRevision(ref.id, ref.hash))),
      Promise.all(snapshot.actorModels.map((ref) => this.actors.getModelRevision(ref.id, ref.hash))),
      Promise.all(snapshot.possibilities.map((ref) => this.possibilities.getRevision(ref.id, ref.hash))),
    ]);
    const semanticEffects = await Promise.all((snapshot.semanticEffects ?? []).map(ref => this.canon.getSemanticEffectRevision(ref.id, ref.hash)));
    const perceptionObservations = await Promise.all((snapshot.perceptionObservations ?? []).map(ref => this.canon.getPerceptionObservationRevision(ref.id, ref.hash)));
    const acquisitions = await Promise.all((snapshot.acquisitions ?? []).map(ref => this.canon.getAcquisitionRevision(ref.id, ref.hash)));
    const utteranceExpressions = await Promise.all((snapshot.utteranceExpressions ?? []).map(ref => this.canon.getUtteranceExpressionRevision(ref.id, ref.hash)));
    assertSemanticEffectProjection({ entities, events, eventExecutions, semanticEffects, actionSchemas, eventParticipations, processTemplates, goals: actorGoals, normTemplates });
    assertPerceptionObservationProjection({ entities, events, perceptionObservations });
    assertAcquisitionProjection({ entities, events, claims, propositions, attributions, utteranceExpressions, perceptionObservations, acquisitions, processTemplates });
    assertUtteranceExpressionProjection({ entities, events, propositions, attributions, utteranceExpressions });
    if (snapshot.sourceId) {
      if (snapshot.initialWorld) assertEvidenceExclusiveToSource(snapshot.initialWorld.evidence, snapshot.sourceId, "Frozen opening baseline");
      assertArtifactCollectionsExclusiveToSource(snapshot.sourceId, [
        entities,
        propositions,
        attributions,
        claims,
        events,
        eventParticipations,
        eventRelations,
        spatialRelations,
        sceneOccurrences,
        eventFrames,
        semanticEffects,
        perceptionObservations,
        acquisitions,
        utteranceExpressions,
        eventExecutions,
        actionSchemas.filter((schema) => schema.induction.kind !== "domain-module"),
        actionConstraints.filter((constraint) => constraint.induction.kind !== "domain-module"),
        normTemplates.filter((template) => template.induction.kind !== "domain-module"),
        processTemplates.filter((template) => template.induction.kind !== "domain-module"),
        rules,
        actorGoals,
        actorModels,
        possibilities,
      ]);
    }
    assertEventParticipationProjection({ entities, events, eventParticipations });
    assertEventRelationProjection({ events, eventRelations });
    assertSpatialProjection({ entities, events, claims, rules, spatialRelations });
    assertSceneFrameActionProjection({ entities, events, sceneOccurrences, eventFrames, actionSchemas });
    assertExecutablePolicyProjection({
      entities,
      events,
      claims,
      actionSchemas,
      actionConstraints,
      normTemplates,
      processTemplates,
    });
    if (snapshot.timeline) assertTimelineProjection({ timeline: snapshot.timeline, events }, snapshot.sourceId);
    const participationIndex = eventParticipationsByEvent(eventParticipations);
    const executionIssues = validateEventExecutions(eventExecutions, { acquisitions: new Map(acquisitions.map(item => [item.id, item])), participations: eventParticipations, events: new Map(events.map((event) => [event.id, event])), entities: new Map(entities.map((entity) => [entity.id, entity])), actionSchemas: new Map(actionSchemas.map((schema) => [schema.id, schema])), processTemplates: new Map(processTemplates.map(template => [template.id, template])) });
    if (executionIssues.length) throw new Error(executionIssues.map((issue) => `${issue.code}: ${issue.message}`).join("; "));
    const projectedEvents = applyEventExecutions(events, eventExecutions).map((event) =>
      projectEventParticipations(event, participationIndex.get(event.id) ?? []));
    return {
      canonicalSnapshotHash: snapshotHash,
      ...(snapshot.sourceId ? { sourceId: snapshot.sourceId } : {}),
      ...(snapshot.preparedRevisionHash ? { preparedRevisionHash: snapshot.preparedRevisionHash } : {}),
      ...(snapshot.initialWorld ? { initialWorld: snapshot.initialWorld } : {}),
      entities: new Map(entities.map((entity) => [entity.id, entity])),
      propositions: new Map(propositions.map((proposition) => [proposition.id, proposition])),
      attributions: new Map(attributions.map((attribution) => [attribution.id, attribution])),
      claims: new Map(claims.map((claim) => [claim.id, claim])),
      events: new Map(projectedEvents.map((event) => [event.id, event])),
      eventExecutions: new Map(eventExecutions.map(binding => [binding.id, binding])),
      sourceEventRevisions: new Map(events.map(event => [event.id, contentHash(event)])),
      eventParticipations,
      eventRelations,
      spatialOntologyVersion: "spatial-v1",
      spatialRelations,
      sceneOccurrences,
      eventFrames: new Map(eventFrames.map((frame) => [frame.id, frame])),
      semanticEffects: new Map(semanticEffects.map(item => [item.id, item])),
      perceptionObservations: new Map(perceptionObservations.map(item => [item.id, item])),
      acquisitions: new Map(acquisitions.map(item => [item.id, item])),
      utteranceExpressions: new Map(utteranceExpressions.map(item => [item.id, item])),
      actionSchemas: new Map(actionSchemas.map((schema) => [schema.id, schema])),
      actionConstraints: new Map(actionConstraints.map((constraint) => [constraint.id, constraint])),
      normTemplates: new Map(normTemplates.map((template) => [template.id, template])),
      processTemplates: new Map(processTemplates.map((template) => [template.id, template])),
      rules: new Map(rules.map((rule) => [rule.id, rule])),
      actorGoals,
      actorModels: new Map(actorModels.map((model) => [model.actorId, model])),
      possibilityTemplates: possibilities,
      stateSchema: new StateSchemaRegistry(snapshot.stateFields),
      ...(snapshot.timeline ? { timeline: snapshot.timeline } : {}),
      ...(snapshot.canonHorizonIndex !== undefined ? { canonHorizonIndex: snapshot.canonHorizonIndex } : {}),
      ...(snapshot.voiceIndex ? { voiceIndex: snapshot.voiceIndex } : {}),
    };
  }

  private async writeSnapshot(snapshotHash: string, snapshot: CanonicalSnapshot): Promise<void> {
    const filePath = path.join(this.root, `${snapshotHash}.json`);
    const serialized = `${canonicalJson(snapshot)}\n`;
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(filePath, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if ((await fs.readFile(filePath, "utf8")) !== serialized) throw new Error(`Canonical snapshot already exists with different content: ${snapshotHash}`);
    }
  }
}

function assertVoiceIndexProjection(index: VoiceIndex, entities: ScopedWorldArtifacts["entities"], sourceId?: string): VoiceIndex {
  const characters = new Set(entities.filter((entity) => entity.kind === "character").map((entity) => entity.id));
  if (sourceId && index.sourceId !== sourceId) throw new Error(`Invalid voice index projection: it belongs to ${index.sourceId}, not ${sourceId}`);
  const stray = index.entries.find((entry) => !characters.has(entry.actorId));
  if (stray) throw new Error(`Invalid voice index projection: ${stray.actorId} is not a character of this snapshot`);
  return index;
}

function assertTimelineProjection(artifacts: Pick<ScopedWorldArtifacts, "timeline" | "events">, sourceId?: string): void {
  if (!artifacts.timeline) return;
  const issues = canonTimelineProjectionIssues(artifacts.timeline, artifacts.events, sourceId);
  if (issues.length) throw new Error(`Invalid canonical timeline projection: ${issues.map((item) => `${item.code}: ${item.message}`).join("; ")}`);
}

function assertEventParticipationProjection(
  artifacts: Pick<ScopedWorldArtifacts, "entities" | "events" | "eventParticipations">,
): void {
  const issues = validateEventParticipationCatalog({
    entities: new Map(artifacts.entities.map((item) => [item.id, item])),
    events: new Map(artifacts.events.map((item) => [item.id, item])),
    participations: artifacts.eventParticipations,
  });
  if (issues.length) {
    throw new Error(`Invalid typed event participation projection: ${issues.map((item) => `${item.code} at ${item.path ?? "payload"}: ${item.message}`).join("; ")}`);
  }
}

function assertEventRelationProjection(
  artifacts: Pick<ScopedWorldArtifacts, "events" | "eventRelations">,
): void {
  const issues = validateEventRelationCatalog({
    events: new Map(artifacts.events.map((item) => [item.id, item])),
    relations: artifacts.eventRelations,
  });
  if (issues.length) {
    throw new Error(`Invalid typed event relation projection: ${issues.map((item) => `${item.code} at ${item.path ?? "payload"}: ${item.message}`).join("; ")}`);
  }
}

function assertSpatialProjection(
  artifacts: Pick<ScopedWorldArtifacts, "entities" | "events" | "claims" | "rules" | "spatialRelations">,
): void {
  const issues = validateSpatialRelationCatalog(artifacts.spatialRelations, {
    entities: new Map(artifacts.entities.map((item) => [item.id, item])),
    events: new Map(artifacts.events.map((item) => [item.id, item])),
    claims: new Set(artifacts.claims.map((item) => item.id)),
    rules: new Set(artifacts.rules.map((item) => item.id)),
  });
  if (issues.length) {
    throw new Error(`Invalid spatial relation projection: ${issues.map((item) => `${item.code} at ${item.path ?? "payload"}: ${item.message}`).join("; ")}`);
  }
}

function assertSceneFrameActionProjection(
  artifacts: Pick<ScopedWorldArtifacts, "entities" | "events" | "sceneOccurrences" | "eventFrames" | "actionSchemas">,
): void {
  const entities = new Map(artifacts.entities.map((item) => [item.id, item]));
  const events = new Map(artifacts.events.map((item) => [item.id, item]));
  const frames = new Map(artifacts.eventFrames.map((item) => [item.id, item]));
  const actionSchemas = new Map(artifacts.actionSchemas.map((item) => [item.id, item]));
  const issues = validateSceneOccurrenceCatalog({ entities, events, scenes: artifacts.sceneOccurrences });
  for (const event of artifacts.events) {
    if (event.frameInstance) {
      const frame = frames.get(event.frameInstance.frameId);
      if (!frame) {
        issues.push({ code: "UNKNOWN_EVENT_FRAME", message: `Event ${event.id} references unknown frame ${event.frameInstance.frameId}`, path: "frameInstance.frameId" });
      } else {
        issues.push(...validateEventFrameInstance(event.frameInstance, frame, entities, event));
      }
    }
    if (event.action) {
      issues.push(...resolveActionInvocation(event.action, actionSchemas, entities, {
        participants: event.participants,
        proposedDelta: event.observedOutcome,
        hasKnowledge: Boolean(event.observedKnowledge?.operations.length),
        hasTimeAdvance: Boolean(event.timeAdvance),
        hasSceneTransition: false,
      }).issues);
    }
  }
  for (const schema of artifacts.actionSchemas) {
    issues.push(...validateActionSchemaCatalog(schema, entities, new Set(events.keys())));
  }
  if (issues.length) {
    throw new Error(`Invalid scene/frame/action projection: ${issues.map((item) => `${item.code} at ${item.path ?? "payload"}: ${item.message}`).join("; ")}`);
  }
}

function assertExecutablePolicyProjection(
  artifacts: Pick<ScopedWorldArtifacts, "entities" | "events" | "claims" | "actionSchemas" | "actionConstraints" | "normTemplates" | "processTemplates">,
): void {
  const entities = new Map(artifacts.entities.map((item) => [item.id, item]));
  const actionSchemas = new Map(artifacts.actionSchemas.map((item) => [item.id, item]));
  const eventIds = new Set(artifacts.events.map((item) => item.id));
  const issues = [
    ...validateActionConstraintCatalog(artifacts.actionConstraints ?? [], { entities, actionSchemas }),
    ...validateNormTemplateCatalog(artifacts.normTemplates ?? [], {
      entities,
      claimIds: new Set(artifacts.claims.map((item) => item.id)),
      canonicalEventIds: eventIds,
    }),
    ...validateProcessTemplateCatalog(artifacts.processTemplates ?? [], eventIds),
  ];
  if (issues.length) {
    throw new Error(`Invalid constraint/norm/process projection: ${issues.map((item) => `${item.code} at ${item.path ?? "payload"}: ${item.message}`).join("; ")}`);
  }
}

function assertArtifactCollectionsExclusiveToSource(
  sourceId: string,
  collections: Array<readonly ({ id?: string; actorId?: string; evidence: readonly EvidenceRef[]; counterEvidence?: readonly EvidenceRef[] })[]>,
): void {
  for (const items of collections) {
    for (const item of items) {
      assertEvidenceExclusiveToSource(
        [...item.evidence, ...(item.counterEvidence ?? []), ...characterOntologyEvidence(item)],
        sourceId,
        `World snapshot artifact ${item.id ?? item.actorId ?? "unknown"}`,
      );
    }
  }
}

export async function loadWorldContext(
  workspaceRoot: string,
  options: {
    sourceId?: string;
    preparedRevisionHash?: string;
    artifacts?: ScopedWorldArtifacts;
  } = {},
): Promise<{
  canon: CanonicalModelStore;
  contexts: WorldContextStore;
  context: WorldModelContext;
}> {
  const canon = new CanonicalModelStore(workspaceRoot);
  const contexts = new WorldContextStore(workspaceRoot, canon);
  const context = options.sourceId && options.preparedRevisionHash && options.artifacts
    ? await contexts.capturePrepared(options.sourceId, options.preparedRevisionHash, options.artifacts)
    : await contexts.captureCurrent(options.sourceId);
  return { canon, contexts, context };
}

function assertSemanticEffectProjection(artifacts: Pick<ScopedWorldArtifacts, "entities" | "events" | "eventExecutions" | "semanticEffects" | "actionSchemas" | "eventParticipations" | "processTemplates" | "goals" | "normTemplates">): void {
  const catalog = { processTemplates: new Map((artifacts.processTemplates ?? []).map(item => [item.id, item])), entities: new Map(artifacts.entities.map(item => [item.id, item])), events: new Map(artifacts.events.map(item => [item.id, item])),
    goals: new Map(artifacts.goals.map(item => [item.id, item])), normTemplates: new Map((artifacts.normTemplates ?? []).map(item => [item.id, item])),
    eventExecutions: new Map((artifacts.eventExecutions ?? []).map(item => [item.id, item])), actionSchemas: new Map(artifacts.actionSchemas.map(item => [item.id, item])), eventParticipations: new Map(artifacts.eventParticipations.map(item => [item.id, item])) };
  const issues = (artifacts.semanticEffects ?? []).flatMap(effect => validateSemanticEffect(effect, catalog));
  if (issues.length) throw new Error(`Invalid semantic effect projection: ${issues.map(item => `${item.code}: ${item.message}`).join("; ")}`);
}

function assertUtteranceExpressionProjection(artifacts: Pick<ScopedWorldArtifacts, "entities" | "events" | "propositions" | "utteranceExpressions" | "attributions">): void {
  const catalog = { entities: new Map(artifacts.entities.map(item => [item.id, item])), events: new Map(artifacts.events.map(item => [item.id, item])), propositions: new Map(artifacts.propositions.map(item => [item.id, item])) };
  const issues = (artifacts.utteranceExpressions ?? []).flatMap(expression => validateUtteranceExpression(expression, catalog));
  issues.push(...artifacts.attributions.flatMap(item => validateAttributionExpressions(item, new Map((artifacts.utteranceExpressions ?? []).map(expression => [expression.id, expression])))));
  if (issues.length) throw new Error(`Invalid utterance expression projection: ${issues.map(item => `${item.code}: ${item.message}`).join("; ")}`);
}

function assertPerceptionObservationProjection(artifacts: Pick<ScopedWorldArtifacts, "entities" | "events" | "perceptionObservations">): void {
  const catalog = { entities: new Map(artifacts.entities.map(item => [item.id, item])), events: new Map(artifacts.events.map(item => [item.id, item])) };
  const issues = (artifacts.perceptionObservations ?? []).flatMap(observation => validatePerceptionObservation(observation, catalog));
  if (issues.length) throw new Error(`Invalid perception observation projection: ${issues.map(item => `${item.code}: ${item.message}`).join("; ")}`);
}

function assertAcquisitionProjection(artifacts: Pick<ScopedWorldArtifacts, "entities" | "events" | "claims" | "propositions" | "attributions" | "utteranceExpressions" | "perceptionObservations" | "acquisitions" | "processTemplates">): void {
  const map = <T extends { id: string }>(items: readonly T[]) => new Map(items.map(item => [item.id, item]));
  const catalog = { processTemplates: map(artifacts.processTemplates ?? []), entities: map(artifacts.entities), events: map(artifacts.events), claims: map(artifacts.claims), propositions: map(artifacts.propositions), attributions: map(artifacts.attributions), utteranceExpressions: map(artifacts.utteranceExpressions ?? []), perceptionObservations: map(artifacts.perceptionObservations ?? []), acquisitions: map(artifacts.acquisitions ?? []) };
  const issues = (artifacts.acquisitions ?? []).flatMap(value => validateAcquisition(value, catalog));
  if (issues.length) throw new Error(`Invalid acquisition projection: ${issues.map(item => `${item.code}: ${item.message}`).join("; ")}`);
}
