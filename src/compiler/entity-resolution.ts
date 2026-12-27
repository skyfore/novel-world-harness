import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { worldStorageRoot } from "../world/paths.js";
import { canonicalJson, contentHash } from "../world/canonical.js";
import { CanonicalModelStore, ProposalStore } from "../world/canonical-model.js";
import {
  entitySchema,
  evidenceAssertionSchema,
  idSchema,
  storyTimeSchema,
  type Entity,
  type EntityKind,
} from "../world/model.js";
import { assertEvidenceExclusiveToSource } from "../world/source-scope.js";
import { evidenceAssertionSourceIds } from "./evidence-assertions.js";
import {
  SourceAnnotationStore,
  entityMentionSchema,
  type EntityMention,
} from "./annotations.js";
import { CompilerBatchStore } from "./batch-progress.js";

export const ENTITY_RESOLUTION_ONTOLOGY_VERSION = "entity-resolution-v1" as const;

export const identityResolutionCandidateSchema = z.object({
  entityId: idSchema,
  confidence: z.number().min(0).max(1),
  basisMentionIds: z.array(idSchema).min(1).max(32)
    .refine((values) => new Set(values).size === values.length, "basisMentionIds must be unique"),
  evidenceAssertionIds: z.array(idSchema).max(32)
    .refine((values) => new Set(values).size === values.length, "evidenceAssertionIds must be unique"),
  rationale: z.string().trim().min(1).max(1_000),
}).strict();
export type IdentityResolutionCandidate = z.infer<typeof identityResolutionCandidateSchema>;

export const identityResolutionSchema = z.object({
  version: z.literal(1),
  id: idSchema,
  sourceId: idSchema,
  mentionId: idSchema,
  status: z.enum(["resolved", "ambiguous", "new-entity", "unresolved", "non-referential", "misidentified", "joint", "distributive", "collective"]),
  entityId: idSchema.optional(),
  intendedEntityId: idSchema.optional(),
  candidates: z.array(identityResolutionCandidateSchema).max(32),
  aliasType: z.enum(["name", "title", "office", "kinship", "nickname", "other"]).optional(),
  validStoryTime: storyTimeSchema.optional(),
  supersedesResolutionId: idSchema.optional(),
  rationale: z.string().trim().min(1).max(2_000),
  derivation: z.object({
    runId: z.string().min(1).max(300),
    worker: z.string().min(1),
    compilerBatchId: idSchema.optional(),
    provider: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    promptHash: z.string().min(1).optional(),
    ontologyVersion: z.literal(ENTITY_RESOLUTION_ONTOLOGY_VERSION),
  }).strict(),
}).strict().superRefine((value, ctx) => {
  const candidateIds = value.candidates.map((candidate) => candidate.entityId);
  if (new Set(candidateIds).size !== candidateIds.length) {
    ctx.addIssue({ code: "custom", path: ["candidates"], message: "Resolution candidates must have unique entity IDs" });
  }
  if (value.status === "resolved" || value.status === "new-entity" || value.status === "misidentified") {
    if (!value.entityId) {
      ctx.addIssue({ code: "custom", path: ["entityId"], message: `${value.status} resolution requires entityId` });
    } else if (!candidateIds.includes(value.entityId)) {
      ctx.addIssue({ code: "custom", path: ["candidates"], message: "The selected entityId must appear in candidates" });
    }
  } else if (value.entityId) {
    ctx.addIssue({ code: "custom", path: ["entityId"], message: `${value.status} resolution cannot select an entityId` });
  }
  if (value.status === "joint" || value.status === "distributive" || value.status === "collective") {
    if (value.aliasType || (value.status === "collective" ? candidateIds.length !== 0 : candidateIds.length < 2)) {
      ctx.addIssue({ code: "custom", path: ["candidates"], message: "Plural readings bind all named members. An unnamed collective has no individual candidates or alias." });
    }
  }
  if (value.status === "ambiguous" && value.candidates.length < 2) {
    ctx.addIssue({ code: "custom", path: ["candidates"], message: "Ambiguous resolution requires at least two candidates" });
  }
  if (value.status === "new-entity" && value.candidates.length !== 1) {
    ctx.addIssue({ code: "custom", path: ["candidates"], message: "A new-entity resolution must identify exactly one proposed entity" });
  }
  if (value.status === "non-referential" && value.candidates.length !== 0) {
    ctx.addIssue({ code: "custom", path: ["candidates"], message: "A non-referential mention cannot retain entity candidates" });
  }
  if (value.status === "misidentified") {
    if (!value.intendedEntityId) {
      ctx.addIssue({ code: "custom", path: ["intendedEntityId"], message: "A misidentified mention requires the speaker's intended entity" });
    } else if (value.intendedEntityId === value.entityId) {
      ctx.addIssue({ code: "custom", path: ["intendedEntityId"], message: "Misidentified actual and intended entities must differ" });
    } else if (!candidateIds.includes(value.intendedEntityId)) {
      ctx.addIssue({ code: "custom", path: ["candidates"], message: "The intendedEntityId must appear in candidates" });
    }
    if (value.candidates.length < 2) {
      ctx.addIssue({ code: "custom", path: ["candidates"], message: "A misidentified mention requires actual and intended candidates" });
    }
  } else if (value.intendedEntityId) {
    ctx.addIssue({ code: "custom", path: ["intendedEntityId"], message: "Only a misidentified mention may name an intended entity" });
  }
  if ((value.status === "ambiguous" || value.status === "unresolved" || value.status === "non-referential" || value.status === "misidentified") && value.aliasType) {
    ctx.addIssue({ code: "custom", path: ["aliasType"], message: "Only selected identities may classify an alias" });
  }
});
export type IdentityResolution = z.infer<typeof identityResolutionSchema>;

