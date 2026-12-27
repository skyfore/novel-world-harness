import { activityIssues } from "../world/activities.js";
import { readingBytes } from "./publication.js";
import { entryArtifactEvidenceIssues } from "../world/entry-agency.js";
import { validateIncapacityEvidence } from "../world/process-capacity.js";
import { acquisitionSchema, validateAcquisitionEvidence } from "../world/acquisition.js";
import { validatePerceptionObservationTrace } from "./perception-observation-trace.js";
import { perceptionObservationSchema, validatePerceptionObservationEvidence } from "../world/perception-observation.js";
import { validateUtteranceExpressionTrace } from "./utterance-expression-trace.js";
import { utteranceExpressionSchema, validateUtteranceExpressionEvidence } from "../world/utterance-expression.js";
import { validateGoalExpressionEvidence } from "../world/conditional-expression.js";
import { validateAgencyProfileEvidence } from "../world/agency-profile.js";
import { validateSourceLocalIdentityEvidence } from "../world/identity-consumption.js";
import { semanticEffectSchema, validateSemanticEffectEvidence } from "../world/semantic-effect.js";
import { currentRuntimeHooks } from "../runtime/hooks.js";
import { eventExecutionSchema, validateProcessRecoveryEvidence } from "../world/event-execution.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { nwhRuntimeDir } from "../agent/runtime-paths.js";
import { readSourceMaterial, sourceMaterialIdentity, SourceMaterialStore } from "../storage/source-material-store.js";
import { WorkspaceStore, type SourceDocument } from "../storage/workspace-store.js";
import { ActorModelStore, characterGoalSchema, characterModelSchema } from "../world/actors.js";
import { canonicalJson, contentHash } from "../world/canonical.js";
import { buildCanonTimeline, canonTimelineSchema } from "../world/canon-timeline.js";
import { buildVoiceIndex, voiceIndexSchema } from "../world/voice-references.js";
import { buildLexicalInventory } from "./lexical-inventory.js";
import { lifeReviewSchema, PipelineStore } from "./pipeline/store.js";
import { loadPipelineView } from "./pipeline/view.js";
import { admissionManifestSchema, type AdmissionManifest, type AdmissionTier } from "./cut-admission-schema.js";
import { assertPlayableRevision, buildAdmissionManifest } from "./cut-admission.js";
import { CanonicalModelStore, ProposalStore } from "../world/canonical-model.js";
import {
  InitialWorldStore,
  initialWorldSchema,
  validateInitialWorldEvidenceAssertions,
} from "../world/initial.js";
import { WORLD_ENGINE_VERSION, attributionSchema, canonicalEventSchema, claimSchema, entitySchema, eventParticipationSchema, eventRelationSchema, propositionSchema, worldRuleSchema, type EvidenceRef, type ValidationIssue } from "../world/model.js";
import { validateEventParticipationCatalog } from "../world/event-semantics.js";
import { validateEventRelationCatalog } from "../world/event-relations.js";
import {
  CHARACTER_ONTOLOGY_VERSION,
  characterOntologyEvidence,
  validateCharacterOntologyEvidenceAssertions,
} from "../world/character-ontology.js";
import {
  RELATIONSHIP_ONTOLOGY_VERSION,
  validateRelationshipOntologyEvidenceAssertions,
} from "../world/relationship-ontology.js";
import {
  spatialRelationEvidence,
  spatialRelationSchema,
  validateSpatialEvidenceAssertions,
  validateSpatialRelationCatalog,
} from "../world/spatial-ontology.js";
import {
  validateWorldRuleCatalog,
  validateWorldRuleEvidenceAssertions,
  worldRuleEvidence,
} from "../world/world-rule-ontology.js";
import { PossibilityTemplateStore, possibilityTemplateSchema } from "../world/possibility-model.js";
import { BranchStore } from "../world/store.js";
import { PIPELINE_VERSION as COMPILER_PIPELINE_VERSION } from "./pipeline/compile.js";
import { SEGMENTER_VERSION } from "./segments.js";
import { CompilerValidator, type CanonicalProposalKind, type CompilerValidationCatalog } from "./validator.js";
import { DEFAULT_STATE_FIELDS } from "../world/state.js";
import { actionConstraintSchema } from "../world/action-constraint.js";
import { normTemplateSchema } from "../world/norm-ontology.js";
import { processTemplateSchema } from "../world/process-ontology.js";
import { assertEvidenceExclusiveToSource } from "../world/source-scope.js";
import { ChapterSplitPlanStore, chapterSplitPlanSchema } from "./chapter-split.js";
import {
  inferredTitleOccursInEvidence,
  sourceTitleInferenceSchema,
} from "../storage/novel-title.js";
import { EvidenceVerifier } from "./evidence.js";
import {
  EvidenceAssertionStore,
  evidenceAssertionBindingSnapshotSchema,
  validateEvidenceAssertionTargets,
  type EvidenceAssertionBindingSnapshot,
} from "./evidence-assertions.js";
import { SourceAnnotationStore, annotationAnchors, sourceAnnotationSchema } from "./annotations.js";
import { EntityResolutionStore, identityResolutionSchema } from "./entity-resolution.js";
import { EventResolutionStore, eventResolutionSchema } from "./event-resolution.js";
import { SourceStructureStore, sourceStructureManifestSchema } from "./structure.js";
import { SourceAccountingStore, sourceAccountingManifestSchema } from "./source-accounting.js";
import { sceneOccurrenceSchema } from "../world/scene-occurrence.js";
import { eventFrameSchema } from "../world/event-frame.js";
import { actionSchemaSchema } from "../world/action-ontology.js";
import { RoleRosterStore, buildRoleRoster, roleRosterSchema } from "./role-roster.js";
import { assessNovelClosure, assertPreparedReadiness, novelClosureAssessmentSchema, validateAssessmentRevision, validateFrozenAccounting } from "./certification.js";
import { BoundaryCalibrationStore } from "./boundary-calibration.js";

export { COMPILER_PIPELINE_VERSION };

/** v4 holds bundle format 5 (iteration 02); older cache directories are never read. */
export const CACHE_FORMAT_VERSION = 4;
export const COMPILER_PROMPT_VERSION = 60;
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const md5Schema = z.string().regex(/^[a-f0-9]{32}$/);

const preparedSourceSchema = z.object({
  compiledThroughByte: z.number().int().positive().optional(),
  id: z.string().min(1),
  contentMd5: md5Schema,
  contentSha256: digestSchema,
  titleInference: sourceTitleInferenceSchema.optional(),
}).strict();

const compilerFingerprintSchema = z.object({
  pipelineVersion: z.number().int().positive(),
  promptVersion: z.number().int().positive(),
  engineVersion: z.string().min(1),
  stateSchemaHash: digestSchema,
}).strict();

const preparedRevisionLineageSchema = z.object({
  operation: z.enum(["repair", "reparse"]),
  parentBundleHash: digestSchema,
  runId: z.string().trim().min(1).max(300),
}).strict();
export type PreparedRevisionLineage = z.infer<typeof preparedRevisionLineageSchema>;

const preparedCanonicalSchema = z.object({
  entities: z.array(entitySchema),
  propositions: z.array(propositionSchema),
  attributions: z.array(attributionSchema),
  claims: z.array(claimSchema),
  events: z.array(canonicalEventSchema),
  eventParticipations: z.array(eventParticipationSchema),
  eventRelations: z.array(eventRelationSchema),
  spatialRelations: z.array(spatialRelationSchema),
  sceneOccurrences: z.array(sceneOccurrenceSchema),
  eventFrames: z.array(eventFrameSchema),
  semanticEffects: z.array(semanticEffectSchema).default([]),
  perceptionObservations: z.array(perceptionObservationSchema).default([]),
  acquisitions: z.array(acquisitionSchema).default([]),
  utteranceExpressions: z.array(utteranceExpressionSchema).default([]),
  actionSchemas: z.array(actionSchemaSchema),
  eventExecutions: z.array(eventExecutionSchema).default([]),
  actionConstraints: z.array(actionConstraintSchema).default([]),
  normTemplates: z.array(normTemplateSchema).default([]),
  processTemplates: z.array(processTemplateSchema).default([]),
  rules: z.array(worldRuleSchema),
  initialWorld: initialWorldSchema,
  goals: z.array(characterGoalSchema),
  models: z.array(characterModelSchema),
  possibilities: z.array(possibilityTemplateSchema),
  /** Host-derived chronology frozen with the revision; absent on bundles prepared before timelines. */
  timeline: canonTimelineSchema.optional(),
  /** Character-attributed source quotations (pointers) used as NPC voice references. */
  voiceIndex: voiceIndexSchema.optional(),
}).strict();

const preparedCompilerSnapshotSchema = z.object({
  evidenceBindings: z.array(evidenceAssertionBindingSnapshotSchema),
  structure: sourceStructureManifestSchema,
  annotations: z.array(sourceAnnotationSchema),
  entityResolutions: z.array(identityResolutionSchema),
  eventResolutions: z.array(eventResolutionSchema),
  accounting: sourceAccountingManifestSchema.nullable(),
  roleRoster: roleRosterSchema.nullable().default(null),
  lifeReviews: z.array(lifeReviewSchema).optional(),
}).strict();

const preparedBundleCommonShape = {
  source: preparedSourceSchema,
  segmenterVersion: z.number().int().positive(),
  compilerFingerprint: compilerFingerprintSchema.optional(),
  chapterSplitPlan: chapterSplitPlanSchema.optional(),
  batchIds: z.array(z.string().min(1)),
  canonical: preparedCanonicalSchema,
};

export const preparedNovelBundleSchema = z.object({
  /** 5: the slim-pipeline format (iteration 02); no requirement, roster-review or upstream-repair journals. */
  version: z.literal(5),
  ...preparedBundleCommonShape,
  lineage: preparedRevisionLineageSchema.optional(),
  compilerSnapshot: preparedCompilerSnapshotSchema,
  readiness: novelClosureAssessmentSchema.nullable().default(null),
  /** Per-cut admission frozen at publication; play may start at an admitted cut without full-novel certification. */
  admission: admissionManifestSchema.nullable().default(null),
}).strict();

export type PreparedNovelBundle = z.infer<typeof preparedNovelBundleSchema>;

