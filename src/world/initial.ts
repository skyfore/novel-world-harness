import { remoteEntryEvidenceIssues } from "./entry-agency.js";
import { bodilyStateEvidenceIssues } from "./bodily-state.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalJson, contentHash } from "./canonical.js";
import { worldStorageRoot } from "./paths.js";
import {
  actorEventObservationSchema,
  evidenceRefSchema,
  entryProjectionSeedSchema,
  idSchema,
  knowledgeDeltaSchema,
  participantPresenceSchema,
  stateDeltaSchema,
  storyTimeSchema,
  type EvidenceAssertion,
  type ValidationIssue,
} from "./model.js";

export const openingReaderFactKindSchema = z.enum([
  "focal-identity",
  "time-place",
  "entity-identity",
  "relationship",
  "causal-premise",
  "actor-stance",
  "social-stakes",
  "immediate-pressure",
  "completed-prior-beat",
]);
export type OpeningReaderFactKind = z.infer<typeof openingReaderFactKindSchema>;

export const openingReaderFactSchema = z
  .object({
    id: idSchema,
    kind: openingReaderFactKindSchema,
    /** Presentation semantic backed by an exact field-level evidence assertion. */
    summary: z.string().trim().min(1).max(1_000),
    temporalClass: z.enum([
      "at-checkpoint",
      "before-checkpoint",
      "later-discourse-preexisting",
    ]),
    basis: z.enum([
      "checkpoint-state",
      "completed-before-checkpoint",
      "source-narrator-established",
      "focal-knowledge",
    ]),
    entityIds: z.array(idSchema).max(32).default([]),
    /** Required for actor-stance/social-stakes so pressure is not silently assigned to the focal actor. */
    holderEntityId: idSchema.optional(),
    stance: z.enum(["positive", "negative", "neutral", "ambivalent", "indifferent"]).optional(),
    /** These claims must also be present in the focal actor's initial KnowledgeDelta. */
    focalKnowledgeClaimIds: z.array(idSchema).max(32).default([]),
    dependsOnFactIds: z.array(idSchema).max(32).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.kind === "actor-stance" || value.kind === "social-stakes") && !value.holderEntityId) {
      ctx.addIssue({
        code: "custom",
        path: ["holderEntityId"],
        message: `${value.kind} must name the character or institution that holds the stance or stakes`,
      });
    }
    if (value.kind === "actor-stance" && !value.stance) {
      ctx.addIssue({ code: "custom", path: ["stance"], message: "actor-stance must classify its direction" });
    }
    if (value.holderEntityId && !value.entityIds.includes(value.holderEntityId)) {
      ctx.addIssue({
        code: "custom",
        path: ["entityIds"],
        message: "The stance/stakes holder must also be included in entityIds so first-use gloss validation cannot be bypassed",
      });
    }
    if (value.basis === "focal-knowledge" && !value.focalKnowledgeClaimIds.length) {
      ctx.addIssue({
        code: "custom",
        path: ["focalKnowledgeClaimIds"],
        message: "focal-knowledge facts must reference at least one seeded knowledge claim",
      });
    }
  });
export type OpeningReaderFact = z.infer<typeof openingReaderFactSchema>;

export const openingEntityGlossSchema = z.object({
  entityId: idSchema,
  /** Who this entity is in relation to the focal actor. */
  relationshipToFocal: z.string().trim().min(1).max(500),
  /** Why an unread reader needs this identity at this exact checkpoint. */
  whyRelevantNow: z.string().trim().min(1).max(500),
  factIds: z.array(idSchema).min(1).max(32),
}).strict();
export type OpeningEntityGloss = z.infer<typeof openingEntityGlossSchema>;

