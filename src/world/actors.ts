import { actorOutcomeShape, copyActorOutcome, hasActorOutcome } from "./actor-outcome.js";
import { conditionalExpressionUtterances, conditionalSpeechEnvelope } from "./conditional-expression.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalJson, contentHash } from "./canonical.js";
import type { CommitProposalResult, WorldEngine } from "./engine.js";
import { actionableKnowledgeClaimIds, KnowledgeProjector } from "./knowledge.js";
import { isCommunicatingKnowledgeSource } from "./knowledge-semantics.js";
import { worldStorageRoot } from "./paths.js";
import {
  actionInvocationSchema,
  eventAvailableToActor,
  type Predicate,
  evidenceRefSchema,
  eventProposalSchema,
  idSchema,
  knowledgeDeltaSchema,
  predicateSchema,
  storyTimeSchema,
  stateDeltaSchema,
  timeAdvanceSchema,
  type Entity,
  type NarrativeProgress,
  type StoryTime,
  type WorldState,
} from "./model.js";
import { applyStateDelta, evaluatePredicate, DEFAULT_STATE_FIELDS } from "./state.js";
import { identityConsumptionIssues } from "./identity-consumption.js";
import type { WorldModelContext } from "./engine.js";
import { committedHistory, experiencedCanonicalEvents, projectActorScene, realizedCanonicalEvents } from "./scene.js";
import { AmbiguousLegacySourceError, evidenceBelongsExclusivelyToSource, resolveCommitSourceId } from "./source-scope.js";
import { storyTimesOverlap } from "./time.js";
import {
  CHARACTER_ONTOLOGY_VERSION,
  characterOntologyModelFields,
  resolveCharacterOntology,
  type AppraisalEpisode,
  type CharacterDisposition,
  type DevelopmentEpisode,
  type EffectiveCharacterAppraisal,
  type EffectiveCharacterDisposition,
  type EffectiveDevelopmentEpisode,
} from "./character-ontology.js";
import {
  RELATIONSHIP_ONTOLOGY_VERSION,
  relationshipOntologyModelFields,
  resolveRelationshipOntology,
  type EffectiveRelationshipChange,
  type EffectiveRelationshipObligation,
  type EffectiveRelationshipStance,
  type RelationshipChangeEpisode,
  type RelationshipObligation,
  type RelationshipStance,
} from "./relationship-ontology.js";

export const actorCoordinationSchema = z.object({
  exclusiveParticipantIds: z.array(idSchema).max(32).default([]),
  consentActorIds: z.array(idSchema).max(32).default([]),
  authorityEntityIds: z.array(idSchema).max(32).default([]),
}).strict().superRefine((value, ctx) => {
  for (const [field, ids] of Object.entries(value) as Array<[keyof typeof value, string[]]>) {
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", path: [field], message: `${field} must contain unique IDs` });
    }
  }
});
export type ActorCoordination = z.infer<typeof actorCoordinationSchema>;

const goalActionSchema = z
  .object({
    title: z.string().min(1),
    participants: z.array(idSchema).optional(),
    preconditions: z.array(predicateSchema),
    proposedDelta: stateDeltaSchema,
    proposedKnowledge: knowledgeDeltaSchema.optional(),
    expressionCandidates: z.array(z.object({
      expressionId: idSchema,
      requiredKnowledgeClaimIds: z.array(idSchema).min(1).max(128),
      relationshipConditions: z.array(predicateSchema).max(32),
    }).strict()).min(1).max(16).optional(),
    ...actorOutcomeShape,
    action: actionInvocationSchema.optional(),
    timeAdvance: timeAdvanceSchema.optional(),
    coordination: actorCoordinationSchema.optional(),
  })
  .strict();

export const characterGoalSchema = z
  .object({
    id: idSchema,
    actorId: idSchema,
    description: z.string().min(1),
    priority: z.number().min(0).max(1),
    requiresKnowledge: z.array(idSchema),
    blockedByKnowledge: z.array(idSchema).optional(),
    targetIds: z.array(idSchema).optional(),
    activation: z
      .object({
        preconditions: z.array(predicateSchema).default([]),
        afterCanonicalEventIds: z.array(idSchema).default([]),
        /** Personal development gate; unlike world realization, the actor must have lived through the event. */
        afterExperiencedCanonicalEventIds: z.array(idSchema).optional(),
        storyWindow: storyTimeSchema.optional(),
      })
      .strict()
      .optional(),
    completion: z.array(predicateSchema).optional(),
    expiry: z.array(predicateSchema).optional(),
    milestones: z.array(z.object({
      id: idSchema,
      description: z.string().min(1),
      conditions: z.array(predicateSchema),
    }).strict()).optional(),
    candidateAction: goalActionSchema.optional(),
    actionPatterns: z.array(goalActionSchema).optional(),
    evidence: z.array(evidenceRefSchema).min(1),
  })
  .strict();
export type CharacterGoal = z.infer<typeof characterGoalSchema>;

export const characterDevelopmentPhaseSchema = z
  .object({
    id: idSchema,
    label: z.string().trim().min(1),
    activation: z
      .object({
        preconditions: z.array(predicateSchema).default([]),
        afterCanonicalEventIds: z.array(idSchema).default([]),
        afterExperiencedCanonicalEventIds: z.array(idSchema).default([]),
        requiresKnowledge: z.array(idSchema).default([]),
        storyWindow: storyTimeSchema.optional(),
      })
      .strict(),
    traitModifiers: z.record(z.string(), z.number().min(-2).max(2)).default({}),
    decisionBiasModifiers: z.record(z.string(), z.number().min(-2).max(2)).default({}),
    evidence: z.array(evidenceRefSchema).min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    const activation = value.activation;
    if (!activation.preconditions.length
      && !activation.afterCanonicalEventIds.length
      && !activation.afterExperiencedCanonicalEventIds.length
      && !activation.requiresKnowledge.length
      && !activation.storyWindow) {
      ctx.addIssue({
        code: "custom",
        message: "A development phase must have at least one state, event, knowledge, or story-time trigger",
        path: ["activation"],
      });
    }
  });