export function assertPreparedBundleSourceScope(bundle: PreparedNovelBundle): void {
  const sourceId = bundle.source.id;
  const ceiling = bundle.source.compiledThroughByte;
  if (ceiling !== undefined) {
    if (ceiling > bundle.compilerSnapshot.structure.sourceBytes || bundle.canonical.timeline?.compiledThroughByte !== ceiling
      || bundle.canonical.voiceIndex?.entries.some(entry => entry.endByte > ceiling)
      || bundle.compilerSnapshot.annotations.some(item => annotationAnchors(item).some(anchor => anchor.endByte > ceiling))
      || bundle.compilerSnapshot.evidenceBindings.some(binding => binding.assertions.some(assertion => assertion.anchors.some(anchor => anchor.endByte > ceiling)))) {
      throw new Error("Prepared evidence escapes the selected source prefix.");
    }
  }
  if (bundle.source.titleInference && (
    bundle.source.titleInference.sourceId !== sourceId
    || bundle.source.titleInference.evidence.span.sourceId !== sourceId
  )) {
    throw new Error("Prepared bundle novel-title inference does not match its source identity.");
  }
  if (bundle.chapterSplitPlan && (
    bundle.chapterSplitPlan.sourceId !== sourceId
    || bundle.chapterSplitPlan.sourceSha256 !== bundle.source.contentSha256
  )) {
    throw new Error("Prepared bundle chapter split plan does not match its source identity.");
  }
  const snapshot = bundle.compilerSnapshot;
  const activityErrors = activityIssues(bundle.canonical.possibilities, bundle.canonical.initialWorld.sharedPast ?? []);
  if (activityErrors.length) throw new Error(activityErrors.map(issue => issue.message).join(", "));
  for (const review of snapshot.lifeReviews ?? []) {
    if (review.sourceId !== sourceId || review.sourceHash !== bundle.source.contentSha256
      || review.startByte >= review.endByte || review.endByte > (bundle.source.compiledThroughByte ?? snapshot.structure.sourceBytes)
      || review.findings.some(({ evidence: { span } }) => span.sourceId !== sourceId || span.startByte === undefined || span.endByte === undefined
        || span.startByte < review.startByte || span.endByte > review.endByte)) throw new Error("Independent reading escapes its source window");
  }
  if (snapshot.roleRoster && (snapshot.roleRoster.sourceId !== sourceId || snapshot.roleRoster.sourceSha256 !== bundle.source.contentSha256)) throw new Error("Prepared role roster escapes its source identity");
  if (snapshot.structure.sourceId !== sourceId
    || snapshot.structure.sourceSha256 !== bundle.source.contentSha256) {
    throw new Error("Prepared compiler structure snapshot does not match its source identity.");
  }
  for (const annotation of snapshot.annotations) {
    if (annotation.sourceId !== sourceId
      || annotationAnchors(annotation).some((anchor) => anchor.sourceId !== sourceId)) {
      throw new Error(`Prepared source annotation ${annotation.id} escapes source ${sourceId}.`);
    }
  }
  for (const resolution of [...snapshot.entityResolutions, ...snapshot.eventResolutions]) {
    if (resolution.sourceId !== sourceId) {
      throw new Error(`Prepared resolution ${resolution.id} escapes source ${sourceId}.`);
    }
  }
  if (snapshot.accounting && (
    snapshot.accounting.sourceId !== sourceId
    || snapshot.accounting.sourceSha256 !== bundle.source.contentSha256
  )) {
    throw new Error("Prepared source-accounting snapshot does not match its source identity.");
  }
  const bindingKeys = new Set<string>();
  const artifactsByKey = new Map<string, { kind: string; id: string; payload: unknown }>(preparedArtifactDescriptors(bundle.canonical)
    .map((artifact) => [`${artifact.kind}/${artifact.id}`, artifact] as const));
  for (const binding of snapshot.evidenceBindings) {
    const key = `${binding.artifactKind}/${binding.artifactId}`;
    if (bindingKeys.has(key)) throw new Error(`Prepared compiler snapshot repeats exact-evidence binding ${key}.`);
    bindingKeys.add(key);
    const artifact = artifactsByKey.get(key);
    if (!artifact || contentHash(artifact.payload) !== binding.artifactHash) {
      throw new Error(`Prepared exact-evidence binding ${key} is missing its artifact or has a stale artifact hash.`);
    }
    for (const assertion of binding.assertions) {
      if (assertion.target.artifactKind !== binding.artifactKind
        || assertion.target.artifactId !== binding.artifactId
        || assertion.anchors.some((anchor) => anchor.sourceId !== sourceId)) {
        throw new Error(`Prepared exact-evidence assertion ${assertion.id} has an invalid source or artifact target.`);
      }
    }
  }
  function checkEvidence(refs: readonly EvidenceRef[], source: string, label: string) {
    assertEvidenceExclusiveToSource(refs, source, label);
    if (ceiling !== undefined && refs.some(({ span }) => span.startByte === undefined || span.endByte === undefined
      || span.startByte >= span.endByte || span.endByte > ceiling)) {
      throw new Error(label + " cannot be placed wholly inside the selected source prefix.");
    }
  }
  const collections = [
    bundle.canonical.entities,
    bundle.canonical.propositions,
    bundle.canonical.attributions,
    bundle.canonical.claims,
    bundle.canonical.events,
    bundle.canonical.eventParticipations,
    bundle.canonical.eventRelations,
    bundle.canonical.spatialRelations,
    bundle.canonical.sceneOccurrences,
    bundle.canonical.eventFrames,
    bundle.canonical.semanticEffects ?? [],
    bundle.canonical.perceptionObservations ?? [],
    bundle.canonical.acquisitions ?? [],
    bundle.canonical.utteranceExpressions ?? [],
    bundle.canonical.eventExecutions,
    bundle.canonical.actionSchemas.filter((schema) => schema.induction.kind !== "domain-module"),
    bundle.canonical.actionConstraints.filter((constraint) => constraint.induction.kind !== "domain-module"),
    bundle.canonical.normTemplates.filter((template) => template.induction.kind !== "domain-module"),
    bundle.canonical.processTemplates.filter((template) => template.induction.kind !== "domain-module"),
    bundle.canonical.rules,
    bundle.canonical.goals,
    bundle.canonical.models,
    bundle.canonical.possibilities,
  ] as const;
  for (const items of collections) {
    for (const item of items as readonly { id?: string; actorId?: string; evidence: readonly EvidenceRef[] }[]) {
      checkEvidence(item.evidence, sourceId, `Prepared bundle artifact ${item.id ?? item.actorId ?? "unknown"}`);
    }
  }
  for (const relation of bundle.canonical.eventRelations) {
    checkEvidence(
      [...relation.evidence, ...(relation.counterEvidence ?? [])],
      sourceId,
      `Prepared event relation ${relation.id}`,
    );
  }
  for (const relation of bundle.canonical.spatialRelations) {
    checkEvidence(
      spatialRelationEvidence(relation),
      sourceId,
      `Prepared spatial relation ${relation.id}`,
    );
  }
  for (const rule of bundle.canonical.rules) {
    checkEvidence(
      worldRuleEvidence(rule),
      sourceId,
      `Prepared world rule ${rule.id}`,
    );
  }
  for (const model of bundle.canonical.models) {
    checkEvidence(
      [...model.evidence, ...characterOntologyEvidence(model)],
      sourceId,
      `Prepared character model ${model.actorId}`,
    );
  }
  checkEvidence(bundle.canonical.initialWorld.evidence, sourceId, "Prepared bundle initial world");
}

const preparedNovelManifestSchema = z.object({
  version: z.literal(1),
  contentMd5: md5Schema,
  contentSha256: digestSchema,
  sourceId: z.string().min(1),
  bundleHash: digestSchema,
  createdAt: z.string().datetime(),
}).strict();

const preparedNovelActiveRefSchema = z.object({
  version: z.literal(1),
  contentMd5: md5Schema,
  bundleHash: digestSchema,
  updatedAt: z.string().datetime(),
}).strict();

export type PreparedCacheResult = {
  status: "miss" | "restored" | "already-materialized" | "published" | "already-cached" | "activated" | "workspace-not-empty";
  contentMd5: string;
  cachePath: string;
  bundleHash?: string;
  reason?: string;
  /** The cached artifact cannot be safely upgraded by merely resuming batches. */
  requiresReparse?: boolean;
};

export type PreparedCacheRevision = {
  bundleHash: string;
  createdAt: string;
  active: boolean;
  cachePath: string;
  lineage?: PreparedRevisionLineage;
};

export type PreparedCachePruneResult = {
  existed: boolean;
  removedRevisions: number;
  retainedRevisions: string[];
};

export type ActivePreparedNovel = {
  bundleHash: string;
  bundle: PreparedNovelBundle;
  cachePath: string;
};

export class PreparedNovelCache {
  readonly root: string;

  constructor(
    private readonly workspaceRoot: string,
    cacheRoot = path.join(nwhRuntimeDir(), "prepared-novels", `v${CACHE_FORMAT_VERSION}`),
  ) {
    this.root = path.resolve(cacheRoot);
  }

  async lookup(source: SourceDocument): Promise<PreparedCacheResult> {
    const identity = await sourceIdentity(this.workspaceRoot, source);
    const cached = await this.readCached(identity.contentMd5);
    if (!cached) return { status: "miss", contentMd5: identity.contentMd5, cachePath: this.cachePath(identity.contentMd5) };
    assertSourceIdentity(cached.bundle, identity);
    const compatibilityIssue = await this.batchLayoutIssue(source, cached.bundle);
    if (compatibilityIssue) {
      return {
        status: "miss",
        contentMd5: identity.contentMd5,
        cachePath: cached.cachePath,
        bundleHash: cached.manifest.bundleHash,
        reason: compatibilityIssue,
        requiresReparse: true,
      };
    }
    return {
      status: "already-cached",
      contentMd5: identity.contentMd5,
      cachePath: cached.cachePath,
      bundleHash: cached.manifest.bundleHash,
    };
  }

  async loadActive(source: SourceDocument): Promise<ActivePreparedNovel | null> {
    const identity = await sourceIdentity(this.workspaceRoot, source);
    const cached = await this.readCached(identity.contentMd5);
    if (!cached) return null;
    assertSourceIdentity(cached.bundle, identity);
    await this.assertTitleInferenceEvidence(cached.bundle);
    // A published read model is immutable. Compiler layout and accepted
    // staging revisions are checked by lookup/publish, never by Play reads.
    return {
      bundleHash: cached.manifest.bundleHash,
      bundle: cached.bundle,
      cachePath: cached.cachePath,
    };
  }

  /** Load an immutable branch-pinned revision without consulting the active ref. */
  async loadRevision(
    source: SourceDocument,
    bundleHash: string,
    options: { allowIncompatible?: boolean } = {},
  ): Promise<ActivePreparedNovel | null> {
    if (!/^[a-f0-9]{64}$/.test(bundleHash)) throw new Error(`Invalid prepared revision hash: ${bundleHash}`);
    const identity = await sourceIdentity(this.workspaceRoot, source);
    const cached = await this.readCached(identity.contentMd5, bundleHash);
    if (!cached) return null;
    assertSourceIdentity(cached.bundle, identity);
    await this.assertTitleInferenceEvidence(cached.bundle);
    const layoutIssue = await this.batchLayoutIssue(source, cached.bundle);
    if (layoutIssue && !options.allowIncompatible) throw new Error(layoutIssue);
    return {
      bundleHash: cached.manifest.bundleHash,
      bundle: cached.bundle,
      cachePath: cached.cachePath,
    };
  }

  /** Compare the materialized source workspace with one immutable revision. */
  async workspaceDifferenceFromRevision(source: SourceDocument, bundleHash: string): Promise<string | null> {
    if (!/^[a-f0-9]{64}$/.test(bundleHash)) throw new Error(`Invalid prepared revision hash: ${bundleHash}`);
    const identity = await sourceIdentity(this.workspaceRoot, source);
    const cached = await this.readCached(identity.contentMd5, bundleHash);
    if (!cached) throw new Error(`Prepared cache revision not found: ${identity.contentMd5}@${bundleHash}`);
    assertSourceIdentity(cached.bundle, identity);
    return this.freshnessIssue(cached.bundle);
  }

  /** Fresh instances use the last certified or cut-admitted publication, independently of rebuild staging. */
  async loadFreshActive(source: SourceDocument, options: { minimumAdmissionTier?: AdmissionTier } = {}): Promise<ActivePreparedNovel | null> {
    const active = await this.loadActive(source);
    if (!active) return null;
    assertPlayableRevision(active.bundle, options.minimumAdmissionTier);
    return active;
  }

  async restore(source: SourceDocument): Promise<PreparedCacheResult> {
    const identity = await sourceIdentity(this.workspaceRoot, source);
    const cached = await this.readCached(identity.contentMd5);
    if (!cached) return { status: "miss", contentMd5: identity.contentMd5, cachePath: this.cachePath(identity.contentMd5) };
    assertSourceIdentity(cached.bundle, identity);

    const layoutIssue = await this.batchLayoutIssue(source, cached.bundle);
    if (layoutIssue) {
      return {
        status: "miss",
        contentMd5: identity.contentMd5,
        cachePath: cached.cachePath,
        bundleHash: cached.manifest.bundleHash,
        reason: layoutIssue,
        requiresReparse: true,
      };
    }

    assertPlayableRevision(cached.bundle);
    const compatibility = await this.assertWorkspaceCanMaterialize(cached.bundle);
    if (!compatibility.compatible) {
      return {
        status: "workspace-not-empty",
        contentMd5: identity.contentMd5,
        cachePath: cached.cachePath,
        bundleHash: cached.manifest.bundleHash,
        reason: compatibility.reason,
      };
    }

    await this.materialize(cached.bundle, false);

    return {
      status: compatibility.empty ? "restored" : "already-materialized",
      contentMd5: identity.contentMd5,
      cachePath: cached.cachePath,
      bundleHash: cached.manifest.bundleHash,
    };
  }

  /** Evaluate a candidate through isolated production reducers without activating it. */
  async candidateSnapshot(source: SourceDocument): Promise<PreparedNovelBundle> {
    const identity = await sourceIdentity(this.workspaceRoot, source);
    return this.buildBundle(source, identity, { allowSemanticDebtForRollback: true });
  }

  async inspectCandidate(source: SourceDocument) {
    const bundle = await this.candidateSnapshot(source);
    return { bundle, assessment: await assessNovelClosure(this.workspaceRoot, bundle) };
  }

  /** Inspect retained compiler inputs for local repair postconditions. An invalid
   * downstream baseline stays in the snapshot and blocks readiness; it is never
   * omitted, normalized, archived or made executable by this inspection. */
  async repairCandidateSnapshot(source: SourceDocument) {
    const identity = await sourceIdentity(this.workspaceRoot, source), baselineIssues: ValidationIssue[] = [];
    const bundle = await this.buildBundle(source, identity, { allowSemanticDebtForRollback: true }, error => {
      baselineIssues.push({ code: "SOURCE_ISOLATED_BASELINE_INVALID", message: error.message });
    });
    return { bundle, baselineIssues };
  }

  async inspectRepairCandidate(source: SourceDocument) {
    const { bundle, baselineIssues } = await this.repairCandidateSnapshot(source);
    return { bundle, baselineIssues, assessment: await assessNovelClosure(this.workspaceRoot, bundle, baselineIssues) };
  }

  /**
   * Freeze the candidate with its closure assessment and per-cut admission
   * manifest. Publishable when fully certified or when at least one cut admits
   * an entry at the minimum tier; activation stays a separate step.
   */
  async admitCandidate(source: SourceDocument, options: { lineage?: PreparedRevisionLineage; minimumAdmissionTier?: AdmissionTier } = {}): Promise<PreparedCacheResult & { admission: AdmissionManifest }> {
    if (options.lineage && !await this.loadRevision(source, options.lineage.parentBundleHash, { allowIncompatible: true })) {
      throw new Error(`Admission parent revision ${options.lineage.parentBundleHash} is missing.`);
    }
    const identity = await sourceIdentity(this.workspaceRoot, source), baselineIssues: ValidationIssue[] = [];
    const candidate = await this.buildBundle(source, identity, { allowSemanticDebtForRollback: true, ...(options.lineage ? { lineage: options.lineage } : {}) }, error => {
      baselineIssues.push({ code: "SOURCE_ISOLATED_BASELINE_INVALID", message: error.message });
    });
    const assessed = preparedNovelBundleSchema.parse({ ...candidate, readiness: await assessNovelClosure(this.workspaceRoot, candidate, baselineIssues) });
    const admission = await buildAdmissionManifest(assessed, { inputIssues: baselineIssues });
    const bundle = preparedNovelBundleSchema.parse({ ...assessed, admission });
    assertPlayableRevision(bundle, options.minimumAdmissionTier);
    return { ...await this.publishBundle(source, identity, bundle, false), admission };
  }

  /** Freeze reviewable compiler output while keeping public Play activation unchanged. */
  async archiveCandidate(source: SourceDocument, options: { lineage?: PreparedRevisionLineage } = {}): Promise<PreparedCacheResult> {
    return this.publish(source, { ...options, allowSemanticDebtForRollback: true });
  }