export const openingReaderContextSchema = z
  .object({
    version: z.literal(1),
    focalActorId: idSchema,
    facts: z.array(openingReaderFactSchema).min(5).max(96),
    entityGlosses: z.array(openingEntityGlossSchema).max(64),
    immediateSituation: z.object({
      summary: z.string().trim().min(1).max(1_000),
      causalFactIds: z.array(idSchema).min(1).max(32),
      pressureFactIds: z.array(idSchema).min(1).max(32),
      unresolvedFactIds: z.array(idSchema).min(1).max(32),
      outcomePolicy: z.literal("withhold-post-checkpoint-outcomes"),
    }).strict(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const factIds = new Set<string>();
    for (let index = 0; index < value.facts.length; index += 1) {
      const fact = value.facts[index]!;
      if (factIds.has(fact.id)) {
        ctx.addIssue({ code: "custom", path: ["facts", index, "id"], message: `Duplicate reader fact ${fact.id}` });
      }
      factIds.add(fact.id);
    }
    for (const kind of [
      "focal-identity",
      "time-place",
      "causal-premise",
      "actor-stance",
      "immediate-pressure",
    ] as const) {
      if (!value.facts.some((fact) => fact.kind === kind)) {
        ctx.addIssue({ code: "custom", path: ["facts"], message: `Opening reader context requires one ${kind} fact` });
      }
    }
    if (!value.facts.some((fact) => fact.kind === "focal-identity" && fact.entityIds.includes(value.focalActorId))) {
      ctx.addIssue({
        code: "custom",
        path: ["facts"],
        message: "The focal-identity fact must reference focalActorId",
      });
    }
    const validateFactRef = (factId: string, path: (string | number)[]) => {
      if (!factIds.has(factId)) ctx.addIssue({ code: "custom", path, message: `Unknown reader fact ${factId}` });
    };
    value.facts.forEach((fact, factIndex) => fact.dependsOnFactIds.forEach((factId, dependencyIndex) =>
      validateFactRef(factId, ["facts", factIndex, "dependsOnFactIds", dependencyIndex])));
    value.entityGlosses.forEach((gloss, glossIndex) => gloss.factIds.forEach((factId, factIndex) => {
      validateFactRef(factId, ["entityGlosses", glossIndex, "factIds", factIndex]);
      const fact = value.facts.find((candidate) => candidate.id === factId);
      if (fact && !fact.entityIds.includes(gloss.entityId)) {
        ctx.addIssue({
          code: "custom",
          path: ["entityGlosses", glossIndex, "factIds", factIndex],
          message: `Reader fact ${factId} does not reference glossed entity ${gloss.entityId}`,
        });
      }
    }));
    for (const field of ["causalFactIds", "pressureFactIds", "unresolvedFactIds"] as const) {
      value.immediateSituation[field].forEach((factId, factIndex) =>
        validateFactRef(factId, ["immediateSituation", field, factIndex]));
    }
    for (const [index, factId] of value.immediateSituation.causalFactIds.entries()) {
      const fact = value.facts.find((candidate) => candidate.id === factId);
      if (fact && !["causal-premise", "completed-prior-beat"].includes(fact.kind)) {
        ctx.addIssue({
          code: "custom",
          path: ["immediateSituation", "causalFactIds", index],
          message: `Immediate causal fact ${factId} must be a causal-premise or completed-prior-beat`,
        });
      }
    }
    for (const [index, factId] of value.immediateSituation.pressureFactIds.entries()) {
      const fact = value.facts.find((candidate) => candidate.id === factId);
      if (fact && !["immediate-pressure", "social-stakes"].includes(fact.kind)) {
        ctx.addIssue({
          code: "custom",
          path: ["immediateSituation", "pressureFactIds", index],
          message: `Immediate pressure fact ${factId} must be an immediate-pressure or social-stakes fact`,
        });
      }
    }
  });
export type OpeningReaderContext = z.infer<typeof openingReaderContextSchema>;

export const openingCheckpointSchema = z
  .object({
    mode: z.enum(["chronological", "textual-frame", "custom"]),
    storyTime: storyTimeSchema.optional(),
    narrativeLayerId: idSchema.optional(),
    beforeCanonicalEventId: idSchema.optional(),
    rationale: z.string().trim().min(1).max(1000),
  })
  .strict();
export type OpeningCheckpoint = z.infer<typeof openingCheckpointSchema>;

/** An origin exists before entry, independently of who later observes it. */
export const historyPremiseSchema = z.object({
  id: idSchema, evidenceIndex: z.number().int().nonnegative(),
  reviewWhen: z.string().trim().min(1).max(500),
  resolution: z.discriminatedUnion("basis", [
    z.object({ basis: z.literal("unresolved") }).strict(),
    z.object({ basis: z.literal("text"), alternativeId: idSchema }).strict(),
    z.object({ basis: z.literal("assumption"), alternativeId: idSchema }).strict(),
  ]),
}).strict();
export type HistoryPremise = z.infer<typeof historyPremiseSchema>;

export const initialWorldSchema = z
  .object({
    version: z.literal(1),
    sharedPast: z.array(historyPremiseSchema).optional(),
    /** Display-only, source-grounded orientation for an unread human player. */
    readerSetup: z.string().trim().min(1).max(2000).optional(),
    /** Structured presentation authority. It never becomes actor knowledge or branch state. */
    readerContext: openingReaderContextSchema.optional(),
    /** Character appearance mode at the opening checkpoint; playable roles need bodily presence or verified live entry channels. */
    participantPresence: z.array(participantPresenceSchema).max(128).optional(),
    /** Direct checkpoint perception copied into the committed Genesis event. */
    actorObservations: z.array(actorEventObservationSchema).max(128).optional(),
    delta: stateDeltaSchema,
    knowledge: knowledgeDeltaSchema.optional(),
    projectionSeed: entryProjectionSeedSchema.optional(),
    checkpoint: openingCheckpointSchema.optional(),
    evidence: z.array(evidenceRefSchema).min(1),
  })
  .strict().superRefine((world, ctx) => {
    const seen = new Set<string>();
    for (const [i, premise] of (world.sharedPast ?? []).entries()) {
      if (seen.has(premise.id) || !world.evidence[premise.evidenceIndex]) {
        ctx.addIssue({ code: "custom", path: ["sharedPast", i], message: "Each historical origin has one interpretation and must cite opening evidence." });
      }
      seen.add(premise.id);
    }
  });
export type InitialWorld = z.infer<typeof initialWorldSchema>;
export type InitialWorldRevisionRef = { hash: string };

function exactSupportPaths(assertions: readonly EvidenceAssertion[]): Set<string> {
  return new Set(assertions
    .filter((assertion) => assertion.relation === "supports" && assertion.strength !== "weak-inference")
    .map((assertion) => assertion.target.jsonPointer));
}

/** Required field-level provenance for the literary entry contract. */
export function validateInitialWorldEvidenceAssertions(
  initial: InitialWorld,
  assertions: readonly EvidenceAssertion[],
): ValidationIssue[] {
  const entryIssues = [...remoteEntryEvidenceIssues(initial, assertions), ...bodilyStateEvidenceIssues(initial, assertions)];
  for (const [i, premise] of (initial.sharedPast ?? []).entries()) {
    const path = "/sharedPast/" + i + "/resolution";
    const ref = initial.evidence[premise.evidenceIndex]?.span;
    const matches = assertions.some(assertion => assertion.target.jsonPointer === path
      && (premise.resolution.basis === "text" ? assertion.relation === "supports" && assertion.strength === "explicit"
        : assertion.relation === "contextualizes")
      && assertion.anchors.some(anchor => anchor.sourceId === ref?.sourceId && anchor.startByte === ref.startByte && anchor.endByte === ref.endByte));
    if (!matches) entryIssues.push({ code: "HISTORY_PREMISE_EVIDENCE", message: "Historical alternatives need exact contextual evidence. Only explicit text can settle them.", path });
  }
  if (!initial.readerContext && !initial.actorObservations?.length) return entryIssues;
  const supported = exactSupportPaths(assertions);
  const issues: ValidationIssue[] = [...entryIssues];
  const requirePath = (path: string) => {
    if (!supported.has(path)) {
      issues.push({
        code: "MISSING_OPENING_FIELD_EVIDENCE",
        message: `Opening literary field ${path} requires an exact explicit or strong-inference supporting evidence assertion.`,
        path,
      });
    }
  };
  if (initial.readerContext && initial.readerSetup) requirePath("/readerSetup");
  initial.readerContext?.facts.forEach((_fact, index) => requirePath(`/readerContext/facts/${index}/summary`));
  initial.readerContext?.entityGlosses.forEach((_gloss, index) => {
    requirePath(`/readerContext/entityGlosses/${index}/relationshipToFocal`);
    requirePath(`/readerContext/entityGlosses/${index}/whyRelevantNow`);
  });
  if (initial.readerContext) requirePath("/readerContext/immediateSituation/summary");
  initial.actorObservations?.forEach((_observation, index) => requirePath(`/actorObservations/${index}/summary`));
  return issues;
}
type StoredInitialWorldRef = { version: 1; hash: string; updatedAt: string };

export class InitialWorldStore {
  readonly filePath: string;
  readonly root: string;
  constructor(workspaceRoot: string) {
    const canonRoot = path.join(worldStorageRoot(workspaceRoot), "canon");
    this.filePath = path.join(canonRoot, "initial-world.json");
    this.root = path.join(canonRoot, "initial-world");
  }

  async put(input: InitialWorld): Promise<void> {
    const value = initialWorldSchema.parse(input);
    const sources = new Set(value.evidence.map(ref => ref.span.sourceId));
    if (sources.size !== 1) throw new Error("An initial world must belong to exactly one source.");
    await this.migrateLegacy();
    const hash = contentHash(value);
    await writeImmutable(this.revisionPath(hash), value);
    const ref: StoredInitialWorldRef = { version: 1, hash, updatedAt: new Date().toISOString() };
    await atomicJson(this.refPath(value.evidence[0]!.span.sourceId), ref);
    await atomicJson(this.refPath(), ref);
  }

  async get(sourceId?: string): Promise<InitialWorld | null> {
    const scoped = sourceId && await this.readRef(sourceId);
    const ref = scoped || await this.readRef();
    const value = ref ? await this.getRevision(ref.hash) : await this.readLegacy();
    if (sourceId && !value?.evidence.some(item => item.span.sourceId === sourceId)) {
      if (scoped) throw new Error("Initial-world reference belongs to another source.");
      return null;
    }
    return value;
  }

  async currentRevision(sourceId?: string): Promise<InitialWorldRevisionRef | null> {
    const value = await this.get(sourceId);
    return value ? { hash: contentHash(value) } : null;
  }

  async getRevision(hash: string): Promise<InitialWorld> {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid initial-world revision hash: ${hash}`);
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readFile(this.revisionPath(hash), "utf8")) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const legacy = await this.readLegacy();
      if (!legacy || contentHash(legacy) !== hash) {
        throw Object.assign(new Error(`Initial-world revision not found: ${hash}`), { code: "ENOENT" });
      }
      raw = legacy;
    }
    const value = initialWorldSchema.parse(raw);
    if (contentHash(value) !== hash) throw new Error(`Corrupt initial-world revision ${hash}`);
    return value;
  }

  async clear(sourceId?: string): Promise<void> {
    await this.migrateLegacy();
    if (!sourceId) {
      await fs.rm(this.refPath(), { force: true });
      await fs.rm(path.join(this.root, "sources"), { recursive: true, force: true });
      return;
    }
    const current = await this.readRef();
    if (current && current.hash === (await this.readRef(sourceId))?.hash) {
      await fs.rm(this.refPath(), { force: true });
    }
    await fs.rm(this.refPath(sourceId), { force: true });
  }

  // Preserve the last opening of a pre-index workspace before another book becomes current.
  private async migrateLegacy(): Promise<void> {
    const previous = await this.get();
    if (!previous) return;
    const sourceId = previous.evidence[0]?.span.sourceId;
    if (!sourceId || await this.readRef(sourceId)) return;
    const hash = contentHash(previous);
    await writeImmutable(this.revisionPath(hash), previous);
    await atomicJson(this.refPath(sourceId), { version: 1, hash, updatedAt: new Date().toISOString() });
    await fs.rm(this.filePath, { force: true });
  }

  private async readLegacy(): Promise<InitialWorld | null> {
    try { return initialWorldSchema.parse(JSON.parse(await fs.readFile(this.filePath, "utf8"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }

  private async readRef(sourceId?: string): Promise<StoredInitialWorldRef | null> {
    try {
      const value = JSON.parse(await fs.readFile(this.refPath(sourceId), "utf8")) as StoredInitialWorldRef;
      if (value.version !== 1 || !/^[a-f0-9]{64}$/.test(value.hash)) throw new Error("Invalid initial-world ref");
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private refPath(sourceId?: string): string {
    return sourceId ? path.join(this.root, "sources", contentHash(sourceId) + ".json") : path.join(this.root, "current.json");
  }
  private revisionPath(hash: string): string { return path.join(this.root, "revisions", `${hash}.json`); }
}

async function writeImmutable(filePath: string, value: unknown): Promise<void> {
  const serialized = `${canonicalJson(value)}\n`;
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(filePath, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if ((await fs.readFile(filePath, "utf8")) !== serialized) throw new Error(`Initial-world revision collision: ${filePath}`);
  }
}

async function atomicJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${canonicalJson(value)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(temporary, filePath);
}