export type CharacterDevelopmentPhase = z.infer<typeof characterDevelopmentPhaseSchema>;

export const characterModelSchema = z
  .object({
    actorId: idSchema,
    traits: z.record(z.string(), z.number().min(-1).max(1)),
    decisionBiases: z.record(z.string(), z.number().min(-1).max(1)),
    developmentPhases: z.array(characterDevelopmentPhaseSchema).optional(),
    ...characterOntologyModelFields,
    ...relationshipOntologyModelFields,
    evidence: z.array(evidenceRefSchema).min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = value.developmentPhases?.map((phase) => phase.id) ?? [];
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", message: "Character development phase IDs must be unique", path: ["developmentPhases"] });
    }
    const semanticCollections = [
      ["dispositions", value.dispositions ?? []],
      ["appraisalEpisodes", value.appraisalEpisodes ?? []],
      ["developmentEpisodes", value.developmentEpisodes ?? []],
    ] as const;
    const hasCharacterOntology = semanticCollections.some(([, items]) => items.length > 0);
    if (hasCharacterOntology && value.ontologyVersion !== CHARACTER_ONTOLOGY_VERSION) {
      ctx.addIssue({
        code: "custom",
        message: `Structured character semantics require ontologyVersion '${CHARACTER_ONTOLOGY_VERSION}'`,
        path: ["ontologyVersion"],
      });
    }
    if (value.ontologyVersion === CHARACTER_ONTOLOGY_VERSION && !hasCharacterOntology) {
      ctx.addIssue({
        code: "custom",
        message: `A ${CHARACTER_ONTOLOGY_VERSION} model must contain at least one disposition, appraisal, or development episode`,
        path: ["ontologyVersion"],
      });
    }
    for (const [field, items] of semanticCollections) {
      const itemIds = items.map((item) => item.id);
      if (new Set(itemIds).size !== itemIds.length) {
        ctx.addIssue({ code: "custom", message: `${field} IDs must be unique`, path: [field] });
      }
    }
    const relationshipCollections = [
      ["relationshipStances", value.relationshipStances ?? []],
      ["relationshipObligations", value.relationshipObligations ?? []],
      ["relationshipChanges", value.relationshipChanges ?? []],
    ] as const;
    const hasRelationshipOntology = relationshipCollections.some(([, items]) => items.length > 0);
    if (hasRelationshipOntology && value.relationshipOntologyVersion !== RELATIONSHIP_ONTOLOGY_VERSION) {
      ctx.addIssue({
        code: "custom",
        message: `Structured relationship semantics require relationshipOntologyVersion '${RELATIONSHIP_ONTOLOGY_VERSION}'`,
        path: ["relationshipOntologyVersion"],
      });
    }
    if (value.relationshipOntologyVersion === RELATIONSHIP_ONTOLOGY_VERSION && !hasRelationshipOntology) {
      ctx.addIssue({
        code: "custom",
        message: `A ${RELATIONSHIP_ONTOLOGY_VERSION} model must contain at least one stance, obligation, or change episode`,
        path: ["relationshipOntologyVersion"],
      });
    }
    for (const [field, items] of relationshipCollections) {
      const itemIds = items.map((item) => item.id);
      if (new Set(itemIds).size !== itemIds.length) {
        ctx.addIssue({ code: "custom", message: `${field} IDs must be unique`, path: [field] });
      }
    }
    if (value.ontologyVersion === CHARACTER_ONTOLOGY_VERSION) {
      for (const [field, record] of [["traits", value.traits], ["decisionBiases", value.decisionBiases]] as const) {
        const unnamespaced = Object.keys(record).filter((key) => !key.startsWith("legacy:"));
        if (unnamespaced.length) {
          ctx.addIssue({
            code: "custom",
            message: `V2 character models may retain free-form ${field} only under an explicit legacy: namespace; use registered dispositions for new semantics`,
            path: [field],
          });
        }
      }
      value.developmentPhases?.forEach((phase, phaseIndex) => {
        for (const [field, record] of [["traitModifiers", phase.traitModifiers], ["decisionBiasModifiers", phase.decisionBiasModifiers]] as const) {
          if (Object.keys(record).some((key) => !key.startsWith("legacy:"))) {
            ctx.addIssue({
              code: "custom",
              message: `V2 development phases may modify only explicit legacy: keys; use DevelopmentEpisode plus registered dispositions for new semantics`,
              path: ["developmentPhases", phaseIndex, field],
            });
          }
        }
      });
    }
  });
export type CharacterModel = z.infer<typeof characterModelSchema>;

export type EffectiveCharacterModel = {
  actorId: string;
  traits: Record<string, number>;
  decisionBiases: Record<string, number>;
  activePhaseIds: string[];
  legacyDimensions: Record<string, number>;
  dispositions: EffectiveCharacterDisposition[];
  appraisals: EffectiveCharacterAppraisal[];
  developmentEpisodes: EffectiveDevelopmentEpisode[];
  relationshipStances: EffectiveRelationshipStance[];
  relationshipObligations: EffectiveRelationshipObligation[];
  relationshipChanges: EffectiveRelationshipChange[];
};