  /** Certify and freeze a candidate without changing the active revision. */
  async certifyCandidate(source: SourceDocument, options: { lineage?: PreparedRevisionLineage } = {}): Promise<PreparedCacheResult> {
    if (options.lineage && !await this.loadRevision(source, options.lineage.parentBundleHash, { allowIncompatible: true })) {
      throw new Error(`Certification parent revision ${options.lineage.parentBundleHash} is missing.`);
    }
    const identity = await sourceIdentity(this.workspaceRoot, source);
    const candidate = await this.buildBundle(source, identity, options);
    const bundle = preparedNovelBundleSchema.parse({ ...candidate, readiness: await assessNovelClosure(this.workspaceRoot, candidate) });
    assertPreparedReadiness(bundle);
    return this.publishBundle(source, identity, { ...bundle, admission: await buildAdmissionManifest(bundle) }, false);
  }

  async publish(
    source: SourceDocument,
    options: { allowSemanticDebtForRollback?: boolean; lineage?: PreparedRevisionLineage } = {},
  ): Promise<PreparedCacheResult> {
    if (options.allowSemanticDebtForRollback) return this.publishInternal(source, options);
    const metadata = { workspaceRoot: this.workspaceRoot, sourceId: source.id, bundleHash: undefined as string | undefined };
    return currentRuntimeHooks().run("compilation", "publish-validated-revision", metadata, async () => {
      const result = await this.publishInternal(source, options);
      metadata.bundleHash = result.bundleHash;
      return result;
    });
  }

  private async publishInternal(
    source: SourceDocument,
    options: { allowSemanticDebtForRollback?: boolean; lineage?: PreparedRevisionLineage },
  ): Promise<PreparedCacheResult> {
    if (options.lineage && !await this.loadRevision(source, options.lineage.parentBundleHash, { allowIncompatible: true })) {
      throw new Error(
        `Cannot publish ${options.lineage.operation} lineage: parent prepared revision ${options.lineage.parentBundleHash} was not found.`,
      );
    }
    const identity = await sourceIdentity(this.workspaceRoot, source);
    const candidate = await this.buildBundle(source, identity, options);
    if (options.allowSemanticDebtForRollback) return this.publishBundle(source, identity, candidate, false);
    const bundle = preparedNovelBundleSchema.parse({ ...candidate, readiness: await assessNovelClosure(this.workspaceRoot, candidate) });
    assertPreparedReadiness(bundle);
    return this.publishBundle(source, identity, { ...bundle, admission: await buildAdmissionManifest(bundle) });
  }

  private async publishBundle(
    source: SourceDocument,
    identity: { contentMd5: string; contentSha256: string },
    bundle: PreparedNovelBundle,
    activate = true,
  ): Promise<PreparedCacheResult> {
    const bundleHash = contentHash(bundle);
    if (bundle.lineage?.parentBundleHash === bundleHash) {
      throw new Error(`Prepared revision ${bundleHash} cannot name itself as its lineage parent.`);
    }
    await this.ensureRevisionLayout(identity.contentMd5);
    const cachePath = this.revisionPath(identity.contentMd5, bundleHash);
    const existing = await this.readCached(identity.contentMd5, bundleHash);
    if (existing && canonicalJson(existing.bundle) !== canonicalJson(bundle)) {
      throw new Error(`Prepared cache revision collision for ${identity.contentMd5}@${bundleHash}.`);
    }
    if (existing) assertSourceIdentity(existing.bundle, identity);

    const staging = path.join(this.cachePath(identity.contentMd5), "revisions", `.${bundleHash}.${process.pid}.${crypto.randomUUID()}.tmp`);
    await fs.mkdir(staging, { mode: 0o700 });
    const manifest = preparedNovelManifestSchema.parse({
      version: 1,
      contentMd5: identity.contentMd5,
      contentSha256: identity.contentSha256,
      sourceId: source.id,
      bundleHash,
      createdAt: new Date().toISOString(),
    });
    let published = false;
    try {
      await fs.writeFile(path.join(staging, "bundle.json"), `${canonicalJson(bundle)}\n`, { encoding: "utf8", mode: 0o400, flag: "wx" });
      await fs.writeFile(path.join(staging, "manifest.json"), `${canonicalJson(manifest)}\n`, { encoding: "utf8", mode: 0o400, flag: "wx" });
      // Immutable revision files remain read-only. The generation directory stays owner-writable
      // so cache GC/teardown can unlink the files without first mutating directory permissions.
      await fs.chmod(staging, 0o700);
      try {
        await fs.rename(staging, cachePath);
        published = true;
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        await fs.chmod(staging, 0o700);
        await fs.rm(staging, { recursive: true, force: true });
        const raced = await this.readCached(identity.contentMd5, bundleHash);
        if (!raced || raced.manifest.bundleHash !== bundleHash || canonicalJson(raced.bundle) !== canonicalJson(bundle)) {
          throw new Error(`Prepared cache publication race produced a different revision for ${identity.contentMd5}@${bundleHash}.`);
        }
      }
    } catch (error) {
      try {
        await fs.chmod(staging, 0o700);
        await fs.rm(staging, { recursive: true, force: true });
      } catch {
        // Preserve the original publication error.
      }
      throw error;
    }
    if (activate) await this.writeActive(identity.contentMd5, bundleHash);
    return { status: published ? "published" : "already-cached", contentMd5: identity.contentMd5, cachePath, bundleHash };
  }

  async listRevisions(source: SourceDocument): Promise<PreparedCacheRevision[]> {
    const identity = await sourceIdentity(this.workspaceRoot, source);
    await this.ensureRevisionLayout(identity.contentMd5, false);
    const active = await this.readActive(identity.contentMd5);
    let names: string[];
    try {
      names = (await fs.readdir(path.join(this.cachePath(identity.contentMd5), "revisions"), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && digestSchema.safeParse(entry.name).success)
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const revisions: PreparedCacheRevision[] = [];
    for (const bundleHash of names) {
      const cached = await this.readCached(identity.contentMd5, bundleHash);
      if (!cached) continue;
      assertSourceIdentity(cached.bundle, identity);
      revisions.push({
        bundleHash,
        createdAt: cached.manifest.createdAt,
        active: active?.bundleHash === bundleHash,
        cachePath: cached.cachePath,
        ...(cached.bundle.lineage ? { lineage: cached.bundle.lineage } : {}),
      });
    }
    return revisions.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.bundleHash.localeCompare(right.bundleHash));
  }

  /** Inventory existing revisions without migration, activation or running a new closure assessment. */
  async peekArchivedRevisions(source: SourceDocument) {
    const material = await new SourceMaterialStore().read(source);
    if (!material) throw new Error("Archived source is missing; candidate inspection cannot repair source storage.");
    const identity = sourceMaterialIdentity(material);
    const active = await this.readActive(identity.contentMd5);
    let names: string[];
    try { names = (await fs.readdir(path.join(this.cachePath(identity.contentMd5), "revisions"))).filter((name) => digestSchema.safeParse(name).success); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && !active) return []; throw error; }
    if (active && !names.includes(active.bundleHash)) throw new Error("Active candidate reference points to a missing archived revision.");
    const revisions = [];
    for (const bundleHash of names.sort()) {
      const cached = await this.readDirectory(identity.contentMd5, this.revisionPath(identity.contentMd5, bundleHash));
      if (!cached || cached.manifest.bundleHash !== bundleHash) throw new Error(`Incomplete or corrupt candidate archive ${bundleHash}.`);
      assertSourceIdentity(cached.bundle, identity);
      const assessment = cached.bundle.readiness;
      const staleReasons = assessment ? validateAssessmentRevision(cached.bundle, assessment) : [];
      revisions.push({ bundleHash, archivedAt: cached.manifest.createdAt, active: active?.bundleHash === bundleHash,
        compilerFingerprint: cached.bundle.compilerFingerprint ?? null,
        closure: { status: !assessment ? "not-run" : staleReasons.length ? "stale" : assessment.closure.issues.length ? "blocked" : "passed",
          recorded: Boolean(assessment), issueCount: assessment?.closure.issues.length ?? null, staleReasons },
        entryReady: assessment?.entryReady ?? null, fullNovelReady: assessment?.fullNovelReady ?? null,
        assessmentIssueCount: assessment?.issues.length ?? null });
    }
    return revisions;
  }