export const identityResolutionProposalSchema = z.object({
  version: z.literal(1),
  id: idSchema,
  payload: identityResolutionSchema,
  generatedBy: z.object({
    worker: z.string().min(1),
    compilerBatchId: idSchema.optional(),
    provider: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    promptHash: z.string().min(1).optional(),
  }).strict(),
  createdAt: z.string().min(1),
}).strict();
export type IdentityResolutionProposal = z.infer<typeof identityResolutionProposalSchema>;

export type IdentityResolutionProposalStatus = "pending" | "accepted" | "rejected";
export type IdentityResolutionProposalSummary = {
  id: string;
  resolutionId: string;
  mentionId: string;
  status: IdentityResolution["status"];
  compilerBatchId?: string;
  createdAt: string;
};
export type RecoverableIdentityResolutionProposalSummary = IdentityResolutionProposalSummary & {
  proposalStatus: "pending" | "accepted";
};

const storedResolutionRefSchema = z.object({
  version: z.literal(1),
  sourceId: idSchema,
  mentionId: idSchema,
  resolutionId: idSchema,
  hash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

/**
 * Current identity is keyed by mention, while every resolution payload is an
 * immutable revision. Revising a mention's identity moves only its current
 * ref; prior merge/split decisions stay inspectable.
 */
export class EntityResolutionStore {
  readonly root: string;

  constructor(workspaceRoot: string) {
    this.root = path.join(
      worldStorageRoot(workspaceRoot),
      "compiler",
      "resolutions",
      "v1",
      "entities",
    );
  }

  async stage(sourceIdInput: string, proposalInput: IdentityResolutionProposal): Promise<void> {
    const sourceId = idSchema.parse(sourceIdInput);
    const proposal = identityResolutionProposalSchema.parse(proposalInput);
    if (proposal.payload.sourceId !== sourceId) {
      throw new Error(`Identity-resolution proposal ${proposal.id} belongs to ${proposal.payload.sourceId}, not ${sourceId}.`);
    }
    const filePath = this.proposalPath(sourceId, "pending", proposal.id);
    try {
      const existing = identityResolutionProposalSchema.parse(JSON.parse(await fs.readFile(filePath, "utf8")));
      if (canonicalJson(proposalIdentity(existing)) === canonicalJson(proposalIdentity(proposal))) return;
      throw new Error(`Pending identity-resolution proposal ${proposal.id} already exists with different content; use a new proposal id.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const status of ["accepted", "rejected"] as const) {
      if (await exists(this.proposalPath(sourceId, status, proposal.id))) {
        throw new Error(`Identity-resolution proposal ${proposal.id} already exists in ${status} history; use a new proposal id.`);
      }
    }
    await writeImmutable(filePath, proposal);
  }

  async readProposal(
    sourceIdInput: string,
    status: IdentityResolutionProposalStatus,
    proposalIdInput: string,
  ): Promise<IdentityResolutionProposal> {
    const sourceId = idSchema.parse(sourceIdInput);
    const proposalId = idSchema.parse(proposalIdInput);
    return identityResolutionProposalSchema.parse(
      JSON.parse(await fs.readFile(this.proposalPath(sourceId, status, proposalId), "utf8")),
    );
  }

  async listProposals(
    sourceIdInput: string,
    status: IdentityResolutionProposalStatus = "pending",
  ): Promise<IdentityResolutionProposalSummary[]> {
    const sourceId = idSchema.parse(sourceIdInput);
    const directory = this.proposalDirectory(sourceId, status);
    let names: string[];
    try {
      names = (await fs.readdir(directory)).filter((name) => name.endsWith(".json")).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const summaries: IdentityResolutionProposalSummary[] = [];
    for (const name of names) {
      const proposal = identityResolutionProposalSchema.parse(JSON.parse(await fs.readFile(path.join(directory, name), "utf8")));
      summaries.push({
        id: proposal.id,
        resolutionId: proposal.payload.id,
        mentionId: proposal.payload.mentionId,
        status: proposal.payload.status,
        ...(proposal.generatedBy.compilerBatchId ? { compilerBatchId: proposal.generatedBy.compilerBatchId } : {}),
        createdAt: proposal.createdAt,
      });
    }
    return summaries;
  }

  async listBatchProposals(sourceId: string, compilerBatchId: string): Promise<IdentityResolutionProposalSummary[]> {
    return [
      ...await this.listProposals(sourceId, "pending"),
      ...await this.listProposals(sourceId, "accepted"),
    ].filter((summary) => summary.compilerBatchId === compilerBatchId)
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  /**
   * Proposals that may participate in an idempotent retry of one compiler
   * batch. Pending revisions win over accepted predecessors for their mention;
   * an accepted proposal is replayed only while its exact immutable payload is
   * still the current resolution. Historical accepted proposals remain
   * queryable through listBatchProposals without being reactivated.
   */
  async listRecoverableBatchProposals(
    sourceIdInput: string,
    compilerBatchIdInput: string,
  ): Promise<RecoverableIdentityResolutionProposalSummary[]> {
    const sourceId = idSchema.parse(sourceIdInput);
    const compilerBatchId = idSchema.parse(compilerBatchIdInput);
    const [pending, accepted] = await Promise.all([
      this.listProposals(sourceId, "pending"),
      this.listProposals(sourceId, "accepted"),
    ]);
    const pendingInBatch = pending.filter((summary) => summary.compilerBatchId === compilerBatchId);
    const occupiedMentions = new Set(pendingInBatch.map((summary) => summary.mentionId));
    const acceptedMatches: IdentityResolutionProposalSummary[] = [];
    for (const summary of accepted) {
      if (summary.compilerBatchId !== compilerBatchId || occupiedMentions.has(summary.mentionId)) continue;
      const active = await this.currentForMention(sourceId, summary.mentionId);
      if (!active || active.id !== summary.resolutionId) continue;
      const proposal = await this.readProposal(sourceId, "accepted", summary.id);
      if (contentHash(active) === contentHash(proposal.payload)) acceptedMatches.push(summary);
    }
    acceptedMatches.sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt)
      || right.id.localeCompare(left.id));
    const recoverable: RecoverableIdentityResolutionProposalSummary[] = pendingInBatch.map((summary) => ({
      ...summary,
      proposalStatus: "pending",
    }));
    for (const summary of acceptedMatches) {
      if (occupiedMentions.has(summary.mentionId)) continue;
      recoverable.push({ ...summary, proposalStatus: "accepted" });
      occupiedMentions.add(summary.mentionId);
    }
    return recoverable.sort((left, right) => left.id.localeCompare(right.id));
  }

  async withdraw(sourceIdInput: string, proposalIdInput: string): Promise<void> {
    const sourceId = idSchema.parse(sourceIdInput);
    const proposalId = idSchema.parse(proposalIdInput);
    await this.transition(sourceId, proposalId, "pending", "rejected");
  }

  async commitProposals(sourceIdInput: string, proposalIdsInput: readonly string[]): Promise<IdentityResolution[]> {
    const sourceId = idSchema.parse(sourceIdInput);
    const proposalIds = [...new Set(proposalIdsInput.map((id) => idSchema.parse(id)))].sort();
    const proposals = await Promise.all(proposalIds.map(async (proposalId) => {
      try {
        return { status: "pending" as const, proposal: await this.readProposal(sourceId, "pending", proposalId) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return { status: "accepted" as const, proposal: await this.readProposal(sourceId, "accepted", proposalId) };
      }
    }));
    const mentionIds = new Set<string>();
    for (const { proposal } of proposals) {
      if (mentionIds.has(proposal.payload.mentionId)) {
        throw new Error(`Mention ${proposal.payload.mentionId} has more than one active identity-resolution proposal.`);
      }
      mentionIds.add(proposal.payload.mentionId);
    }
    for (const { status, proposal } of proposals) {
      await this.bindResolution(sourceId, proposal.payload);
      if (status === "pending") await this.transition(sourceId, proposal.id, "pending", "accepted");
    }
    return proposals.map(({ proposal }) => structuredClone(proposal.payload));
  }

  async currentForMention(sourceIdInput: string, mentionIdInput: string): Promise<IdentityResolution | null> {
    const sourceId = idSchema.parse(sourceIdInput);
    const mentionId = idSchema.parse(mentionIdInput);
    let ref: z.infer<typeof storedResolutionRefSchema>;
    try {
      ref = storedResolutionRefSchema.parse(JSON.parse(await fs.readFile(this.refPath(sourceId, mentionId), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (ref.sourceId !== sourceId || ref.mentionId !== mentionId) throw new Error(`Invalid entity-resolution ref for mention ${mentionId}.`);
    const resolution = identityResolutionSchema.parse(
      JSON.parse(await fs.readFile(this.revisionPath(sourceId, ref.resolutionId, ref.hash), "utf8")),
    );
    if (resolution.mentionId !== mentionId || contentHash(resolution) !== ref.hash) {
      throw new Error(`Corrupt identity resolution ${ref.resolutionId}@${ref.hash}.`);
    }
    return resolution;
  }

  async list(sourceIdInput: string): Promise<IdentityResolution[]> {
    const sourceId = idSchema.parse(sourceIdInput);
    let names: string[];
    try {
      names = (await fs.readdir(this.refsDirectory(sourceId))).filter((name) => name.endsWith(".json")).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const resolutions: IdentityResolution[] = [];
    for (const name of names) {
      const resolution = await this.currentForMention(sourceId, name.slice(0, -5));
      if (resolution) resolutions.push(resolution);
    }
    return resolutions.sort((left, right) => left.mentionId.localeCompare(right.mentionId));
  }

  /** Replace materialized mention refs exactly while preserving immutable history. */
  async replaceCurrent(sourceIdInput: string, resolutionsInput: readonly IdentityResolution[]): Promise<void> {
    const sourceId = idSchema.parse(sourceIdInput);
    const resolutions = resolutionsInput.map((resolution) => identityResolutionSchema.parse(resolution));
    if (resolutions.some((resolution) => resolution.sourceId !== sourceId)) {
      throw new Error(`Identity-resolution snapshot contains a decision outside source ${sourceId}.`);
    }
    if (new Set(resolutions.map((resolution) => resolution.mentionId)).size !== resolutions.length) {
      throw new Error(`Identity-resolution snapshot for ${sourceId} assigns a mention more than once.`);
    }
    await fs.rm(this.refsDirectory(sourceId), { recursive: true, force: true });
    for (const resolution of resolutions) await this.bindResolution(sourceId, resolution);
  }

  async rejectBatch(compilerBatchId: string): Promise<string[]> {
    idSchema.parse(compilerBatchId);
    const rejected: string[] = [];
    for (const sourceId of await this.listSourceIds()) {
      for (const summary of await this.listProposals(sourceId, "pending")) {
        if (summary.compilerBatchId !== compilerBatchId) continue;
        await this.withdraw(sourceId, summary.id);
        rejected.push(summary.id);
      }
      for (const summary of await this.listProposals(sourceId, "accepted")) {
        if (summary.compilerBatchId !== compilerBatchId) continue;
        const proposal = await this.readProposal(sourceId, "accepted", summary.id);
        await this.rollbackAcceptedProposal(sourceId, proposal);
        await this.transition(sourceId, summary.id, "accepted", "rejected");
        rejected.push(summary.id);
      }
    }
    return rejected.sort();
  }

  async rejectSource(sourceIdInput: string): Promise<string[]> {
    const sourceId = idSchema.parse(sourceIdInput);
    const rejected: string[] = [];
    for (const summary of await this.listProposals(sourceId, "pending")) {
      await this.withdraw(sourceId, summary.id);
      rejected.push(summary.id);
    }
    return rejected.sort();
  }

  /** Remove invalid current bindings while preserving their immutable proposal/revision history. */
  async rejectAcceptedResolutionIds(
    sourceIdInput: string,
    resolutionIdsInput: readonly string[],
  ): Promise<string[]> {
    const sourceId = idSchema.parse(sourceIdInput);
    const resolutionIds = new Set(resolutionIdsInput.map((id) => idSchema.parse(id)));
    if (!resolutionIds.size) return [];
    const rejected: string[] = [];
    for (const summary of await this.listProposals(sourceId, "accepted")) {
      if (!resolutionIds.has(summary.resolutionId)) continue;
      const proposal = await this.readProposal(sourceId, "accepted", summary.id);
      await this.rollbackAcceptedProposal(sourceId, proposal);
      await this.transition(sourceId, summary.id, "accepted", "rejected");
      rejected.push(summary.id);
    }
    return rejected.sort();
  }

  async removeSource(sourceIdInput: string): Promise<void> {
    const sourceId = idSchema.parse(sourceIdInput);
    await fs.rm(this.sourceDirectory(sourceId), { recursive: true, force: true });
  }

  private async bindResolution(sourceId: string, resolutionInput: IdentityResolution): Promise<void> {
    const resolution = identityResolutionSchema.parse(resolutionInput);
    const hash = contentHash(resolution);
    await writeImmutable(this.revisionPath(sourceId, resolution.id, hash), resolution);
    await atomicJson(this.refPath(sourceId, resolution.mentionId), {
      version: 1,
      sourceId,
      mentionId: resolution.mentionId,
      resolutionId: resolution.id,
      hash,
    });
  }

  private async rollbackAcceptedProposal(sourceId: string, proposal: IdentityResolutionProposal): Promise<void> {
    const current = await this.currentForMention(sourceId, proposal.payload.mentionId);
    if (!current || current.id !== proposal.payload.id || contentHash(current) !== contentHash(proposal.payload)) return;
    const candidates: IdentityResolutionProposal[] = [];
    for (const summary of await this.listProposals(sourceId, "accepted")) {
      if (summary.id === proposal.id || summary.mentionId !== proposal.payload.mentionId) continue;
      candidates.push(await this.readProposal(sourceId, "accepted", summary.id));
    }
    const prior = candidates.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))[0];
    if (prior) await this.bindResolution(sourceId, prior.payload);
    else await fs.rm(this.refPath(sourceId, proposal.payload.mentionId), { force: true });
  }

  private async listSourceIds(): Promise<string[]> {
    try {
      return (await fs.readdir(this.root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && idSchema.safeParse(entry.name).success)
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private async transition(
    sourceId: string,
    proposalId: string,
    from: IdentityResolutionProposalStatus,
    to: Exclude<IdentityResolutionProposalStatus, "pending">,
  ): Promise<void> {
    const source = this.proposalPath(sourceId, from, proposalId);
    const target = this.proposalPath(sourceId, to, proposalId);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      await fs.rename(source, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw Object.assign(new Error(`Identity-resolution proposal not found: ${proposalId}`), { code: "ENOENT" });
      }
      throw error;
    }
  }

  private sourceDirectory(sourceId: string): string { return path.join(this.root, sourceId); }
  private proposalDirectory(sourceId: string, status: IdentityResolutionProposalStatus): string {
    return path.join(this.sourceDirectory(sourceId), "proposals", status);
  }
  private proposalPath(sourceId: string, status: IdentityResolutionProposalStatus, proposalId: string): string {
    return path.join(this.proposalDirectory(sourceId, status), `${idSchema.parse(proposalId)}.json`);
  }
  private refsDirectory(sourceId: string): string { return path.join(this.sourceDirectory(sourceId), "refs"); }
  private refPath(sourceId: string, mentionId: string): string {
    return path.join(this.refsDirectory(sourceId), `${idSchema.parse(mentionId)}.json`);
  }
  private revisionPath(sourceId: string, resolutionId: string, hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid identity-resolution revision hash: ${hash}`);
    return path.join(this.sourceDirectory(sourceId), "revisions", idSchema.parse(resolutionId), `${hash}.json`);
  }
}

export type LexicalEntityResolutionCandidate = {
  entityId: string;
  entityKind: EntityKind;
  canonicalName: string;
  matchedText: string;
  match: "exact-canonical-name" | "exact-alias" | "normalized-canonical-name" | "normalized-alias";
  status: "canonical" | "pending";
  availability: "canonical" | "checkpointed-pending" | "current-batch-pending" | "pending";
  resolutionMode?: "resolved" | "new-entity";
};

export async function validateCommittedEntityResolutionTrace(
  workspaceRoot: string,
  sourceIdInput: string,
  entityInput: Entity,
): Promise<string[]> {
  const sourceId = idSchema.parse(sourceIdInput);
  const entity = entitySchema.parse(entityInput);
  const annotations = new SourceAnnotationStore(workspaceRoot);
  const mentions = new Map(
    (await annotations.list(sourceId, "entity-mention"))
      .map((mention) => [mention.id, entityMentionSchema.parse(mention)]),
  );
  if (!mentions.size) return [];
  const resolutionStore = new EntityResolutionStore(workspaceRoot);
  const [currentResolutions, acceptedCreationResolutions] = await Promise.all([
    resolutionStore.list(sourceId),
    loadAcceptedNewEntityResolutions(workspaceRoot, sourceId, resolutionStore),
  ]);
  const resolutions = new Map(currentResolutions.map((resolution) => [resolution.mentionId, resolution]));
  const canonicalIds = new Set((await sourceCanonicalEntities(workspaceRoot, sourceId)).map((candidate) => candidate.id));
  const issues = entityTraceIssues([entity], mentions, resolutions, canonicalIds, acceptedCreationResolutions);
  if (entity.identityConsumption) {
    const { validateCommittedIdentityConsumption } = await import("./entity-identity-consumption.js");
    issues.push(...(await validateCommittedIdentityConsumption(workspaceRoot, entity)).map(i => `${i.code}: ${i.message}`));
  }
  return issues;
}

export type EntityResolutionCoverage = {
  sourceId: string;
  mentions: number;
  resolved: number;
  newEntities: number;
  ambiguous: number;
  unresolved: number;
  nonReferential: number;
  misidentified: number;
  missing: number;
  pending: number;
  missingMentionIds: string[];
  invalidResolutionIds: string[];
  errors: string[];
};

export async function inspectEntityResolutionCoverage(
  workspaceRoot: string,
  sourceIdInput: string,
): Promise<EntityResolutionCoverage> {
  const sourceId = idSchema.parse(sourceIdInput);
  const annotationStore = new SourceAnnotationStore(workspaceRoot);
  const resolutionStore = new EntityResolutionStore(workspaceRoot);
  const [annotationValues, resolutions, pending, entityValues] = await Promise.all([
    annotationStore.list(sourceId, "entity-mention"),
    resolutionStore.list(sourceId),
    resolutionStore.listProposals(sourceId, "pending"),
    sourceEntityCatalog(workspaceRoot, sourceId),
  ]);
  const mentions = new Map(annotationValues.map((value) => {
    const mention = entityMentionSchema.parse(value);
    return [mention.id, mention] as const;
  }));
  const entities = new Map(entityValues.map(({ entity }) => [entity.id, entity]));
  const byMention = new Map(resolutions.map((resolution) => [resolution.mentionId, resolution]));
  const errors: string[] = [];
  const invalidResolutionIds = new Set<string>();
  for (const resolution of resolutions) {
    const mention = mentions.get(resolution.mentionId);
    if (!mention) {
      errors.push(`${resolution.id}: current resolution refers to missing mention ${resolution.mentionId}`);
      invalidResolutionIds.add(resolution.id);
      continue;
    }
    if ((resolution.status === "collective" && mention.form !== "collective")
      || (["joint", "distributive"].includes(resolution.status) && !["collective", "pronoun", "nominal"].includes(mention.form))) {
      errors.push(`${resolution.id}: incompatible form for a plural resolution`);
      invalidResolutionIds.add(resolution.id);
    }
    for (const candidate of resolution.candidates) {
      const entity = entities.get(candidate.entityId);
      if (!entity) {
        errors.push(`${resolution.id}: candidate refers to missing entity ${candidate.entityId}`);
        invalidResolutionIds.add(resolution.id);
      } else if (!mention.kindCandidates.includes(entity.kind)) {
        errors.push(`${resolution.id}: mention kind candidates exclude ${entity.kind} entity ${entity.id}`);
        invalidResolutionIds.add(resolution.id);
      }
      for (const basisMentionId of candidate.basisMentionIds) {
        if (!mentions.has(basisMentionId)) {
          errors.push(`${resolution.id}: candidate basis refers to missing mention ${basisMentionId}`);
          invalidResolutionIds.add(resolution.id);
        }
      }
    }
  }
  const missingMentionIds = [...mentions.keys()].filter((mentionId) => !byMention.has(mentionId)).sort();
  return {
    sourceId,
    mentions: mentions.size,
    resolved: resolutions.filter((resolution) => ["resolved", "joint", "distributive", "collective"].includes(resolution.status)).length,
    newEntities: resolutions.filter((resolution) => resolution.status === "new-entity").length,
    ambiguous: resolutions.filter((resolution) => resolution.status === "ambiguous").length,
    unresolved: resolutions.filter((resolution) => resolution.status === "unresolved").length,
    nonReferential: resolutions.filter((resolution) => resolution.status === "non-referential").length,
    misidentified: resolutions.filter((resolution) => resolution.status === "misidentified").length,
    missing: missingMentionIds.length,
    pending: pending.length,
    missingMentionIds,
    invalidResolutionIds: [...invalidResolutionIds].sort(),
    errors: errors.sort(),
  };
}

function entityTraceIssues(
  entities: Iterable<Entity>,
  mentions: ReadonlyMap<string, EntityMention>,
  resolutions: ReadonlyMap<string, IdentityResolution>,
  canonicalIds: ReadonlySet<string>,
  acceptedCreationResolutions: readonly IdentityResolution[] = [],
): string[] {
  const issues: string[] = [];
  for (const entity of entities) {
    if (entity.identityConsumption) {
      const basis = entity.identityConsumption, current = resolutions.get(basis.mentionId), mention = mentions.get(basis.mentionId);
      if (!canonicalIds.has(entity.id) || !mention || mention.sourceId !== basis.sourceId || !mention.kindCandidates.includes(entity.kind)
        || !current || current.id !== basis.resolutionId || contentHash(current) !== basis.resolutionRevisionHash || current.status !== "unresolved"
        || !acceptedCreationResolutions.some(r => basis.supersedesResolutionIds.includes(r.id) && r.entityId === entity.id && r.mentionId === basis.mentionId))
        issues.push(`Entity ${entity.id} quarantine lacks its retained creation and exact current unresolved source decision.`);
      // The label remains historical source evidence; it is not a claim of
      // resolved identity. Typed binding and consumer gates remain mandatory.
      continue;
    }
    const traces = [...mentions.values()].flatMap((mention) => {
      const resolution = resolutions.get(mention.id);
      return resolution
        && (resolution.status === "resolved" || resolution.status === "new-entity")
        && resolution.entityId === entity.id
        && mention.kindCandidates.includes(entity.kind)
        ? [{ mention, resolution }]
        : [];
    });
    const nameTrace = traces.find(({ mention }) => mention.surface === entity.canonicalName);
    if (!nameTrace) {
      issues.push(`Entity ${entity.id} canonicalName '${entity.canonicalName}' has no resolved source mention.`);
    } else if (!canonicalIds.has(entity.id)
      && nameTrace.resolution.status !== "new-entity"
      && !acceptedCreationResolutions.some((resolution) => {
        if (resolution.status !== "new-entity" || resolution.entityId !== entity.id) return false;
        const mention = mentions.get(resolution.mentionId);
        const current = resolutions.get(resolution.mentionId);
        return mention?.surface === entity.canonicalName
          && mention.kindCandidates.includes(entity.kind)
          && (current?.status === "resolved" || current?.status === "new-entity")
          && current.entityId === entity.id;
      })) {
      issues.push(`New entity ${entity.id} canonicalName must be established by a new-entity resolution.`);
    }
    entity.aliases.forEach((alias, index) => {
      const aliasTrace = traces.find(({ mention, resolution }) => mention.surface === alias && resolution.aliasType);
      if (!aliasTrace) issues.push(`Entity ${entity.id} alias '${alias}' at aliases.${index} has no alias-classified resolved mention.`);
    });
  }
  return issues;
}

/**
 * A later batch may legitimately supersede a creation decision with a normal
 * resolved decision once the pending entity becomes checkpointed. The current
 * ref remains authoritative for identity, while the accepted immutable
 * new-entity revision remains the provenance that established the entity.
 */
async function loadAcceptedNewEntityResolutions(
  workspaceRoot: string,
  sourceId: string,
  store = new EntityResolutionStore(workspaceRoot),
): Promise<IdentityResolution[]> {
  const summaries = (await store.listProposals(sourceId, "accepted"))
    .filter((summary) => summary.status === "new-entity");
  return Promise.all(summaries.map(async (summary) =>
    (await store.readProposal(sourceId, "accepted", summary.id)).payload));
}

async function sourceEntityCatalog(
  workspaceRoot: string,
  sourceId: string,
  compilerBatchId?: string,
): Promise<Array<{
  entity: Entity;
  status: "canonical" | "pending";
  availability: LexicalEntityResolutionCandidate["availability"];
}>> {
  const [canonical, pending, progress] = await Promise.all([
    sourceCanonicalEntities(workspaceRoot, sourceId),
    loadSourcePendingEntityProposals(workspaceRoot, sourceId),
    compilerBatchId ? new CompilerBatchStore(workspaceRoot).read(sourceId) : undefined,
  ]);
  const completedBatchIds = new Set(progress?.completedBatchIds ?? []);
  const catalog = new Map<string, {
    entity: Entity;
    status: "canonical" | "pending";
    availability: LexicalEntityResolutionCandidate["availability"];
  }>();
  for (const entity of canonical) {
    catalog.set(entity.id, { entity, status: "canonical", availability: "canonical" });
  }
  for (const entry of pending) {
    const availability = !compilerBatchId
      ? "pending" as const
      : entry.compilerBatchId === compilerBatchId
        ? "current-batch-pending" as const
        : entry.compilerBatchId && completedBatchIds.has(entry.compilerBatchId)
          ? "checkpointed-pending" as const
          : undefined;
    if (!availability) continue;
    const existing = catalog.get(entry.entity.id);
    if (existing?.availability === "canonical" || existing?.availability === "checkpointed-pending") continue;
    if (existing?.availability === "current-batch-pending" && availability === "pending") continue;
    catalog.set(entry.entity.id, { entity: entry.entity, status: "pending", availability });
  }
  return [...catalog.values()];
}

type PendingEntityProposalCatalogEntry = {
  proposalId: string;
  compilerBatchId?: string;
  entity: Entity;
  evidenceAssertionIds: Set<string>;
};

async function loadSourcePendingEntityProposals(
  workspaceRoot: string,
  sourceId: string,
): Promise<PendingEntityProposalCatalogEntry[]> {
  const proposals = new ProposalStore(workspaceRoot);
  const pending: PendingEntityProposalCatalogEntry[] = [];
  for (const summary of await proposals.list("pending", sourceId)) {
    if (summary.kind !== "entity") continue;
    const envelope = await proposals.readEnvelope("pending", summary.id);
    const entity = entitySchema.parse(envelope.payload);
    assertEvidenceExclusiveToSource(entity.evidence, sourceId, `Entity proposal ${summary.id}`);
    const assertions = evidenceAssertionSchema.array().parse(envelope.evidenceAssertions ?? []);
    const sourceIds = evidenceAssertionSourceIds(assertions);
    if (sourceIds.length && (sourceIds.length !== 1 || sourceIds[0] !== sourceId)) {
      throw new Error(`Entity proposal ${summary.id} has exact evidence outside source ${sourceId}.`);
    }
    const generatedBy = envelope.generatedBy;
    const batchId = generatedBy && typeof generatedBy === "object" && !Array.isArray(generatedBy)
      && typeof (generatedBy as Record<string, unknown>).compilerBatchId === "string"
      ? (generatedBy as Record<string, unknown>).compilerBatchId as string
      : undefined;
    pending.push({
      proposalId: summary.id,
      ...(batchId ? { compilerBatchId: batchId } : {}),
      entity,
      evidenceAssertionIds: new Set(assertions.map((assertion) => assertion.id)),
    });
  }
  return pending;
}

async function sourceCanonicalEntities(workspaceRoot: string, sourceId: string): Promise<Entity[]> {
  return (await new CanonicalModelStore(workspaceRoot).listEntities()).filter((entity) => {
    const matches = entity.evidence.some((reference) => reference.span.sourceId === sourceId);
    if (matches) assertEvidenceExclusiveToSource(entity.evidence, sourceId, `Canonical entity ${entity.id}`);
    return matches;
  });
}

function proposalIdentity(proposal: IdentityResolutionProposal): Omit<IdentityResolutionProposal, "createdAt"> {
  const { createdAt: _createdAt, ...identity } = proposal;
  return identity;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function writeImmutable(filePath: string, value: unknown): Promise<void> {
  const serialized = `${canonicalJson(value)}\n`;
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(filePath, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if ((await fs.readFile(filePath, "utf8")) !== serialized) {
      throw new Error(`Immutable identity resolution already exists with different content: ${filePath}`);
    }
  }
}

async function atomicJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${canonicalJson(value)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(temporary, filePath);
}