export function resolveCharacterModel(
  model: CharacterModel,
  input: {
    state: WorldState;
    knownClaimIds: ReadonlySet<string>;
    realizedCanonicalEventIds: ReadonlySet<string>;
    experiencedCanonicalEventIds: ReadonlySet<string>;
    storyTime?: StoryTime;
  },
): EffectiveCharacterModel {
  const traits = { ...model.traits };
  const decisionBiases = { ...model.decisionBiases };
  const activePhaseIds: string[] = [];
  for (const phase of model.developmentPhases ?? []) {
    const activation = phase.activation;
    const active = activation.preconditions.every((predicate) => evaluatePredicate(input.state, predicate))
      && activation.afterCanonicalEventIds.every((eventId) => input.realizedCanonicalEventIds.has(eventId))
      && activation.afterExperiencedCanonicalEventIds.every((eventId) => input.experiencedCanonicalEventIds.has(eventId))
      && activation.requiresKnowledge.every((claimId) => input.knownClaimIds.has(claimId))
      && (!activation.storyWindow || goalStoryWindowActive(
        input.storyTime,
        activation.storyWindow,
        input.realizedCanonicalEventIds,
      ));
    if (!active) continue;
    activePhaseIds.push(phase.id);
    applyModifiers(traits, phase.traitModifiers);
    applyModifiers(decisionBiases, phase.decisionBiasModifiers);
  }
  const ontology = resolveCharacterOntology({ ...model, traits, decisionBiases }, input);
  const relationships = resolveRelationshipOntology(model, input);
  return { actorId: model.actorId, traits, decisionBiases, activePhaseIds, ...ontology, ...relationships };
}

export type { AppraisalEpisode, CharacterDisposition, DevelopmentEpisode };
export type { RelationshipChangeEpisode, RelationshipObligation, RelationshipStance };

export type GoalActivation = {
  active: boolean;
  complete: boolean;
  expired: boolean;
  reasons: string[];
};

/** True only when a goal can represent change across time, not merely a static wish. */
export function characterGoalHasDevelopmentBoundary(goal: CharacterGoal): boolean {
  return Boolean(
    goal.requiresKnowledge.length
    || goal.blockedByKnowledge?.length
    || goal.activation?.preconditions.length
    || goal.activation?.afterCanonicalEventIds.length
    || goal.activation?.afterExperiencedCanonicalEventIds?.length
    || goal.activation?.storyWindow
    || goal.completion?.length
    || goal.expiry?.length
    || goal.milestones?.some((milestone) => milestone.conditions.length),
  );
}