  async remove(source: SourceDocument): Promise<boolean> {
    const contentMd5 = source.contentMd5 ?? (await sourceIdentity(this.workspaceRoot, source)).contentMd5;
    const target = this.cachePath(contentMd5);
    try {
      await fs.rm(target, { recursive: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  /**
   * Reset the mutable active cache while retaining immutable revisions pinned
   * by live branches. Retained revisions deliberately have no active pointer,
   * so a later compiler run cannot silently rematerialize them as current
   * analysis; branch-scoped runtime loads may still address them by hash.
   */
  async prune(source: SourceDocument, retainRevisionHashes: ReadonlySet<string>): Promise<PreparedCachePruneResult> {
    for (const hash of retainRevisionHashes) digestSchema.parse(hash);
    if (retainRevisionHashes.size === 0) {
      const revisions = await this.listRevisions(source);
      const existed = await this.remove(source);
      return { existed, removedRevisions: revisions.length, retainedRevisions: [] };
    }
    const revisions = await this.listRevisions(source);
    const contentMd5 = source.contentMd5 ?? (await sourceIdentity(this.workspaceRoot, source)).contentMd5;
    const container = this.cachePath(contentMd5);
    if (revisions.length === 0) {
      const existed = await this.remove(source);
      return { existed, removedRevisions: 0, retainedRevisions: [] };
    }
    await fs.chmod(container, 0o700);
    const retained: string[] = [];
    let removedRevisions = 0;
    for (const revision of revisions) {
      if (retainRevisionHashes.has(revision.bundleHash)) {
        retained.push(revision.bundleHash);
        continue;
      }
      await fs.chmod(revision.cachePath, 0o700);
      await fs.rm(revision.cachePath, { recursive: true, force: true });
      removedRevisions += 1;
    }
    await fs.rm(path.join(container, "active.json"), { force: true });
    await fs.rm(path.join(container, "manifest.json"), { force: true });
    await fs.rm(path.join(container, "bundle.json"), { force: true });
    if (retained.length === 0) await fs.rm(container, { recursive: true, force: true });
    return {
      existed: true,
      removedRevisions,
      retainedRevisions: retained.sort(),
    };
  }

  /** Restore a compiler checkpoint only. An archive never becomes a published Play revision here. */
  async restoreCompilerCheckpoint(source: SourceDocument, bundleHash: string): Promise<void> {
    const checkpoint = await this.loadRevision(source, bundleHash, { allowIncompatible: true });
    if (!checkpoint) throw new Error(`Compiler checkpoint not found: ${bundleHash}`);
    await this.materialize(checkpoint.bundle, true);
  }

  async activate(source: SourceDocument, bundleHash: string, options: { allowIncompatibleRollback?: boolean; minimumAdmissionTier?: AdmissionTier } = {}): Promise<PreparedCacheResult> {
    digestSchema.parse(bundleHash);
    const identity = await sourceIdentity(this.workspaceRoot, source);
    await this.ensureRevisionLayout(identity.contentMd5, false);
    const previous = await this.readCached(identity.contentMd5);
    const cached = await this.readCached(identity.contentMd5, bundleHash);
    if (!cached) throw new Error(`Prepared cache revision not found: ${identity.contentMd5}@${bundleHash}`);
    assertSourceIdentity(cached.bundle, identity);
    assertPlayableRevision(cached.bundle, options.minimumAdmissionTier);
    const pending = await new ProposalStore(this.workspaceRoot).list("pending", source.id);
    const registeredSource = await (await WorkspaceStore.create(this.workspaceRoot)).getSource(source.id);
    const pendingTitle = registeredSource?.pendingTitleProposal ? 1 : 0;
    const pendingCompilerMetadata = await pendingSourceCompilerMetadataCount(this.workspaceRoot, source.id);
    if (pending.length || pendingTitle || pendingCompilerMetadata) {
      throw new Error(`Cannot activate a prepared revision while ${pending.length + pendingTitle + pendingCompilerMetadata} source proposal(s) are pending.`);
    }
    const layoutIssue = await this.batchLayoutIssue(source, cached.bundle);
    if (layoutIssue && !options.allowIncompatibleRollback) throw new Error(layoutIssue);
    try {
      await this.materialize(cached.bundle, true);
    } catch (error) {
      if (!previous || previous.manifest.bundleHash === bundleHash) throw error;
      try {
        await this.materialize(previous.bundle, true);
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], `Prepared revision activation failed and workspace rollback to ${previous.manifest.bundleHash} also failed.`);
      }
      throw new Error(`Prepared revision activation failed; workspace refs were restored to ${previous.manifest.bundleHash}.`, { cause: error });
    }
    await this.writeActive(identity.contentMd5, bundleHash);
    return { status: "activated", contentMd5: identity.contentMd5, cachePath: cached.cachePath, bundleHash };
  }

  private async buildBundle(
    source: SourceDocument,
    identity: { contentMd5: string; contentSha256: string },
    options: {
      allowSemanticDebtForRollback?: boolean;
      lineage?: PreparedRevisionLineage;
    },
    onInvalidBaseline?: (error: Error) => void,
  ): Promise<PreparedNovelBundle> {
    const proposals = new ProposalStore(this.workspaceRoot);
    const pending = await proposals.list("pending", source.id);
    if (pending.length) throw new Error(`Cannot cache ${source.id}: ${pending.length} source proposal(s) are still pending.`);
    const pendingCompilerMetadata = await pendingSourceCompilerMetadataCount(this.workspaceRoot, source.id);
    if (pendingCompilerMetadata) throw new Error(`Cannot cache ${source.id}: ${pendingCompilerMetadata} source observation/resolution/accounting proposal(s) are still pending.`);
    // Refresh because the successful opening batch can replace the ingest
    // label with accepted model-derived title metadata while callers retain an
    // older SourceDocument snapshot.
    const currentSource = await (await WorkspaceStore.create(this.workspaceRoot)).getSource(source.id);
    if (!currentSource) throw new Error(`Cannot cache unregistered source ${source.id}.`);
    if (currentSource.pendingTitleProposal) {
      throw new Error(`Cannot cache ${source.id}: novel-title proposal ${currentSource.pendingTitleProposal.proposalId} is still pending.`);
    }
    // A source is finished when no pipeline scope is mid-run; its scopes identify the candidate.
    const pipelineStore = new PipelineStore(this.workspaceRoot, source.id);
    const pipelineRun = await pipelineStore.run();
    if (!pipelineRun) throw new Error(`Cannot cache ${source.id}: it has not been compiled by the pipeline; run compile-novel --source ${source.id}.`);
    const receipts = await pipelineStore.receipts();
    const running = receipts.filter((receipt) => receipt.status === "running");
    if (running.length) throw new Error(`Cannot cache ${source.id}: ${running.length} pipeline scope(s) are unfinished (${running.slice(0, 3).map((receipt) => receipt.id).join(", ")}).`);
    const candidateBatchIds = receipts.map((receipt) => receipt.id).sort();

    const canonical = new CanonicalModelStore(this.workspaceRoot);
    const actors = new ActorModelStore(this.workspaceRoot);
    const initialWorld = await new InitialWorldStore(this.workspaceRoot).get(source.id);
    if (!initialWorld || !initialWorld.evidence.some((reference) => reference.span.sourceId === source.id)) {
      throw new Error(`Cannot cache ${source.id}: an evidence-backed initial world for this source is required.`);
    }
    assertEvidenceExclusiveToSource(initialWorld.evidence, source.id, "Prepared initial world");
    const fromSource = <T extends { id?: string; actorId?: string; evidence: readonly EvidenceRef[] }>(items: readonly T[]) =>
      items.filter((item) => {
        const matches = item.evidence.some((reference) => reference.span.sourceId === source.id);
        if (matches) assertEvidenceExclusiveToSource(item.evidence, source.id, `Prepared artifact ${item.id ?? item.actorId ?? "unknown"}`);
        return matches;
      });
    const [entities, propositions, attributions, claims, events, eventParticipations, eventRelations, spatialRelations, sceneOccurrences, eventFrames, actionSchemas, eventExecutions, actionConstraints, normTemplates, processTemplates, rules, goals, models, possibilities] = await Promise.all([
      canonical.listEntities(),
      canonical.listPropositions(),
      canonical.listAttributions(),
      canonical.listClaims(),
      canonical.listEvents(),
      canonical.listEventParticipations(),
      canonical.listEventRelations(),
      canonical.listSpatialRelations(),
      canonical.listSceneOccurrences(),
      canonical.listEventFrames(),
      canonical.listActionSchemas(),
      canonical.listEventExecutions(),
      canonical.listActionConstraints(),
      canonical.listNormTemplates(),
      canonical.listProcessTemplates(),
      canonical.listRules(),
      actors.listGoals(),
      actors.listModels(),
      new PossibilityTemplateStore(this.workspaceRoot).list(),
    ]);
    const chapterSplitPlan = await new ChapterSplitPlanStore(this.workspaceRoot).read(source.id);
    const preparedCanonical = preparedCanonicalSchema.parse({
      entities: fromSource(entities),
      propositions: fromSource(propositions),
      attributions: fromSource(attributions),
      claims: fromSource(claims),
      events: fromSource(events),
      eventParticipations: fromSource(eventParticipations),
      eventRelations: fromSource(eventRelations),
      spatialRelations: fromSource(spatialRelations),
      sceneOccurrences: fromSource(sceneOccurrences),
      eventFrames: fromSource(eventFrames),
      semanticEffects: fromSource(await canonical.listSemanticEffects()),
      perceptionObservations: fromSource(await canonical.listPerceptionObservations()),
      acquisitions: fromSource(await canonical.listAcquisitions()),
      utteranceExpressions: fromSource(await canonical.listUtteranceExpressions()),
      eventExecutions: fromSource(eventExecutions),
      actionSchemas: actionSchemas.filter((schema) => schema.induction.kind === "domain-module")
        .concat(fromSource(actionSchemas.filter((schema) => schema.induction.kind !== "domain-module"))),
      actionConstraints: actionConstraints.filter((constraint) => constraint.induction.kind === "domain-module")
        .concat(fromSource(actionConstraints.filter((constraint) => constraint.induction.kind !== "domain-module"))),
      normTemplates: normTemplates.filter((template) => template.induction.kind === "domain-module")
        .concat(fromSource(normTemplates.filter((template) => template.induction.kind !== "domain-module"))),
      processTemplates: processTemplates.filter((template) => template.induction.kind === "domain-module")
        .concat(fromSource(processTemplates.filter((template) => template.induction.kind !== "domain-module"))),
      rules: fromSource(rules),
      initialWorld,
      goals: fromSource(goals),
      models: fromSource(models),
      possibilities: fromSource(possibilities),
    });
    const structure = await new SourceStructureStore(this.workspaceRoot).read(source.id);
    if (!structure || structure.sourceSha256 !== source.contentSha256) {
      throw new Error(`Cannot cache ${source.id}: source structure is missing or stale.`);
    }
    const sourceBytes = await readSourceMaterial(this.workspaceRoot, source);
    const limit = pipelineRun.limit;
    const compiledThroughByte = limit < sourceBytes.length ? limit : undefined;
    const reading = readingBytes(sourceBytes.subarray(0, limit), structure.publication);
    const exactEvidence = new EvidenceAssertionStore(this.workspaceRoot);
    const evidenceBindings: EvidenceAssertionBindingSnapshot[] = [];
    for (const artifact of preparedArtifactDescriptors(preparedCanonical)) {
      const binding = await exactEvidence.bindingForArtifact(artifact.kind, artifact.id, artifact.kind === "initial-world" ? contentHash(artifact.payload) : undefined);
      if (!binding) continue;
      const artifactHash = contentHash(artifact.payload);
      if (binding.artifactHash !== artifactHash) {
        throw new Error(`Cannot cache ${source.id}: exact-evidence binding ${artifact.kind}/${artifact.id} is stale.`);
      }
      evidenceBindings.push(evidenceAssertionBindingSnapshotSchema.parse({
        artifactKind: artifact.kind,
        artifactId: artifact.id,
        artifactHash,
        assertions: binding.assertions,
      }));
    }
    const [annotations, entityResolutions, eventResolutions, accounting] = await Promise.all([
      new SourceAnnotationStore(this.workspaceRoot).list(source.id),
      new EntityResolutionStore(this.workspaceRoot).list(source.id),
      new EventResolutionStore(this.workspaceRoot).list(source.id),
      new SourceAccountingStore(this.workspaceRoot).read(source.id),
    ]);
    void accounting;
    const currentAccounting = (await loadPipelineView(this.workspaceRoot, source.id)).accounting;
    const bundle = preparedNovelBundleSchema.parse({
      version: 5,
      source: {
        id: source.id,
        ...identity,
        ...(compiledThroughByte !== undefined ? { compiledThroughByte } : {}),
        ...(currentSource.titleInference ? { titleInference: currentSource.titleInference } : {}),
      },
      segmenterVersion: SEGMENTER_VERSION,
      compilerFingerprint: currentCompilerFingerprint(),
      ...(options.lineage ? { lineage: options.lineage } : {}),
      ...(chapterSplitPlan ? { chapterSplitPlan } : {}),
      // Boundary calibrations are transient, model-requested workflow checks.
      // Their accepted artifacts are already captured below. Structure discovery
      // is deterministic workflow provenance and is retained with its validated
      // plan so a prepared revision reproduces the same author-chapter layout.
      batchIds: candidateBatchIds,
      canonical: {
        ...preparedCanonical,
        timeline: buildCanonTimeline({
          compiledThroughByte,
          sourceId: source.id,
          events: preparedCanonical.events,
          relations: preparedCanonical.eventRelations,
          eventResolutions,
          annotations,
          structure,
        }),
        voiceIndex: buildVoiceIndex({
          sourceId: source.id, annotations, entityResolutions, entities: preparedCanonical.entities,
          lexical: { cues: buildLexicalInventory({ source: reading, entities: preparedCanonical.entities, annotations, entityResolutions }).cues, source: reading },
        }),
      },
      compilerSnapshot: {
        evidenceBindings: evidenceBindings.sort((left, right) =>
          left.artifactKind.localeCompare(right.artifactKind) || left.artifactId.localeCompare(right.artifactId)),
        structure,
        annotations,
        entityResolutions,
        eventResolutions,
        accounting: currentAccounting,
        lifeReviews: await pipelineStore.lifeReviews(limit),
        roleRoster: await pipelineRoleRoster(this.workspaceRoot, source, structure, preparedCanonical.entities, annotations, entityResolutions),
      },
    });
    await this.assertTitleInferenceEvidence(bundle);
    assertPreparedBundleSourceScope(bundle);
    await assertPreparedCompilerSnapshotEvidence(this.workspaceRoot, bundle);
    await assertPreparedInitialWorldEvidence(this.workspaceRoot, bundle);
    await assertPreparedCharacterEvidence(this.workspaceRoot, bundle);
    await assertPreparedSpatialEvidence(this.workspaceRoot, bundle);
    await assertPreparedWorldRuleEvidence(this.workspaceRoot, bundle);
    try { assertSelfContainedBaseline(bundle, canonical); }
    catch (error) {
      if (!onInvalidBaseline || !(error instanceof Error)) throw error;
      onInvalidBaseline(error);
    }
    return bundle;
  }

  private async assertWorkspaceCanMaterialize(bundle: PreparedNovelBundle): Promise<{ compatible: boolean; empty: boolean; reason?: string }> {
    const proposals = new ProposalStore(this.workspaceRoot);
    const branches = new BranchStore(this.workspaceRoot);
    const workspace = await WorkspaceStore.create(this.workspaceRoot);
    const [pending, branchIds, source] = await Promise.all([
      proposals.list("pending"),
      branches.listIds(),
      workspace.getSource(bundle.source.id),
    ]);
    const pendingTitle = source?.pendingTitleProposal ? 1 : 0;
    const pendingCompilerMetadata = await pendingSourceCompilerMetadataCount(this.workspaceRoot, bundle.source.id);
    if (pending.length || pendingTitle || pendingCompilerMetadata || branchIds.length) {
      return {
        compatible: false,
        empty: false,
        reason: `Workspace has ${pending.length + pendingTitle + pendingCompilerMetadata} pending proposal(s) and ${branchIds.length} branch(es); cached baselines are restored only before local world evolution starts.`,
      };
    }
    const current = await currentCanonical(this.workspaceRoot, bundle.source.id);
    const expected = bundle.canonical;
    const groups = [
      ["entity", current.entities, expected.entities, (item: { id: string }) => item.id],
      ["proposition", current.propositions, expected.propositions, (item: { id: string }) => item.id],
      ["attribution", current.attributions, expected.attributions, (item: { id: string }) => item.id],
      ["claim", current.claims, expected.claims, (item: { id: string }) => item.id],
      ["event", current.events, expected.events, (item: { id: string }) => item.id],
      ["event participation", current.eventParticipations, expected.eventParticipations, (item: { id: string }) => item.id],
      ["event relation", current.eventRelations, expected.eventRelations, (item: { id: string }) => item.id],
      ["spatial relation", current.spatialRelations, expected.spatialRelations, (item: { id: string }) => item.id],
      ["scene occurrence", current.sceneOccurrences, expected.sceneOccurrences, (item: { id: string }) => item.id],
      ["event frame", current.eventFrames, expected.eventFrames, (item: { id: string }) => item.id],
      ["semantic effect", current.semanticEffects, expected.semanticEffects, (item: { id: string }) => item.id],
      ["perception observation", current.perceptionObservations, expected.perceptionObservations, (item: { id: string }) => item.id],
      ["acquisition", current.acquisitions, expected.acquisitions, (item: { id: string }) => item.id],
      ["utterance expression", current.utteranceExpressions, expected.utteranceExpressions, (item: { id: string }) => item.id],
      ["action schema", current.actionSchemas, expected.actionSchemas, (item: { id: string }) => item.id],
      ["event execution", current.eventExecutions, expected.eventExecutions, (item: { id: string }) => item.id],
      ["rule", current.rules, expected.rules, (item: { id: string }) => item.id],
      ["goal", current.goals, expected.goals, (item: { id: string }) => item.id],
      ["model", current.models, expected.models, (item: { actorId: string }) => item.actorId],
      ["possibility", current.possibilities, expected.possibilities, (item: { id: string }) => item.id],
    ] as const;
    for (const [label, actual, target, key] of groups) {
      const expectedById = new Map(target.map((item) => [key(item as never), item]));
      for (const item of actual) {
        const id = key(item as never);
        const cached = expectedById.get(id);
        if (!cached || canonicalJson(cached) !== canonicalJson(item)) {
          return { compatible: false, empty: false, reason: `Workspace ${label} '${id}' differs from the active prepared revision.` };
        }
      }
    }
    if (current.initialWorld && canonicalJson(current.initialWorld) !== canonicalJson(expected.initialWorld)) {
      return { compatible: false, empty: false, reason: "Workspace initial world differs from the active prepared revision." };
    }
    const canonicalEmpty = !current.initialWorld && groups.every(([, actual]) => actual.length === 0);
    const snapshot = await this.readCompilerSnapshot(bundle);
    const compilerEmpty = snapshot.annotations.length === 0
      && snapshot.entityResolutions.length === 0
      && snapshot.eventResolutions.length === 0
      && snapshot.evidenceBindings.length === 0
      && snapshot.accounting === null;
    if ((!canonicalEmpty || !compilerEmpty)
      && canonicalJson(snapshot) !== canonicalJson(bundle.compilerSnapshot)) {
      return {
        compatible: false,
        empty: false,
        reason: "Workspace compiler evidence/observation state differs from the active prepared revision.",
      };
    }
    return { compatible: true, empty: canonicalEmpty && compilerEmpty };
  }

  private async freshnessIssue(bundle: PreparedNovelBundle): Promise<string | null> {
    const pending = await new ProposalStore(this.workspaceRoot).list("pending", bundle.source.id);
    if (pending.length) return `${pending.length} source proposal(s) are pending`;
    const pendingCompilerMetadata = await pendingSourceCompilerMetadataCount(this.workspaceRoot, bundle.source.id);
    if (pendingCompilerMetadata) return `${pendingCompilerMetadata} source observation/resolution/accounting proposal(s) are pending`;
    const source = await (await WorkspaceStore.create(this.workspaceRoot)).getSource(bundle.source.id);
    if (source?.pendingTitleProposal) return "a novel-title proposal is pending";
    if (canonicalJson(source?.titleInference ?? null) !== canonicalJson(bundle.source.titleInference ?? null)) {
      return "novel-title inference differs";
    }
    const current = await currentCanonical(this.workspaceRoot, bundle.source.id);
    const fromSource = <T extends { id?: string; actorId?: string; evidence: readonly EvidenceRef[] }>(items: readonly T[]) =>
      items.filter((item) => {
        const matches = item.evidence.some((reference) => reference.span.sourceId === bundle.source.id);
        if (matches) assertEvidenceExclusiveToSource(item.evidence, bundle.source.id, `Prepared-cache artifact ${item.id ?? item.actorId ?? "unknown"}`);
        return matches;
      });
    const groups = [
      ["entities", fromSource(current.entities), bundle.canonical.entities, (item: { id: string }) => item.id],
      ["propositions", fromSource(current.propositions), bundle.canonical.propositions, (item: { id: string }) => item.id],
      ["attributions", fromSource(current.attributions), bundle.canonical.attributions, (item: { id: string }) => item.id],
      ["claims", fromSource(current.claims), bundle.canonical.claims, (item: { id: string }) => item.id],
      ["events", fromSource(current.events), bundle.canonical.events, (item: { id: string }) => item.id],
      ["event participations", fromSource(current.eventParticipations), bundle.canonical.eventParticipations, (item: { id: string }) => item.id],
      ["event relations", fromSource(current.eventRelations), bundle.canonical.eventRelations, (item: { id: string }) => item.id],
      ["spatial relations", fromSource(current.spatialRelations), bundle.canonical.spatialRelations, (item: { id: string }) => item.id],
      ["scene occurrences", fromSource(current.sceneOccurrences), bundle.canonical.sceneOccurrences, (item: { id: string }) => item.id],
      ["event frames", fromSource(current.eventFrames), bundle.canonical.eventFrames, (item: { id: string }) => item.id],
      ["semantic effects", fromSource(current.semanticEffects), bundle.canonical.semanticEffects ?? [], (item: { id: string }) => item.id],
      ["perception observations", fromSource(current.perceptionObservations), bundle.canonical.perceptionObservations ?? [], (item: { id: string }) => item.id],
      ["acquisitions", fromSource(current.acquisitions), bundle.canonical.acquisitions ?? [], (item: { id: string }) => item.id],
      ["utterance expressions", fromSource(current.utteranceExpressions), bundle.canonical.utteranceExpressions ?? [], (item: { id: string }) => item.id],
      ["event executions", current.eventExecutions.filter((binding) => binding.evidence.some((reference) => reference.span.sourceId === bundle.source.id)), bundle.canonical.eventExecutions, (item: { id: string }) => item.id],
      ["action schemas", current.actionSchemas.filter((schema) => schema.induction.kind === "domain-module" || schema.evidence.some((reference) => reference.span.sourceId === bundle.source.id)), bundle.canonical.actionSchemas, (item: { id: string }) => item.id],
      ["action constraints", current.actionConstraints.filter((constraint) => constraint.induction.kind === "domain-module" || constraint.evidence.some((reference) => reference.span.sourceId === bundle.source.id)), bundle.canonical.actionConstraints, (item: { id: string }) => item.id],
      ["norm templates", current.normTemplates.filter((template) => template.induction.kind === "domain-module" || template.evidence.some((reference) => reference.span.sourceId === bundle.source.id)), bundle.canonical.normTemplates, (item: { id: string }) => item.id],
      ["process templates", current.processTemplates.filter((template) => template.induction.kind === "domain-module" || template.evidence.some((reference) => reference.span.sourceId === bundle.source.id)), bundle.canonical.processTemplates, (item: { id: string }) => item.id],
      ["rules", fromSource(current.rules), bundle.canonical.rules, (item: { id: string }) => item.id],
      ["goals", fromSource(current.goals), bundle.canonical.goals, (item: { id: string }) => item.id],
      ["models", fromSource(current.models), bundle.canonical.models, (item: { actorId: string }) => item.actorId],
      ["possibilities", fromSource(current.possibilities), bundle.canonical.possibilities, (item: { id: string }) => item.id],
    ] as const;
    const currentInitialForSource = current.initialWorld?.evidence.some((reference) =>
      reference.span.sourceId === bundle.source.id)
      ? current.initialWorld
      : null;
    if (currentInitialForSource) {
      assertEvidenceExclusiveToSource(currentInitialForSource.evidence, bundle.source.id, "Prepared-cache current initial world");
    }
    // A shared workspace may contain only another novel's material. In that
    // case the active immutable bundle is the source of truth for this new
    // branch, not a "missing" local copy that should be diagnosed as stale.
    // Once any accepted artifact for this source is present, however, require
    // the complete source-scoped snapshot to match so newer partial revisions
    // cannot be silently ignored.
    const currentCompilerSnapshot = await this.readCompilerSnapshot(bundle);
    const hasCompilerMaterialized = Boolean(
      currentCompilerSnapshot.annotations.length
      || currentCompilerSnapshot.entityResolutions.length
      || currentCompilerSnapshot.eventResolutions.length
      || currentCompilerSnapshot.evidenceBindings.length
      || currentCompilerSnapshot.accounting
      || currentCompilerSnapshot.roleRoster
    );
    const hasMaterializedSource = groups.some(([, actual]) => actual.length > 0)
      || Boolean(currentInitialForSource)
      || hasCompilerMaterialized;
    if (!hasMaterializedSource) return null;
    for (const [label, actual, expected, idOf] of groups) {
      const normalize = (items: readonly unknown[]) => [...items]
        .sort((left, right) => idOf(left as never).localeCompare(idOf(right as never)))
        .map((item) => canonicalJson(item));
      if (canonicalJson(normalize(actual)) !== canonicalJson(normalize(expected))) return `${label} differ`;
    }
    if (!currentInitialForSource || canonicalJson(currentInitialForSource) !== canonicalJson(bundle.canonical.initialWorld)) {
      return "initial world differs";
    }
    if (canonicalJson(currentCompilerSnapshot) !== canonicalJson(bundle.compilerSnapshot)) {
      return "source observations, identity resolutions, accounting, or exact evidence bindings differ";
    }
    return null;
  }

  private async readCompilerSnapshot(bundle: PreparedNovelBundle): Promise<{
    evidenceBindings: EvidenceAssertionBindingSnapshot[];
    structure: Awaited<ReturnType<SourceStructureStore["read"]>>;
    annotations: Awaited<ReturnType<SourceAnnotationStore["list"]>>;
    entityResolutions: Awaited<ReturnType<EntityResolutionStore["list"]>>;
    eventResolutions: Awaited<ReturnType<EventResolutionStore["list"]>>;
    accounting: Awaited<ReturnType<SourceAccountingStore["read"]>>;
    roleRoster: Awaited<ReturnType<RoleRosterStore["read"]>>;
  }> {
    const sourceId = bundle.source.id;
    const exactEvidence = new EvidenceAssertionStore(this.workspaceRoot);
    const evidenceBindings: EvidenceAssertionBindingSnapshot[] = [];
    for (const artifact of preparedArtifactDescriptors(bundle.canonical)) {
      const binding = await exactEvidence.bindingForArtifact(artifact.kind, artifact.id, artifact.kind === "initial-world" ? contentHash(artifact.payload) : undefined);
      if (!binding) continue;
      evidenceBindings.push(evidenceAssertionBindingSnapshotSchema.parse({
        artifactKind: artifact.kind,
        artifactId: artifact.id,
        artifactHash: binding.artifactHash,
        assertions: binding.assertions,
      }));
    }
    const [structure, annotations, entityResolutions, eventResolutions, accounting] = await Promise.all([
      new SourceStructureStore(this.workspaceRoot).read(sourceId),
      new SourceAnnotationStore(this.workspaceRoot).list(sourceId),
      new EntityResolutionStore(this.workspaceRoot).list(sourceId),
      new EventResolutionStore(this.workspaceRoot).list(sourceId),
      new SourceAccountingStore(this.workspaceRoot).read(sourceId),
    ]);
    void accounting;
    // Accounting is host-derived from the pipeline view (annotation coverage plus explicit unit dispositions).
    const currentAccounting = structure ? (await loadPipelineView(this.workspaceRoot, sourceId)).accounting : null;
    return {
      evidenceBindings: evidenceBindings.sort((left, right) =>
        left.artifactKind.localeCompare(right.artifactKind) || left.artifactId.localeCompare(right.artifactId)),
      structure,
      annotations,
      entityResolutions,
      eventResolutions,
      accounting: currentAccounting,
      roleRoster: await new RoleRosterStore(this.workspaceRoot).read(sourceId),
    };
  }

  private async materialize(bundle: PreparedNovelBundle, exact: boolean): Promise<void> {
    const sourceId = bundle.source.id;
    const workspace = await WorkspaceStore.create(this.workspaceRoot);
    await assertPreparedCompilerSnapshotEvidence(this.workspaceRoot, bundle);
    await assertPreparedInitialWorldEvidence(this.workspaceRoot, bundle);
    if (bundle.source.titleInference) {
      await this.assertTitleInferenceEvidence(bundle);
    }
    await workspace.replaceSourceTitleInference(sourceId, bundle.source.titleInference ?? null);
    const canonical = new CanonicalModelStore(this.workspaceRoot);
    const actors = new ActorModelStore(this.workspaceRoot);
    const possibilities = new PossibilityTemplateStore(this.workspaceRoot);
    const currentBefore = await currentCanonical(this.workspaceRoot, bundle.source.id);
    if (exact) {
      const current = currentBefore!;
      const removeMissing = async <T extends { evidence: readonly { span: { sourceId: string } }[] }>(
        items: readonly T[],
        expectedIds: ReadonlySet<string>,
        idOf: (item: T) => string,
        remove: (id: string) => Promise<void>,
      ) => {
        for (const item of items) {
          const id = idOf(item);
          if (!expectedIds.has(id) && belongsExclusivelyToSource(item, sourceId)) await remove(id);
        }
      };
      await removeMissing(current.entities, new Set(bundle.canonical.entities.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("entities", id));
      await removeMissing(current.propositions, new Set(bundle.canonical.propositions.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("propositions", id));
      await removeMissing(current.attributions, new Set(bundle.canonical.attributions.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("attributions", id));
      await removeMissing(current.claims, new Set(bundle.canonical.claims.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("claims", id));
      await removeMissing(current.events, new Set(bundle.canonical.events.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("events", id));
      await removeMissing(current.eventParticipations, new Set(bundle.canonical.eventParticipations.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("event-participations", id));
      await removeMissing(current.eventRelations, new Set(bundle.canonical.eventRelations.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("event-relations", id));
      await removeMissing(current.spatialRelations, new Set(bundle.canonical.spatialRelations.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("spatial-relations", id));
      await removeMissing(current.sceneOccurrences, new Set(bundle.canonical.sceneOccurrences.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("scene-occurrences", id));
      await removeMissing(current.eventFrames, new Set(bundle.canonical.eventFrames.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("event-frames", id));
      await removeMissing(current.semanticEffects, new Set((bundle.canonical.semanticEffects ?? []).map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("semantic-effects", id));
      await removeMissing(current.perceptionObservations, new Set((bundle.canonical.perceptionObservations ?? []).map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("perception-observations", id));
      await removeMissing(current.acquisitions, new Set((bundle.canonical.acquisitions ?? []).map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("acquisitions", id));
      await removeMissing(current.utteranceExpressions, new Set((bundle.canonical.utteranceExpressions ?? []).map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("utterance-expressions", id));
      await removeMissing(current.eventExecutions, new Set(bundle.canonical.eventExecutions.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("event-executions", id));
      await removeMissing(current.actionSchemas, new Set(bundle.canonical.actionSchemas.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("action-schemas", id));
      await removeMissing(current.actionConstraints, new Set(bundle.canonical.actionConstraints.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("action-constraints", id));
      await removeMissing(current.normTemplates, new Set(bundle.canonical.normTemplates.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("norm-templates", id));
      await removeMissing(current.processTemplates, new Set(bundle.canonical.processTemplates.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("process-templates", id));
      await removeMissing(current.rules, new Set(bundle.canonical.rules.map((item) => item.id)), (item) => item.id, (id) => canonical.removeCurrent("rules", id));
      await removeMissing(current.goals, new Set(bundle.canonical.goals.map((item) => item.id)), (item) => item.id, (id) => actors.removeGoal(id));
      await removeMissing(current.models, new Set(bundle.canonical.models.map((item) => item.actorId)), (item) => item.actorId, (id) => actors.removeModel(id));
      await removeMissing(current.possibilities, new Set(bundle.canonical.possibilities.map((item) => item.id)), (item) => item.id, (id) => possibilities.remove(id));
    }
    for (const entity of bundle.canonical.entities) await canonical.putEntity(entity);
    for (const proposition of bundle.canonical.propositions) await canonical.putProposition(proposition);
    for (const attribution of bundle.canonical.attributions) await canonical.putAttribution(attribution);
    for (const claim of bundle.canonical.claims) await canonical.putClaim(claim);
    for (const rule of bundle.canonical.rules) await canonical.putRule(rule);
    for (const event of bundle.canonical.events) await canonical.putEvent(event);
    for (const participation of bundle.canonical.eventParticipations) await canonical.putEventParticipation(participation);
    for (const relation of bundle.canonical.eventRelations) await canonical.putEventRelation(relation);
    for (const relation of bundle.canonical.spatialRelations) await canonical.putSpatialRelation(relation);
    for (const scene of bundle.canonical.sceneOccurrences) await canonical.putSceneOccurrence(scene);
    for (const frame of bundle.canonical.eventFrames) await canonical.putEventFrame(frame);
    for (const frame of bundle.canonical.semanticEffects ?? []) await canonical.putSemanticEffect(frame);
    for (const frame of bundle.canonical.perceptionObservations ?? []) await canonical.putPerceptionObservation(frame);
    for (const frame of bundle.canonical.acquisitions ?? []) await canonical.putAcquisition(frame);
    for (const frame of bundle.canonical.utteranceExpressions ?? []) await canonical.putUtteranceExpression(frame);
    for (const binding of bundle.canonical.eventExecutions) await canonical.putEventExecution(binding);
    for (const schema of bundle.canonical.actionSchemas) await canonical.putActionSchema(schema);
    for (const constraint of bundle.canonical.actionConstraints) await canonical.putActionConstraint(constraint);
    for (const template of bundle.canonical.normTemplates) await canonical.putNormTemplate(template);
    for (const template of bundle.canonical.processTemplates) await canonical.putProcessTemplate(template);
    await new InitialWorldStore(this.workspaceRoot).put(bundle.canonical.initialWorld);
    for (const goal of bundle.canonical.goals) await actors.putGoal(goal);
    for (const model of bundle.canonical.models) await actors.putModel(model);
    for (const possibility of bundle.canonical.possibilities) await possibilities.put(possibility);
    const snapshot = bundle.compilerSnapshot;
    await new SourceStructureStore(this.workspaceRoot).write(snapshot.structure);
    await new SourceAnnotationStore(this.workspaceRoot).replaceCurrent(sourceId, snapshot.annotations);
    await new EntityResolutionStore(this.workspaceRoot).replaceCurrent(sourceId, snapshot.entityResolutions);
    await new EventResolutionStore(this.workspaceRoot).replaceCurrent(sourceId, snapshot.eventResolutions);
    await new SourceAccountingStore(this.workspaceRoot).replaceCurrent(sourceId, snapshot.accounting);
    await new RoleRosterStore(this.workspaceRoot).replaceCurrent(sourceId, snapshot.roleRoster);
    const exactEvidence = new EvidenceAssertionStore(this.workspaceRoot);
    const currentDescriptors = preparedArtifactDescriptors(currentBefore)
      .filter((artifact) => artifactBelongsToSource(artifact.payload, sourceId));
    const bindingKeys = new Map([
      ...currentDescriptors.map((artifact) => [`${artifact.kind}/${artifact.id}`, artifact] as const),
      ...preparedArtifactDescriptors(bundle.canonical).map((artifact) => [`${artifact.kind}/${artifact.id}`, artifact] as const),
    ]);
    for (const artifact of bindingKeys.values()) {
      await exactEvidence.removeForArtifact(artifact.kind, artifact.id, artifact.kind === "initial-world" ? contentHash(artifact.payload) : undefined);
    }
    await exactEvidence.restoreBindings(snapshot.evidenceBindings);
    const chapterSplits = new ChapterSplitPlanStore(this.workspaceRoot);
    if (bundle.chapterSplitPlan) await chapterSplits.write(bundle.chapterSplitPlan);
    else await chapterSplits.remove(sourceId);
    // Boundary calibration requests are transient workflow state and are
    // intentionally absent from prepared bundles. Leaving an old request in
    // place while restoring only the bundle's stable batch IDs manufactures
    // an unfinished batch that never belonged to the restored revision.
    await new BoundaryCalibrationStore(this.workspaceRoot).reset(sourceId);
    const source = await workspace.getSource(sourceId);
    if (!source) throw new Error(`Prepared revision source is not registered: ${sourceId}`);
    // Restoring a partial revision must not promote it to a whole-book reading.
    const pipelineStore = new PipelineStore(this.workspaceRoot, sourceId);
    const limit = bundle.source.compiledThroughByte ?? source.bytes;
    for (const review of snapshot.lifeReviews ?? []) await pipelineStore.writeLifeReview(review);
    if ((await pipelineStore.run())?.limit !== limit) {
      const now = new Date().toISOString();
      await pipelineStore.writeRun({ version: 1, sourceId, limit, startedAt: now, updatedAt: now });
    }
  }

  private async assertTitleInferenceEvidence(bundle: PreparedNovelBundle): Promise<void> {
    const inference = bundle.source.titleInference;
    if (!inference) return;
    const verification = await new EvidenceVerifier(this.workspaceRoot).inspect(inference.evidence);
    if (!verification.valid || verification.excerpt === undefined) {
      throw new Error(
        `Prepared revision novel-title evidence is invalid: ${verification.issues.map((issue) => `${issue.code}: ${issue.message}`).join("; ")}`,
      );
    }
    if (!inferredTitleOccursInEvidence(inference.title, verification.excerpt)) {
      throw new Error("Prepared revision novel title does not occur in its verified source evidence.");
    }
  }

  private async batchLayoutIssue(source: SourceDocument, bundle: PreparedNovelBundle): Promise<string | null> {
    if (canonicalJson(bundle.compilerFingerprint) !== canonicalJson(currentCompilerFingerprint())) {
      return `Cached world was compiled by an incompatible semantic pipeline; reparse is required (cache=${bundle.compilerFingerprint?.pipelineVersion ?? "legacy"}, current=${COMPILER_PIPELINE_VERSION}).`;
    }
    void source;
    if (bundle.segmenterVersion === SEGMENTER_VERSION) return null;
    return `Cached revision uses a different segmenter layout (cache=${bundle.segmenterVersion}, current=${SEGMENTER_VERSION}).`;
  }

  private async ensureRevisionLayout(contentMd5: string, create = true): Promise<void> {
    const container = this.cachePath(contentMd5);
    if (create) {
      await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
      await fs.mkdir(container, { recursive: true, mode: 0o700 });
    } else {
      try { await fs.access(container); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    }
    await fs.chmod(container, 0o700);
    if (create) await fs.mkdir(path.join(container, "revisions"), { recursive: true, mode: 0o700 });
  }

  private async readCached(contentMd5: string, requestedHash?: string): Promise<{
    manifest: z.infer<typeof preparedNovelManifestSchema>;
    bundle: PreparedNovelBundle;
    rawBundle: unknown;
    cachePath: string;
  } | null> {
    if (requestedHash) return this.readDirectory(contentMd5, this.revisionPath(contentMd5, requestedHash));
    const active = await this.readActive(contentMd5);
    if (active) {
      const cached = await this.readDirectory(contentMd5, this.revisionPath(contentMd5, active.bundleHash));
      if (!cached) throw new Error(`Prepared cache active revision is missing: ${contentMd5}@${active.bundleHash}`);
      return cached;
    }
    return null;
  }

  private async readDirectory(contentMd5: string, directory: string): Promise<{
    manifest: z.infer<typeof preparedNovelManifestSchema>;
    bundle: PreparedNovelBundle;
    rawBundle: unknown;
    cachePath: string;
  } | null> {
    try {
      const [manifestRaw, bundleRaw] = await Promise.all([
        fs.readFile(path.join(directory, "manifest.json"), "utf8"),
        fs.readFile(path.join(directory, "bundle.json"), "utf8"),
      ]);
      const manifest = preparedNovelManifestSchema.parse(JSON.parse(manifestRaw));
      const rawBundle: unknown = JSON.parse(bundleRaw);
      if (contentHash(rawBundle) !== manifest.bundleHash) throw new Error(`Prepared cache bundle hash mismatch: ${directory}`);
      const bundle = preparedNovelBundleSchema.parse(rawBundle);
      assertPreparedBundleSourceScope(bundle);
      if (manifest.contentMd5 !== contentMd5 || bundle.source.contentMd5 !== contentMd5) throw new Error(`Prepared cache path/digest mismatch: ${directory}`);
      if (
        manifest.contentSha256 !== bundle.source.contentSha256
        || manifest.sourceId !== bundle.source.id
        || bundle.source.id !== bundle.source.contentSha256.slice(0, 20)
      ) throw new Error(`Prepared cache source identity mismatch: ${directory}`);
      return { manifest, bundle, rawBundle, cachePath: directory };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async readActive(contentMd5: string): Promise<z.infer<typeof preparedNovelActiveRefSchema> | null> {
    try {
      const value = preparedNovelActiveRefSchema.parse(JSON.parse(await fs.readFile(path.join(this.cachePath(contentMd5), "active.json"), "utf8")));
      if (value.contentMd5 !== contentMd5) throw new Error(`Prepared cache active ref/path mismatch: ${contentMd5}`);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async writeActive(contentMd5: string, bundleHash: string): Promise<void> {
    const filePath = path.join(this.cachePath(contentMd5), "active.json");
    const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await fs.writeFile(temporary, `${canonicalJson(preparedNovelActiveRefSchema.parse({ version: 1, contentMd5, bundleHash, updatedAt: new Date().toISOString() }))}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, filePath);
  }

  private cachePath(contentMd5: string): string {
    return path.join(this.root, md5Schema.parse(contentMd5));
  }

  private revisionPath(contentMd5: string, bundleHash: string): string {
    return path.join(this.cachePath(contentMd5), "revisions", digestSchema.parse(bundleHash));
  }
}


export function currentCompilerFingerprint(): NonNullable<PreparedNovelBundle["compilerFingerprint"]> {
  return {
    pipelineVersion: COMPILER_PIPELINE_VERSION,
    promptVersion: COMPILER_PROMPT_VERSION,
    engineVersion: WORLD_ENGINE_VERSION,
    stateSchemaHash: contentHash(DEFAULT_STATE_FIELDS),
  };
}

function belongsExclusivelyToSource(
  item: { evidence: readonly { span: { sourceId: string } }[] },
  sourceId: string,
): boolean {
  return item.evidence.length > 0 && item.evidence.every((reference) => reference.span.sourceId === sourceId);
}

type PreparedCanonical = z.infer<typeof preparedCanonicalSchema>;

function preparedArtifactDescriptors(canonical: {
  entities: PreparedCanonical["entities"];
  propositions: PreparedCanonical["propositions"];
  attributions: PreparedCanonical["attributions"];
  claims: PreparedCanonical["claims"];
  events: PreparedCanonical["events"];
  eventParticipations: PreparedCanonical["eventParticipations"];
  eventRelations: PreparedCanonical["eventRelations"];
  spatialRelations: PreparedCanonical["spatialRelations"];
  sceneOccurrences: PreparedCanonical["sceneOccurrences"];
  eventFrames: PreparedCanonical["eventFrames"];
  semanticEffects: PreparedCanonical["semanticEffects"];
  perceptionObservations: PreparedCanonical["perceptionObservations"];
  acquisitions: PreparedCanonical["acquisitions"];
  utteranceExpressions: PreparedCanonical["utteranceExpressions"];
  actionSchemas: PreparedCanonical["actionSchemas"];
  eventExecutions: PreparedCanonical["eventExecutions"];
  actionConstraints: PreparedCanonical["actionConstraints"];
  normTemplates: PreparedCanonical["normTemplates"];
  processTemplates: PreparedCanonical["processTemplates"];
  rules: PreparedCanonical["rules"];
  initialWorld: PreparedCanonical["initialWorld"] | null;
  goals: PreparedCanonical["goals"];
  models: PreparedCanonical["models"];
  possibilities: PreparedCanonical["possibilities"];
}): Array<{ kind: string; id: string; payload: unknown }> {
  return [
    ...canonical.entities.map((payload) => ({ kind: "entity", id: payload.id, payload })),
    ...canonical.propositions.map((payload) => ({ kind: "proposition", id: payload.id, payload })),
    ...canonical.attributions.map((payload) => ({ kind: "attribution", id: payload.id, payload })),
    ...canonical.claims.map((payload) => ({ kind: "claim", id: payload.id, payload })),
    ...canonical.events.map((payload) => ({ kind: "canonical-event", id: payload.id, payload })),
    ...canonical.eventParticipations.map((payload) => ({ kind: "event-participation", id: payload.id, payload })),
    ...canonical.eventRelations.map((payload) => ({ kind: "event-relation", id: payload.id, payload })),
    ...canonical.spatialRelations.map((payload) => ({ kind: "spatial-relation", id: payload.id, payload })),
    ...canonical.sceneOccurrences.map((payload) => ({ kind: "scene-occurrence", id: payload.id, payload })),
    ...canonical.eventFrames.map((payload) => ({ kind: "event-frame", id: payload.id, payload })),
    ...(canonical.semanticEffects ?? []).map((payload) => ({ kind: "semantic-effect", id: payload.id, payload })),
    ...(canonical.perceptionObservations ?? []).map((payload) => ({ kind: "perception-observation", id: payload.id, payload })),
    ...(canonical.acquisitions ?? []).map((payload) => ({ kind: "acquisition", id: payload.id, payload })),
    ...(canonical.utteranceExpressions ?? []).map((payload) => ({ kind: "utterance-expression", id: payload.id, payload })),
    ...canonical.eventExecutions.map((payload) => ({ kind: "event-execution", id: payload.id, payload })),
    ...canonical.actionSchemas.map((payload) => ({ kind: "action-schema", id: payload.id, payload })),
    ...canonical.actionConstraints.map((payload) => ({ kind: "action-constraint", id: payload.id, payload })),
    ...canonical.normTemplates.map((payload) => ({ kind: "norm-template", id: payload.id, payload })),
    ...canonical.processTemplates.map((payload) => ({ kind: "process-template", id: payload.id, payload })),
    ...canonical.rules.map((payload) => ({ kind: "world-rule", id: payload.id, payload })),
    ...(canonical.initialWorld ? [{ kind: "initial-world", id: "initial-world", payload: canonical.initialWorld }] : []),
    ...canonical.goals.map((payload) => ({ kind: "character-goal", id: payload.id, payload })),
    ...canonical.models.map((payload) => ({ kind: "character-model", id: payload.actorId, payload })),
    ...canonical.possibilities.map((payload) => ({ kind: "possibility", id: payload.id, payload })),
  ];
}

function artifactBelongsToSource(payload: unknown, sourceId: string): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const evidence = (payload as { evidence?: unknown }).evidence;
  if (!Array.isArray(evidence) || evidence.length === 0) return false;
  return evidence.every((candidate) => candidate
    && typeof candidate === "object"
    && !Array.isArray(candidate)
    && (candidate as { span?: { sourceId?: unknown } }).span?.sourceId === sourceId);
}

async function pendingSourceCompilerMetadataCount(workspaceRoot: string, sourceId: string): Promise<number> {
  const [annotations, entityResolutions, eventResolutions, accounting] = await Promise.all([
    new SourceAnnotationStore(workspaceRoot).listProposals(sourceId, "pending"),
    new EntityResolutionStore(workspaceRoot).listProposals(sourceId, "pending"),
    new EventResolutionStore(workspaceRoot).listProposals(sourceId, "pending"),
    new SourceAccountingStore(workspaceRoot).listProposals(sourceId, "pending"),
  ]);
  return annotations.length + entityResolutions.length + eventResolutions.length + accounting.length;
}

async function currentCanonical(workspaceRoot: string, sourceId: string) {
  const canonical = new CanonicalModelStore(workspaceRoot);
  const actors = new ActorModelStore(workspaceRoot);
  return {
    entities: await canonical.listEntities(),
    propositions: await canonical.listPropositions(),
    attributions: await canonical.listAttributions(),
    claims: await canonical.listClaims(),
    events: await canonical.listEvents(),
    eventParticipations: await canonical.listEventParticipations(),
    eventRelations: await canonical.listEventRelations(),
    spatialRelations: await canonical.listSpatialRelations(),
    sceneOccurrences: await canonical.listSceneOccurrences(),
    eventFrames: await canonical.listEventFrames(),
    semanticEffects: await canonical.listSemanticEffects(),
    perceptionObservations: await canonical.listPerceptionObservations(),
    acquisitions: await canonical.listAcquisitions(),
    utteranceExpressions: await canonical.listUtteranceExpressions(),
    actionSchemas: await canonical.listActionSchemas(),
    eventExecutions: await canonical.listEventExecutions(),
    actionConstraints: await canonical.listActionConstraints(),
    normTemplates: await canonical.listNormTemplates(),
    processTemplates: await canonical.listProcessTemplates(),
    rules: await canonical.listRules(),
    initialWorld: await new InitialWorldStore(workspaceRoot).get(sourceId),
    goals: await actors.listGoals(),
    models: await actors.listModels(),
    possibilities: await new PossibilityTemplateStore(workspaceRoot).list(),
  };
}

async function sourceIdentity(workspaceRoot: string, source: SourceDocument): Promise<{ contentMd5: string; contentSha256: string }> {
  const content = await readSourceMaterial(workspaceRoot, source);
  const { contentSha256, contentMd5 } = sourceMaterialIdentity(content);
  if (contentSha256 !== source.contentSha256) throw new Error(`Source ${source.sourcePath} changed after ingest; prepared cache access is denied.`);
  if (source.contentMd5 && source.contentMd5 !== contentMd5) throw new Error(`Source ${source.sourcePath} has inconsistent MD5 metadata.`);
  return { contentMd5, contentSha256 };
}

function assertSourceIdentity(
  bundle: PreparedNovelBundle,
  identity: { contentMd5: string; contentSha256: string },
): void {
  if (bundle.source.contentMd5 !== identity.contentMd5 || bundle.source.contentSha256 !== identity.contentSha256) {
    throw new Error(`MD5 collision detected for ${identity.contentMd5}; SHA-256 identities differ, so the prepared cache will not be used.`);
  }
}

function isAlreadyExists(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EEXIST" || code === "ENOTEMPTY";
}

async function assertPreparedCharacterEvidence(
  workspaceRoot: string,
  bundle: PreparedNovelBundle,
): Promise<void> {
  const exactEvidence = new EvidenceAssertionStore(workspaceRoot);
  const verifier = new EvidenceVerifier(workspaceRoot);
  for (const model of bundle.canonical.models) {
    if (model.ontologyVersion !== CHARACTER_ONTOLOGY_VERSION
      && model.relationshipOntologyVersion !== RELATIONSHIP_ONTOLOGY_VERSION) continue;
    const binding = await exactEvidence.bindingForArtifact("character-model", model.actorId);
    if (!binding?.assertions.length) {
      throw new Error(`Prepared controlled character/relationship model ${model.actorId} has no exact evidence binding.`);
    }
    if (binding.artifactHash !== contentHash(model)) {
      throw new Error(`Prepared controlled character/relationship model ${model.actorId} has a stale exact evidence binding.`);
    }
    const issues = [
      ...validateCharacterOntologyEvidenceAssertions(model, binding.assertions),
      ...validateRelationshipOntologyEvidenceAssertions(model, binding.assertions),
      ...(await verifier.verifyAssertions(binding.assertions)).issues,
    ];
    if (issues.length) {
      throw new Error(`Prepared controlled character/relationship model ${model.actorId} has invalid exact evidence: ${issues
        .map((issue) => `${issue.code}${issue.path ? ` at ${issue.path}` : ""}: ${issue.message}`)
        .join("; ")}`);
    }
  }
}

async function assertPreparedInitialWorldEvidence(
  workspaceRoot: string,
  bundle: PreparedNovelBundle,
): Promise<void> {
  const initialWorld = bundle.canonical.initialWorld;
  if (!validateInitialWorldEvidenceAssertions(initialWorld, []).length) return;
  const snapshotBinding = bundle.compilerSnapshot.evidenceBindings.find((candidate) =>
    candidate.artifactKind === "initial-world" && candidate.artifactId === "initial-world");
  const binding = snapshotBinding
    ?? await new EvidenceAssertionStore(workspaceRoot).bindingForArtifact("initial-world", "initial-world", contentHash(initialWorld));
  if (!binding?.assertions.length) {
    throw new Error("Prepared structured opening context has no exact evidence binding.");
  }
  if (binding.artifactHash !== contentHash(initialWorld)) {
    throw new Error("Prepared structured opening context has a stale exact evidence binding.");
  }
  const issues = [
    ...validateInitialWorldEvidenceAssertions(initialWorld, binding.assertions),
    ...(await new EvidenceVerifier(workspaceRoot).verifyAssertions(binding.assertions)).issues,
  ];
  if (issues.length) {
    throw new Error(`Prepared structured opening context has invalid exact evidence: ${issues
      .map((issue) => `${issue.code}${issue.path ? ` at ${issue.path}` : ""}: ${issue.message}`)
      .join("; ")}`);
  }
}

async function assertPreparedCompilerSnapshotEvidence(
  workspaceRoot: string,
  bundle: PreparedNovelBundle,
): Promise<void> {
  const accountingReferenceIssues = validateFrozenAccounting(bundle).filter(issue =>
    issue.code === "SOURCE_REPRESENTATION_REFERENCE_INVALID"
    || issue.code === "SOURCE_REPRESENTATION_UNSUPPORTED"
    || issue.code === "SOURCE_ACCOUNTING_BLOCKER_SUPPRESSED");
  if (accountingReferenceIssues.length) {
    throw new Error(`Prepared source-accounting representation is not bound to current snapshot evidence: ${accountingReferenceIssues
      .map(issue => `${issue.code}${issue.path ? ` at ${issue.path}` : ""}: ${issue.message}`)
      .join("; ")}`);
  }
  const artifacts = new Map(preparedArtifactDescriptors(bundle.canonical)
    .map((artifact) => [`${artifact.kind}/${artifact.id}`, artifact] as const));
  const verifier = new EvidenceVerifier(workspaceRoot);
  for (const expression of bundle.canonical.utteranceExpressions ?? []) {
    const binding = bundle.compilerSnapshot.evidenceBindings.find(item => item.artifactKind === "utterance-expression" && item.artifactId === expression.id);
    const issues = [...validateUtteranceExpressionEvidence(expression, binding?.assertions ?? []),
      ...await validateUtteranceExpressionTrace(workspaceRoot, expression, {
        quotations: new Map(bundle.compilerSnapshot.annotations.filter(item => item.annotationType === "quotation").map(item => [item.id, item])),
        resolutions: new Map(bundle.compilerSnapshot.entityResolutions.map(item => [item.mentionId, item])),
      })];
    if (!binding || binding.artifactHash !== contentHash(expression) || issues.length) throw new Error(`Utterance expression exact evidence is incomplete or stale: ${expression.id}: ${issues.map(item => item.message).join("; ")}`);
  }
  for (const goal of bundle.canonical.goals) {
    if (![goal.candidateAction, ...(goal.actionPatterns ?? [])].some(action => action?.expressionCandidates?.length)) continue;
    const binding = bundle.compilerSnapshot.evidenceBindings.find(item => item.artifactKind === "character-goal" && item.artifactId === goal.id);
    const issues = validateGoalExpressionEvidence(goal, binding?.assertions ?? []);
    if (!binding || binding.artifactHash !== contentHash(goal) || issues.length) throw new Error(`Conditional expression goal evidence is incomplete or stale: ${goal.id}`);
  }
  for (const entity of bundle.canonical.entities) {
    if (!entity.agencyProfile && entity.identityConsumption?.mode !== "source-local") continue;
    const binding = bundle.compilerSnapshot.evidenceBindings.find(item => item.artifactKind === "entity" && item.artifactId === entity.id);
    const stale = !binding || binding.artifactHash !== contentHash(entity);
    if (entity.agencyProfile && (stale || validateAgencyProfileEvidence(entity, binding!.assertions).length))
      throw new Error(`Agency profile exact evidence is incomplete or stale: ${entity.id}`);
    if (entity.identityConsumption?.mode === "source-local" && (stale || validateSourceLocalIdentityEvidence(entity, binding!.assertions).length))
      throw new Error(`Source-local referent exact evidence is incomplete or stale: ${entity.id}`);
  }
  for (const [kind, artifacts] of [["canonical-event", bundle.canonical.events], ["event-execution", bundle.canonical.eventExecutions ?? []], ["character-goal", bundle.canonical.goals], ["world-rule", bundle.canonical.rules], ["possibility", bundle.canonical.possibilities]] as const) for (const artifact of artifacts) {
    // Empty assertions identify artifacts requiring exact bodily/channel evidence.
    if (!entryArtifactEvidenceIssues(kind, artifact, []).length) continue;
    const binding = bundle.compilerSnapshot.evidenceBindings.find(item => item.artifactKind === kind && item.artifactId === artifact.id);
    if (!binding || binding.artifactHash !== contentHash(artifact) || entryArtifactEvidenceIssues(kind, artifact, binding.assertions).length) throw new Error(`Entry/body exact evidence is incomplete or stale: ${artifact.id}`);
  }
  for (const execution of bundle.canonical.eventExecutions ?? []) if (execution.processRecoveries?.length) {
    const binding = bundle.compilerSnapshot.evidenceBindings.find(item => item.artifactKind === "event-execution" && item.artifactId === execution.id);
    if (!binding || binding.artifactHash !== contentHash(execution) || validateProcessRecoveryEvidence(execution, binding.assertions).length) throw new Error(`Process recovery evidence is incomplete or stale: ${execution.id}`);
  }
  for (const template of bundle.canonical.processTemplates) {
    if (!template.incapacity) continue;
    const binding = bundle.compilerSnapshot.evidenceBindings.find(item => item.artifactKind === "process-template" && item.artifactId === template.id);
    const issues = validateIncapacityEvidence(template, binding?.assertions ?? []);
    if (!binding || binding.artifactHash !== contentHash(template) || issues.length) throw new Error(`Incapacity process evidence is incomplete or stale: ${template.id}`);
  }
  for (const acquisition of bundle.canonical.acquisitions ?? []) {
    const binding = bundle.compilerSnapshot.evidenceBindings.find(item => item.artifactKind === "acquisition" && item.artifactId === acquisition.id);
    const issues = validateAcquisitionEvidence(acquisition, binding?.assertions ?? []);
    if (!binding || binding.artifactHash !== contentHash(acquisition) || issues.length) throw new Error(`Acquisition evidence is incomplete or stale: ${acquisition.id}: ${issues.map(item => item.message).join("; ")}`);
  }
  for (const observation of bundle.canonical.perceptionObservations ?? []) {
    const binding = bundle.compilerSnapshot.evidenceBindings.find(item => item.artifactKind === "perception-observation" && item.artifactId === observation.id);
    const issues = [...validatePerceptionObservationEvidence(observation, binding?.assertions ?? []), ...await validatePerceptionObservationTrace(workspaceRoot, observation, {
      annotations: new Map(bundle.compilerSnapshot.annotations.map(item => [item.id, item])), identities: bundle.compilerSnapshot.entityResolutions, events: bundle.compilerSnapshot.eventResolutions,
    })];
    if (!binding || binding.artifactHash !== contentHash(observation) || issues.length) throw new Error(`Perception observation evidence is incomplete or stale: ${observation.id}: ${issues.map(item => item.message).join("; ")}`);
  }
  for (const effect of bundle.canonical.semanticEffects ?? []) {
    const binding = bundle.compilerSnapshot.evidenceBindings.find(item => item.artifactKind === "semantic-effect" && item.artifactId === effect.id);
    const issues = validateSemanticEffectEvidence(effect, binding?.assertions ?? []);
    if (issues.length) throw new Error(`Semantic effect exact evidence is incomplete: ${issues.map(item => item.message).join("; ")}`);
  }
  for (const binding of bundle.compilerSnapshot.evidenceBindings) {
    const artifact = artifacts.get(`${binding.artifactKind}/${binding.artifactId}`);
    if (!artifact) {
      throw new Error(`Prepared exact-evidence binding ${binding.artifactKind}/${binding.artifactId} has no canonical artifact.`);
    }
    const issues = [
      ...validateEvidenceAssertionTargets(
        binding.artifactKind,
        binding.artifactId,
        artifact.payload,
        binding.assertions,
      ),
      ...(await verifier.verifyAssertions(binding.assertions)).issues,
    ];
    if (issues.length) {
      throw new Error(`Prepared exact-evidence binding ${binding.artifactKind}/${binding.artifactId} is invalid: ${issues
        .map((issue) => `${issue.code}${issue.path ? ` at ${issue.path}` : ""}: ${issue.message}`)
        .join("; ")}`);
    }
  }
}

async function assertPreparedSpatialEvidence(
  workspaceRoot: string,
  bundle: PreparedNovelBundle,
): Promise<void> {
  const exactEvidence = new EvidenceAssertionStore(workspaceRoot);
  const verifier = new EvidenceVerifier(workspaceRoot);
  for (const relation of bundle.canonical.spatialRelations) {
    const binding = await exactEvidence.bindingForArtifact("spatial-relation", relation.id);
    if (!binding?.assertions.length) {
      throw new Error(`Prepared spatial relation ${relation.id} has no exact evidence binding.`);
    }
    if (binding.artifactHash !== contentHash(relation)) {
      throw new Error(`Prepared spatial relation ${relation.id} has a stale exact evidence binding.`);
    }
    const issues = [
      ...validateSpatialEvidenceAssertions(relation, binding.assertions),
      ...(await verifier.verifyAssertions(binding.assertions)).issues,
    ];
    if (issues.length) {
      throw new Error(`Prepared spatial relation ${relation.id} has invalid exact evidence: ${issues
        .map((issue) => `${issue.code}${issue.path ? ` at ${issue.path}` : ""}: ${issue.message}`)
        .join("; ")}`);
    }
  }
}

async function assertPreparedWorldRuleEvidence(
  workspaceRoot: string,
  bundle: PreparedNovelBundle,
): Promise<void> {
  const exactEvidence = new EvidenceAssertionStore(workspaceRoot);
  const verifier = new EvidenceVerifier(workspaceRoot);
  for (const rule of bundle.canonical.rules) {
    const binding = await exactEvidence.bindingForArtifact("world-rule", rule.id);
    if (!binding?.assertions.length) {
      throw new Error(`Prepared controlled world rule ${rule.id} has no exact evidence binding.`);
    }
    if (binding.artifactHash !== contentHash(rule)) {
      throw new Error(`Prepared controlled world rule ${rule.id} has a stale exact evidence binding.`);
    }
    const issues = [
      ...validateWorldRuleEvidenceAssertions(rule, binding.assertions),
      ...(await verifier.verifyAssertions(binding.assertions)).issues,
    ];
    if (issues.length) {
      throw new Error(`Prepared controlled world rule ${rule.id} has invalid exact evidence: ${issues
        .map((issue) => `${issue.code}${issue.path ? ` at ${issue.path}` : ""}: ${issue.message}`)
        .join("; ")}`);
    }
  }
}

/** The same source-local catalog is used for repair previews and cache admission. */
export function baselineCatalog(bundle: PreparedNovelBundle) {
  const catalog: CompilerValidationCatalog = {
    entities: new Map(bundle.canonical.entities.map((item) => [item.id, item])),
    propositions: new Map(bundle.canonical.propositions.map((item) => [item.id, item])),
    attributions: new Map(bundle.canonical.attributions.map((item) => [item.id, item])),
    claims: new Map(bundle.canonical.claims.map((item) => [item.id, item])),
    events: new Map(bundle.canonical.events.map((item) => [item.id, item])),
    eventParticipations: new Map(bundle.canonical.eventParticipations.map((item) => [item.id, item])),
    eventRelations: new Map(bundle.canonical.eventRelations.map((item) => [item.id, item])),
    spatialRelations: new Map(bundle.canonical.spatialRelations.map((item) => [item.id, item])),
    sceneOccurrences: new Map(bundle.canonical.sceneOccurrences.map((item) => [item.id, item])),
    eventFrames: new Map(bundle.canonical.eventFrames.map((item) => [item.id, item])),
    semanticEffects: new Map((bundle.canonical.semanticEffects ?? []).map(item => [item.id, item])),
    perceptionObservations: new Map((bundle.canonical.perceptionObservations ?? []).map(item => [item.id, item])),
    acquisitions: new Map((bundle.canonical.acquisitions ?? []).map(item => [item.id, item])),
    utteranceExpressions: new Map((bundle.canonical.utteranceExpressions ?? []).map(item => [item.id, item])),
    actionSchemas: new Map(bundle.canonical.actionSchemas.map((item) => [item.id, item])),
    eventExecutions: new Map(bundle.canonical.eventExecutions.map((item) => [item.id, item])),
    actionConstraints: new Map(bundle.canonical.actionConstraints.map((item) => [item.id, item])),
    normTemplates: new Map(bundle.canonical.normTemplates.map((item) => [item.id, item])),
    processTemplates: new Map(bundle.canonical.processTemplates.map((item) => [item.id, item])),
    rules: new Map(bundle.canonical.rules.map((item) => [item.id, item])),
    goals: new Map(bundle.canonical.goals.map((item) => [item.id, item])),
  };
  const artifacts: Array<{ kind: CanonicalProposalKind; label: string; payload: unknown }> = [
    ...bundle.canonical.entities.map((payload) => ({ kind: "entity" as const, label: payload.id, payload })),
    ...bundle.canonical.propositions.map((payload) => ({ kind: "proposition" as const, label: payload.id, payload })),
    ...bundle.canonical.attributions.map((payload) => ({ kind: "attribution" as const, label: payload.id, payload })),
    ...bundle.canonical.claims.map((payload) => ({ kind: "claim" as const, label: payload.id, payload })),
    ...bundle.canonical.rules.map((payload) => ({ kind: "world-rule" as const, label: payload.id, payload })),
    ...bundle.canonical.events.map((payload) => ({ kind: "canonical-event" as const, label: payload.id, payload })),
    ...bundle.canonical.eventParticipations.map((payload) => ({ kind: "event-participation" as const, label: payload.id, payload })),
    ...bundle.canonical.eventRelations.map((payload) => ({ kind: "event-relation" as const, label: payload.id, payload })),
    ...bundle.canonical.spatialRelations.map((payload) => ({ kind: "spatial-relation" as const, label: payload.id, payload })),
    ...bundle.canonical.eventFrames.map((payload) => ({ kind: "event-frame" as const, label: payload.id, payload })),
    ...(bundle.canonical.semanticEffects ?? []).map((payload) => ({ kind: "semantic-effect" as const, label: payload.id, payload })),
    ...(bundle.canonical.perceptionObservations ?? []).map((payload) => ({ kind: "perception-observation" as const, label: payload.id, payload })),
    ...(bundle.canonical.acquisitions ?? []).map((payload) => ({ kind: "acquisition" as const, label: payload.id, payload })),
    ...(bundle.canonical.utteranceExpressions ?? []).map((payload) => ({ kind: "utterance-expression" as const, label: payload.id, payload })),
    ...bundle.canonical.eventExecutions.map((payload) => ({ kind: "event-execution" as const, label: payload.id, payload })),
    ...bundle.canonical.actionSchemas.map((payload) => ({ kind: "action-schema" as const, label: payload.id, payload })),
    ...bundle.canonical.actionConstraints.map((payload) => ({ kind: "action-constraint" as const, label: payload.id, payload })),
    ...bundle.canonical.normTemplates.map((payload) => ({ kind: "norm-template" as const, label: payload.id, payload })),
    ...bundle.canonical.processTemplates.map((payload) => ({ kind: "process-template" as const, label: payload.id, payload })),
    ...bundle.canonical.sceneOccurrences.map((payload) => ({ kind: "scene-occurrence" as const, label: payload.id, payload })),
    { kind: "initial-world", label: "initial-world", payload: bundle.canonical.initialWorld },
    ...bundle.canonical.models.map((payload) => ({ kind: "character-model" as const, label: payload.actorId, payload })),
    ...bundle.canonical.goals.map((payload) => ({ kind: "character-goal" as const, label: payload.id, payload })),
  ];
  return { catalog, artifacts };
}

function assertSelfContainedBaseline(bundle: PreparedNovelBundle, canonicalStore: CanonicalModelStore): void {
  const { catalog, artifacts } = baselineCatalog(bundle);
  const validator = new CompilerValidator(canonicalStore);
  for (const artifact of artifacts) {
    const validation = validator.validateWithCatalog(artifact.kind, artifact.payload, catalog);
    if (validation.accepted) continue;
    throw new Error(
      `Cannot cache source-isolated baseline: ${artifact.kind} '${artifact.label}' depends on omitted or invalid data (${validation.errors.map((issue) => `${issue.code}: ${issue.message}`).join("; ")}).`,
    );
  }
  const participationIssues = validateEventParticipationCatalog({
    entities: catalog.entities,
    events: catalog.events,
    participations: catalog.eventParticipations.values(),
  });
  if (participationIssues.length) {
    throw new Error(`Cannot cache source-isolated baseline: typed event participation projection is invalid (${participationIssues.map((issue) => `${issue.code}: ${issue.message}`).join("; ")}).`);
  }
  const relationIssues = validateEventRelationCatalog({
    events: catalog.events,
    relations: catalog.eventRelations.values(),
  });
  if (relationIssues.length) {
    throw new Error(`Cannot cache source-isolated baseline: typed event relation projection is invalid (${relationIssues.map((issue) => `${issue.code}: ${issue.message}`).join("; ")}).`);
  }
  const spatialIssues = validateSpatialRelationCatalog(bundle.canonical.spatialRelations, {
    entities: catalog.entities,
    events: catalog.events,
    claims: new Set(catalog.claims.keys()),
    rules: new Set(catalog.rules.keys()),
  });
  if (spatialIssues.length) {
    throw new Error(`Cannot cache source-isolated baseline: spatial relation projection is invalid (${spatialIssues.map((issue) => `${issue.code}: ${issue.message}`).join("; ")}).`);
  }
  const ruleIssues = validateWorldRuleCatalog(bundle.canonical.rules, {
    entities: catalog.entities,
    events: catalog.events,
    claims: new Set(catalog.claims.keys()),
    rules: catalog.rules,
  });
  if (ruleIssues.length) {
    throw new Error(`Cannot cache source-isolated baseline: world-rule projection is invalid (${ruleIssues.map((issue) => `${issue.code}: ${issue.message}`).join("; ")}).`);
  }
  const possibilityIds = new Set(bundle.canonical.possibilities.map((item) => item.id));
  for (const possibility of bundle.canonical.possibilities) {
    const unknownParticipant = possibility.participants.find((id) => !catalog.entities.has(id));
    const unknownParent = possibility.causalParents.find((id) => !catalog.events.has(id) && !possibilityIds.has(id));
    if (unknownParticipant || unknownParent || (possibility.canonicalEventId && !catalog.events.has(possibility.canonicalEventId))) {
      throw new Error(`Cannot cache source-isolated baseline: possibility '${possibility.id}' depends on omitted canonical data.`);
    }
  }
}

/**
 * The role roster frozen with a revision: host candidates from identity, and
 * the pipeline's one bounded independent review (design 5.7) as its review.
 * Without that review the roster carries none, so certification still blocks.
 */
async function pipelineRoleRoster(workspaceRoot: string, source: SourceDocument, structure: NonNullable<Awaited<ReturnType<SourceStructureStore["read"]>>>,
  entities: PreparedCanonical["entities"], annotations: Awaited<ReturnType<SourceAnnotationStore["list"]>>, resolutions: Awaited<ReturnType<EntityResolutionStore["list"]>>) {
  const pipeline = await new PipelineStore(workspaceRoot, source.id).roster();
  const roster = buildRoleRoster({ sourceId: source.id, sourceSha256: source.contentSha256, unitIds: structure.baseUnitIds, entities, annotations, resolutions });
  const review = pipeline?.review;
  if (!review) return roster;
  const samples = new Map(review.samples?.map(item => [item.actorId, item]));
  const reviewedUnitIds = [...new Set([...samples.values()].flatMap(item => item.unitIds))];
  if (!reviewedUnitIds.length) return roster;
  return roleRosterSchema.parse({ ...roster, reviews: [{
    version: 2, runId: review.scopeId, subjectHash: roster.subjectHash, reviewedUnitIds,
    entries: roster.candidates.flatMap(candidate => {
      const sample = candidate.entityId && samples.get(candidate.entityId);
      if (!sample || !sample.unitIds.length) return [];
      return [{ candidateId: candidate.id, importance: review.majors.includes(sample.actorId) ? "major" : "supporting",
        rationale: review.rationale, basisUnitIds: sample.unitIds, developmentExpectation: sample.expectation
          ?? { kind: "unknown", rationale: "No independent expectation recorded for this sample.", basisUnitIds: sample.unitIds } }];
    }),
    missingMajorCharacters: review.missing.flatMap(item => item.unitId ? [{ name: item.name, rationale: item.rationale, basisUnitIds: [item.unitId] }] : []),
  }] });
}