export function evaluateCharacterGoal(
  goal: CharacterGoal,
  input: {
    state: WorldState;
    knownClaimIds: ReadonlySet<string>;
    realizedCanonicalEventIds?: ReadonlySet<string>;
    experiencedCanonicalEventIds?: ReadonlySet<string>;
    storyTime?: StoryTime;
    entities?: ReadonlyMap<string, Entity>;
    identityCatalog?: Partial<WorldModelContext>;
  },
): GoalActivation {
  const reasons: string[] = [];
  const identityIssues = input.entities ? identityConsumptionIssues(goal, input.entities, new Map(DEFAULT_STATE_FIELDS.map(s => [s.key, s])), input.identityCatalog) : [];
  if (identityIssues.length) return { active: false, complete: false, expired: false, reasons: identityIssues.map(i => `${i.code}: ${i.message}`) };
  const complete = Boolean(goal.completion?.length && goal.completion.every((predicate) => evaluatePredicate(input.state, predicate)));
  // An event-relative expiry with no delay is settled by the branch's
  // realized prefix. Calendar comparison cannot order a relative label.
  const expired = Boolean(goal.expiry?.some(predicate => {
    if (predicate.op === "story-time-at-or-after" && predicate.time.kind === "relative"
      && !predicate.time.offset && (predicate.time.relation === "during" || predicate.time.relation === "after")) {
      return input.realizedCanonicalEventIds?.has(predicate.time.anchorEventId) === true;
    }
    return evaluatePredicate(input.state, predicate);
  }));
  if (complete) reasons.push("completion conditions are satisfied");
  if (expired) reasons.push("an expiry condition is satisfied");
  const missingKnowledge = goal.requiresKnowledge.filter((claimId) => !input.knownClaimIds.has(claimId));
  if (missingKnowledge.length) reasons.push(`missing knowledge: ${missingKnowledge.join(", ")}`);
  const blockedKnowledge = (goal.blockedByKnowledge ?? []).filter((claimId) => input.knownClaimIds.has(claimId));
  if (blockedKnowledge.length) reasons.push(`blocked by knowledge: ${blockedKnowledge.join(", ")}`);
  const activationPredicates = goal.activation?.preconditions ?? [];
  const failedActivation = activationPredicates.filter((predicate) => !evaluatePredicate(input.state, predicate));
  if (failedActivation.length) reasons.push(`${failedActivation.length} activation condition(s) are false`);
  const missingParents = (goal.activation?.afterCanonicalEventIds ?? []).filter((eventId) =>
    !input.realizedCanonicalEventIds?.has(eventId));
  if (missingParents.length) reasons.push(`waiting for canonical anchor(s): ${missingParents.join(", ")}`);
  const missingExperiences = (goal.activation?.afterExperiencedCanonicalEventIds ?? []).filter((eventId) =>
    !input.experiencedCanonicalEventIds?.has(eventId));
  if (missingExperiences.length) reasons.push(`waiting for personally experienced canonical anchor(s): ${missingExperiences.join(", ")}`);
  const storyWindowActive = !goal.activation?.storyWindow || goalStoryWindowActive(
    input.storyTime,
    goal.activation.storyWindow,
    input.realizedCanonicalEventIds,
  );
  if (!storyWindowActive) {
    reasons.push("goal story window does not overlap the active scene");
  }
  return {
    active: !complete && !expired && !missingKnowledge.length && !blockedKnowledge.length
      && !failedActivation.length && !missingParents.length
      && !missingExperiences.length
      && storyWindowActive,
    complete,
    expired,
    reasons,
  };
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export type ActorArtifactKind = "goals" | "models";
export type ActorRevisionRef = { id: string; hash: string };
type StoredActorRef = { version: 1; id: string; hash: string; updatedAt: string };

export class ActorModelStore {
  readonly root: string;
  constructor(workspaceRoot: string) {
    this.root = path.join(worldStorageRoot(workspaceRoot), "canon", "actors");
  }

  async putGoal(input: CharacterGoal): Promise<void> {
    const goal = characterGoalSchema.parse(input);
    await this.put("goals", goal.id, goal);
  }

  async putModel(input: CharacterModel): Promise<void> {
    const model = characterModelSchema.parse(input);
    await this.put("models", model.actorId, model);
  }

  async ensureGoalRevision(input: CharacterGoal): Promise<void> {
    const goal = characterGoalSchema.parse(input);
    await writeImmutable(this.revisionPath("goals", safeId(goal.id), contentHash(goal)), goal);
  }

  async ensureModelRevision(input: CharacterModel): Promise<void> {
    const model = characterModelSchema.parse(input);
    await writeImmutable(this.revisionPath("models", safeId(model.actorId), contentHash(model)), model);
  }

  async listGoals(actorId?: string): Promise<CharacterGoal[]> {
    const all = await this.list("goals", characterGoalSchema);
    return actorId ? all.filter((goal) => goal.actorId === actorId) : all;
  }

  async getModel(actorId: string): Promise<CharacterModel | null> {
    try {
      return await this.get("models", actorId, characterModelSchema);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async listModels(): Promise<CharacterModel[]> {
    return this.list("models", characterModelSchema);
  }

  getGoalRevision(id: string, hash: string): Promise<CharacterGoal> {
    return this.getRevision("goals", id, hash, characterGoalSchema);
  }

  getModelRevision(id: string, hash: string): Promise<CharacterModel> {
    return this.getRevision("models", id, hash, characterModelSchema);
  }

  async currentRevision(kind: ActorArtifactKind, idInput: string): Promise<ActorRevisionRef | null> {
    const id = safeId(idInput);
    const ref = await this.readRef(kind, id);
    if (ref) return { id, hash: ref.hash };
    const legacy = await this.readLegacy(kind, id);
    return legacy === null ? null : { id, hash: contentHash(legacy) };
  }

  async removeGoal(id: string): Promise<void> { await this.removeCurrent("goals", id); }
  async removeModel(actorId: string): Promise<void> { await this.removeCurrent("models", actorId); }

  private async put(kind: ActorArtifactKind, idInput: string, value: unknown): Promise<void> {
    const id = safeId(idInput);
    await this.migrateLegacy(kind, id);
    const hash = contentHash(value);
    await writeImmutable(this.revisionPath(kind, id, hash), value);
    await atomicJson(this.refPath(kind, id), { version: 1, id, hash, updatedAt: new Date().toISOString() } satisfies StoredActorRef);
  }

  private async get<T>(kind: ActorArtifactKind, idInput: string, schema: z.ZodType<T>): Promise<T> {
    const id = safeId(idInput);
    const ref = await this.readRef(kind, id);
    if (ref) return this.getRevision(kind, id, ref.hash, schema);
    const legacy = await this.readLegacy(kind, id);
    if (legacy === null) throw Object.assign(new Error(`Actor ${kind} artifact not found: ${id}`), { code: "ENOENT" });
    return schema.parse(legacy);
  }

  private async getRevision<T>(kind: ActorArtifactKind, idInput: string, hash: string, schema: z.ZodType<T>): Promise<T> {
    const id = safeId(idInput);
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid actor artifact revision hash: ${hash}`);
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readFile(this.revisionPath(kind, id, hash), "utf8")) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const legacy = await this.readLegacy(kind, id);
      if (legacy === null || contentHash(legacy) !== hash) {
        throw Object.assign(new Error(`Actor ${kind} revision not found: ${id}@${hash}`), { code: "ENOENT" });
      }
      raw = legacy;
    }
    const value = schema.parse(raw);
    if (contentHash(value) !== hash) throw new Error(`Corrupt actor ${kind} revision ${id}@${hash}`);
    return value;
  }

  private async list<T>(kind: ActorArtifactKind, schema: z.ZodType<T>): Promise<T[]> {
    const ids = new Set<string>();
    for (const directory of [path.join(this.root, kind, "refs"), path.join(this.root, kind)]) {
      try {
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith(".json")) ids.add(entry.name.slice(0, -5));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const values: T[] = [];
    for (const id of [...ids].sort()) values.push(await this.get(kind, id, schema));
    return values;
  }

  private async removeCurrent(kind: ActorArtifactKind, idInput: string): Promise<void> {
    const id = safeId(idInput);
    await this.migrateLegacy(kind, id);
    await fs.rm(this.refPath(kind, id), { force: true });
  }

  private async migrateLegacy(kind: ActorArtifactKind, id: string): Promise<void> {
    const legacy = await this.readLegacy(kind, id);
    if (legacy === null) return;
    await writeImmutable(this.revisionPath(kind, id, contentHash(legacy)), legacy);
    await fs.rm(this.legacyPath(kind, id), { force: true });
  }

  private refPath(kind: ActorArtifactKind, id: string): string { return path.join(this.root, kind, "refs", `${id}.json`); }
  private revisionPath(kind: ActorArtifactKind, id: string, hash: string): string { return path.join(this.root, kind, "revisions", id, `${hash}.json`); }
  private legacyPath(kind: ActorArtifactKind, id: string): string { return path.join(this.root, kind, `${id}.json`); }

  private async readRef(kind: ActorArtifactKind, id: string): Promise<StoredActorRef | null> {
    try {
      const value = JSON.parse(await fs.readFile(this.refPath(kind, id), "utf8")) as StoredActorRef;
      if (value.version !== 1 || value.id !== id || !/^[a-f0-9]{64}$/.test(value.hash)) throw new Error(`Invalid actor artifact ref: ${kind}/${id}`);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async readLegacy(kind: ActorArtifactKind, id: string): Promise<unknown | null> {
    try { return JSON.parse(await fs.readFile(this.legacyPath(kind, id), "utf8")) as unknown; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
}

async function writeImmutable(filePath: string, value: unknown): Promise<void> {
  const serialized = `${canonicalJson(value)}\n`;
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(filePath, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if ((await fs.readFile(filePath, "utf8")) !== serialized) throw new Error(`Actor artifact revision collision: ${filePath}`);
  }
}

async function atomicJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${canonicalJson(value)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(temporary, filePath);
}

export const actorCandidateSourceSchema = z.enum(["compiled-action", "model-reasoner", "injected"]);
export type ActorCandidateSource = z.infer<typeof actorCandidateSourceSchema>;

export const actorSalienceTraceSchema = z.object({
  tier: z.number().int().min(0).max(4),
  dueNormCount: z.number().int().nonnegative(),
  dueProcessCount: z.number().int().nonnegative(),
  latestEventParticipant: z.boolean(),
  currentScene: z.boolean(),
  goalPriority: z.number().finite().min(0).max(1),
  cooldownPenalty: z.number().finite().min(0).max(1),
}).strict();
export type ActorSalienceTrace = z.infer<typeof actorSalienceTraceSchema>;

export const actorProposalCandidateSchema = z.object({
  proposal: eventProposalSchema,
  priority: z.number().finite().min(0).max(1),
  goalId: idSchema,
  candidateSource: actorCandidateSourceSchema.optional(),
  salience: actorSalienceTraceSchema.optional(),
  coordination: actorCoordinationSchema.optional(),
}).strict();
export type ActorProposalCandidate = z.infer<typeof actorProposalCandidateSchema>;

export type ActorProposalSource = (input: {
  branchId: string;
  commitId: string;
  /** Host-owned selection budget; a source must rank before any model calls. */
  maxActors?: number;
  /** Hard cap on logical model-reasoner calls for this refresh. */
  maxModelCalls?: number;
}) => Promise<readonly ActorProposalCandidate[]> | readonly ActorProposalCandidate[];

export type DeterministicActorProposalOptions = {
  excludedActorIds?: ReadonlySet<string>;
  /** Host-only diagnostics for failed entry probes. Never sent to a player. */
  onFiltered?: (actorId: string, goalId: string, reason: string) => void;
  /** Additional host selection constraints, checked after engine validation but
   * before actor deduplication. Rejections share the original preview budget. */
  acceptCandidate?: (candidate: ActorProposalCandidate, preview: CommitProposalResult) => boolean | Promise<boolean>;
};

export function deterministicActorProposalSource(engine: WorldEngine, actors: ActorModelStore, options: DeterministicActorProposalOptions = {}): ActorProposalSource {
  const excludedActorIds = new Set(options.excludedActorIds ?? []);
  if (engine.controlledActorId) excludedActorIds.add(engine.controlledActorId);
  const knowledge = new KnowledgeProjector(engine);
  return async ({ branchId, commitId, maxActors }) => {
    const candidates: ActorProposalCandidate[] = [];
    const [context, state, history] = await Promise.all([
      engine.contextForCommit(commitId),
      engine.projector.project(commitId),
      committedHistory(engine, commitId),
    ]);
    const projection = await engine.projections.project(commitId);
    let activeSourceId: string | undefined;
    try {
      activeSourceId = await resolveCommitSourceId(engine, context, commitId, undefined, "Actor scheduler");
    } catch (error) {
      // Automatic NPC policy has no authority to choose between novels for an
      // unscoped legacy branch. Disable it without turning a valid player
      // commit into a background error.
      if (error instanceof AmbiguousLegacySourceError) return [];
      throw error;
    }
    const belongsToActiveWorld = (evidence: Parameters<typeof evidenceBelongsExclusivelyToSource>[0]) => activeSourceId
      ? evidenceBelongsExclusivelyToSource(evidence, activeSourceId)
      : evidence.length === 0;
    const actorHistory = history.filter(entry => !entry.event.evidence.length || belongsToActiveWorld(entry.event.evidence));
    const realizedCanonicalEventIds = realizedCanonicalEvents(actorHistory);
    const lastPlayer = [...actorHistory].reverse().find(({ event }) => event.actorId
      && (event.proposalSource === "player" || (!event.proposalSource && event.actorId === engine.controlledActorId)))?.event;
    const initiatingActorId = lastPlayer?.actorId;
    const scene = initiatingActorId ? await projectActorScene(engine, initiatingActorId, commitId, activeSourceId) : undefined;
    const localActors = new Set(scene?.presentEntityIds);
    const remoteResponders = new Set((lastPlayer?.spokenUtterances ?? []).filter(line => line.channelBinding).flatMap(line => line.addresseeIds));
    const goals = (context.actorGoals ?? await actors.listGoals())
      .filter(goal => goal.actorId !== initiatingActorId && !excludedActorIds.has(goal.actorId) && belongsToActiveWorld(goal.evidence));
    const knowledgeByActor = new Map<string, ReadonlySet<string>>();
    for (const goal of goals) {
      const entity = context.entities.get(goal.actorId);
      if (!entity || entity.kind !== "character" || !belongsToActiveWorld(entity.evidence)) continue;
      const remote = Boolean(initiatingActorId && !localActors.has(goal.actorId) && !remoteResponders.has(goal.actorId));
      const responseTo = !remote && lastPlayer && eventAvailableToActor(lastPlayer, goal.actorId) ? lastPlayer.eventId : undefined;
      const actions = [goal.candidateAction, ...(goal.actionPatterns ?? [])].map(action =>
        action && action.preconditions.every(p => evaluatePredicate(state, p)) && actorActionHasMaterialEffect(action)
          && (!remote || independentWork(goal, action, state, context)) ? action : undefined);
      if (!actions.some(Boolean)) {
        if (!options.onFiltered) continue;
        const patterns = [goal.candidateAction, ...(goal.actionPatterns ?? [])].filter(action => action !== undefined);
        options.onFiltered?.(goal.actorId, goal.id, !patterns.length ? "no compiled action"
          : !patterns.some(actorActionHasMaterialEffect) ? "no material effect" : "unmet action preconditions or locality");
        continue;
      }
      const experiencedCanonicalEventIds = experiencedCanonicalEvents(actorHistory, goal.actorId, context.events);
      let known = knowledgeByActor.get(goal.actorId);
      if (!known) {
        known = actionableKnowledgeClaimIds(await knowledge.view(goal.actorId, commitId), activeSourceId);
        knowledgeByActor.set(goal.actorId, known);
      }
      const activation = evaluateCharacterGoal(goal, { entities: context.entities, identityCatalog: context,
        state,
        knownClaimIds: known,
        realizedCanonicalEventIds,
        experiencedCanonicalEventIds,
        storyTime: state.logicalTime.storyTime,
      });
      if (!activation.active || !goalSupportedInCurrentPhase(goal, actorHistory, goal.actorId)) {
        options.onFiltered?.(goal.actorId, goal.id, activation.reasons.join(", ") || "no evidence in current phase");
        continue;
      }
      for (const [actionIndex, action] of actions.entries()) {
        if (!action) continue;
        const reacting = initiatingActorId && !remote;
        if (reacting && !actorActionIsLocal(action, goal.actorId, initiatingActorId, localActors, state, context.entities)) continue;
        const spokenUtterances = conditionalExpressionUtterances(goal, actionIndex, context, projection);
        if (!spokenUtterances) {
          options.onFiltered?.(goal.actorId, goal.id, "expression conditions not satisfied");
          continue;
        }
        const speechEnvelope = conditionalSpeechEnvelope(spokenUtterances, context, projection);
        if (reacting && !localActors.has(goal.actorId) && !speechEnvelope) continue;
        const actionParticipants = action.participants ?? (reacting ? goal.targetIds ?? (responseTo ? [initiatingActorId] : []) : []);
        // Physical presence only enumerates people. Keep an explicitly
        // referenced option for a self-only choice, without granting custody.
        const referencedOption = (id: string) => {
          const [op] = action.proposedDelta.operations;
          if (action.action?.lane !== "schema-bound" || action.proposedDelta.operations.length !== 1
            || !op || !("entityId" in op) || op.entityId !== goal.actorId) return false;
          const kind = context.entities.get(id)?.kind;
          const field = kind === "artifact" && op.op === "add-member" && op.member === id
            && ["character.resourceRequests", "character.resourceBids"].includes(op.field) ? "character.resourceNeeds"
            : kind === "location" && op.op === "set" && op.value === id && op.field === "character.priorityDestination"
              ? "character.proposedDestinations" : undefined;
          return field && action.preconditions.some(p => p.op === "entity-in" && p.entityId === goal.actorId && p.field === field && p.member === id);
        };
        const participants = [...new Set([goal.actorId, ...actionParticipants])]
          .filter(id => !reacting || id === goal.actorId || localActors.has(id) || id === initiatingActorId || referencedOption(id));
        const proposalId = `goal-${contentHash({ goalId: goal.id, actionIndex, branchId, commitId }).slice(0, 24)}`;
        const progress: NarrativeProgress = {
          version: 1,
          channels: actorActionProgressChannels(action),
          threadIds: [`goal-${goal.id}`],
          noveltyKey: responseTo ? "actor-goal:" + goal.id + ":" + responseTo : "standalone-goal:" + goal.id + ":" + commitId,
          outcome: "succeeded",
        };
        candidates.push({
          goalId: goal.id,
          priority: goal.priority,
          candidateSource: "compiled-action",
          coordination: normalizeActorCoordination(goal.actorId, action.coordination),
          proposal: {
            proposalId,
            branchId,
            expectedParentCommit: commitId,
            source: "actor",
            actorId: goal.actorId,
            title: action.title,
            ...(spokenUtterances.length ? { spokenUtterances } : {}),
            participants: [...new Set([...participants, ...(speechEnvelope?.participants ?? [])])],
            participantPresence: speechEnvelope?.participantPresence ?? (reacting ? participants
              .filter((participantId) => context.entities.get(participantId)?.kind === "character")
              .map((entityId) => ({ entityId, mode: "physical" as const })) : [{ entityId: goal.actorId, mode: "physical" }]),
            proposedTime: state.logicalTime.storyTime ?? { kind: "unknown" },
            preconditions: action.preconditions,
            proposedDelta: action.proposedDelta,
            ...(action.proposedKnowledge ? { proposedKnowledge: action.proposedKnowledge } : {}),
            ...copyActorOutcome(action),
            ...(action.timeAdvance ? { timeAdvance: structuredClone(action.timeAdvance) } : {}),
            ...(action.action ? { action: structuredClone(action.action) } : {}),
            ...(responseTo ? { causalRelations: [{
              fromEventId: responseTo,
              type: "causes" as const,
              operationality: "contributory" as const,
              description: "Response to a player event involving this actor",
            }] } : {}),
            causalParents: responseTo ? [responseTo] : [],
            evidence: goal.evidence,
            progress,
          },
        });
      }
    }
    return selectExecutableActorCandidates(engine, candidates, maxActors, options);
  };
}

/** A distant local need can drive work without turning a player's unrelated act into its cause.
 * Communication, joint work and repeated production need their own channel, process or activity. */
function independentWork(goal: CharacterGoal, action: z.infer<typeof goalActionSchema>, state: WorldState, context: WorldModelContext) {
  const actor = goal.actorId, location = state.values[actor]?.["character.location"];
  if (state.values[actor]?.["character.alive"] !== true || typeof location !== "string"
    || !action.proposedDelta.operations.length || action.expressionCandidates?.length || action.proposedKnowledge?.operations.length
    || hasActorOutcome(action) || action.timeAdvance || action.coordination
    || goal.activation?.afterCanonicalEventIds.length || !goal.completion?.length) return false;
  const local = (id: string) => id === actor || id === location || (state.values[id]?.["artifact.owner"] === actor
    && (state.values[id]?.["artifact.location"] === undefined || state.values[id]?.["artifact.location"] === location));
  const observable = (predicate: Predicate): boolean => {
    if (predicate.op === "any" || predicate.op === "all") return predicate.items.every(observable);
    if (predicate.op === "not") return observable(predicate.item);
    if (!("entityId" in predicate) || !local(predicate.entityId)) return false;
    const visibility = context.stateSchema.get(predicate.field).visibility;
    return visibility === "public" || (predicate.entityId === actor && visibility === "self")
      || (predicate.entityId !== location && visibility === "owner");
  };
  if (![...(goal.targetIds ?? []), ...(action.participants ?? [])].every(local)
    || !actorActionIsLocal(action, actor, actor, new Set(), state, context.entities)
    || action.proposedDelta.operations.some(op => !("entityId" in op) || !local(op.entityId))
    || (action.action?.lane === "schema-bound" && (action.action.channelBinding
      || action.action.roleBindings.some(binding => !binding.entityIds.every(local))))
    || (action.action?.lane === "ad-hoc" && action.action.footprint.reads.some(read => !local(read.entityId)))) return false;
  try {
    if (![...(goal.activation?.preconditions ?? []), ...action.preconditions, ...goal.completion, ...(goal.expiry ?? [])].every(observable)) return false;
    const after = applyStateDelta(state, action.proposedDelta, context.stateSchema, context.entities, context.rules);
    return goal.completion.every(predicate => evaluatePredicate(after, predicate));
  } catch {
    // Invalid or unregistered operations cannot confer authority to act off scene.
    return false;
  }
}

export function actorActionHasMaterialEffect(action: z.infer<typeof goalActionSchema>): boolean {
  return hasActorOutcome(action) || action.proposedDelta.operations.length > 0
    || Boolean(action.expressionCandidates?.length)
    || (action.proposedKnowledge?.operations.length ?? 0) > 0;
}

function actorActionProgressChannels(action: z.infer<typeof goalActionSchema>): NarrativeProgress["channels"] {
  const channels: NarrativeProgress["channels"] = ["thread", "consequence"];
  if (action.proposedKnowledge?.operations.length) channels.unshift("knowledge");
  if (action.proposedDelta.operations.length) channels.unshift("state");
  return channels;
}

export function normalizeActorCoordination(
  actorId: string,
  value?: ActorCoordination,
): ActorCoordination {
  return actorCoordinationSchema.parse({
    exclusiveParticipantIds: [...new Set([actorId, ...(value?.exclusiveParticipantIds ?? [])])].sort(),
    consentActorIds: [...new Set(value?.consentActorIds ?? [])].sort(),
    authorityEntityIds: [...new Set(value?.authorityEntityIds ?? [])].sort(),
  });
}

export class ActorAlternativeBudgetError extends Error {
  constructor(rejected: readonly string[]) {
    super(`ACTOR_ALTERNATIVE_BUDGET_EXHAUSTED: 64 read-only previews cannot establish the requested actor selection. Preserve the committed head and stop this task; do not retry unchanged, raise the limit, guess an action, or infer that no legal driver exists. Host review must narrow the candidate scope. Rejected candidates: ${rejected.join(", ")}`);
    this.name = "ActorAlternativeBudgetError";
  }
}

/** Rank legal alternatives, with a bounded read-only engine search before actor deduplication. */
async function selectExecutableActorCandidates(engine: WorldEngine, candidates: readonly ActorProposalCandidate[], maxActors: number | undefined,
  { acceptCandidate, onFiltered }: DeterministicActorProposalOptions): Promise<ActorProposalCandidate[]> {
  const limit = maxActors ?? 32;
  if (!Number.isInteger(limit) || limit < 0 || limit > 32) throw new Error("Actor source maxActors must be an integer between 0 and 32");
  const selected: ActorProposalCandidate[] = [], seen = new Set<string>();
  const rejected: string[] = [];
  let previews = 0;
  for (const candidate of [...candidates].sort((a, b) => b.priority - a.priority || a.proposal.proposalId.localeCompare(b.proposal.proposalId))) {
    if (selected.length >= limit) break;
    const actorId = candidate.proposal.actorId;
    if (!actorId || seen.has(actorId)) continue;
    if (previews >= 64) {
      // maxActors is a ceiling, not a requirement to find that many actors.
      // Already validated higher-ranked choices remain usable without claiming exhaustive search.
      if (selected.length) return selected;
      throw new ActorAlternativeBudgetError(rejected);
    }
    previews++;
    const result = await engine.previewProposal(candidate.proposal);
    if (!result.report.accepted) {
      const reason = result.report.errors.map(issue => issue.code).join("|");
      onFiltered?.(actorId, candidate.goalId, reason);
      rejected.push(`${candidate.proposal.proposalId}[${reason}]`);
      continue;
    }
    if (acceptCandidate && !await acceptCandidate(candidate, result)) {
      onFiltered?.(actorId, candidate.goalId, "host selection constraint");
      rejected.push(`${candidate.proposal.proposalId}[HOST_SELECTION_CONSTRAINT]`);
      continue;
    }
    seen.add(actorId);
    selected.push(candidate);
  }
  return selected;
}

export function goalSupportedInCurrentPhase(
  goal: CharacterGoal,
  history: Awaited<ReturnType<typeof committedHistory>>,
  actorId: string,
): boolean {
  if (goal.activation || goal.requiresKnowledge.length > 0) return true;
  if (history.some((entry) => entry.event.progress?.threadIds.includes(`goal-${goal.id}`))) return true;
  return [...history].reverse().slice(0, 12).some((entry) =>
    entry.event.participants.includes(actorId)
    && entry.event.evidence.some((eventEvidence) => goal.evidence.some((goalEvidence) => evidenceOverlaps(eventEvidence, goalEvidence))));
}

function evidenceOverlaps(
  left: CharacterGoal["evidence"][number],
  right: CharacterGoal["evidence"][number],
): boolean {
  return left.span.sourceId === right.span.sourceId
    && left.span.startLine <= right.span.endLine
    && left.span.endLine >= right.span.startLine;
}

function actorActionIsLocal(
  action: NonNullable<CharacterGoal["candidateAction"]>,
  actorId: string,
  initiatingActorId: string,
  localActors: ReadonlySet<string>,
  state: WorldState,
  entities: ReadonlyMap<string, Pick<Entity, "kind">>,
): boolean {
  const localCharacters = new Set([actorId, initiatingActorId, ...localActors]);
  for (const participantId of action.participants ?? []) {
    if (entities.get(participantId)?.kind === "character" && !localCharacters.has(participantId)) return false;
  }
  const actorLocation = state.values[actorId]?.["character.location"];
  for (const operation of action.proposedDelta.operations) {
    if (operation.op === "activate-rule" || operation.op === "deactivate-rule") return false;
    const targetKind = entities.get(operation.entityId)?.kind;
    if (targetKind === "character" && operation.entityId !== actorId) return false;
    if (targetKind === "artifact" && state.values[operation.entityId]?.["artifact.owner"] !== actorId) return false;
    if (targetKind === "location" && operation.entityId !== actorLocation) return false;
    if (targetKind !== "character" && targetKind !== "artifact" && targetKind !== "location") return false;
    if (operation.op === "set" && typeof operation.value === "string") {
      const referencedKind = entities.get(operation.value)?.kind;
      if (referencedKind === "character" && !localCharacters.has(operation.value)) return false;
    }
    if ((operation.op === "add-member" || operation.op === "remove-member")
      && entities.get(operation.member)?.kind === "character"
      && !localCharacters.has(operation.member)) return false;
  }
  for (const operation of action.proposedKnowledge?.operations ?? []) {
    if (!localCharacters.has(operation.actorId)) return false;
    if (operation.op === "learn" && operation.sourceActorId) {
      const source = entities.get(operation.sourceActorId);
      if (!isCommunicatingKnowledgeSource(source)
        || (source.kind === "character" && !localCharacters.has(operation.sourceActorId))) return false;
    }
  }
  return true;
}

function goalStoryWindowActive(
  current: StoryTime | undefined,
  candidate: StoryTime,
  realizedCanonicalEventIds: ReadonlySet<string> | undefined,
): boolean {
  if (candidate.kind === "unknown") return true;
  if (candidate.kind === "relative") {
    return Boolean(realizedCanonicalEventIds?.has(candidate.anchorEventId));
  }
  if (!current || current.kind === "unknown" || current.kind === "relative") return false;
  if (storyTimesOverlap(current, candidate)) return true;
  // Unnumbered ordinal labels are only comparable by stable normalized label.
  return current.kind === "ordinal"
    && candidate.kind === "ordinal"
    && current.orderHint === undefined
    && candidate.orderHint === undefined
    && current.label.normalize("NFKC").trim().toLocaleLowerCase()
      === candidate.label.normalize("NFKC").trim().toLocaleLowerCase();
}

function applyModifiers(target: Record<string, number>, modifiers: Record<string, number>): void {
  for (const [key, modifier] of Object.entries(modifiers)) {
    target[key] = Math.max(-1, Math.min(1, (target[key] ?? 0) + modifier));
  }
}

function safeId(id: string): string {
  if (!SAFE_ID.test(id)) throw new Error(`Unsafe actor artifact id: ${id}`);
  return id;
}
