import fs from "node:fs/promises";
import { PreparedNovelCache } from "../compiler/prepared-cache.js";
import { WorkspaceStore } from "../storage/workspace-store.js";
import { stateDeltaSchema } from "./model.js";
import { InitialWorldStore } from "./initial.js";
import { openWorkspaceWorld } from "./workspace-runtime.js";
import { assertEvidenceExclusiveToSource } from "./source-scope.js";
import { type ReaderEntryContext } from "./entry-context.js";
import { certifiedEntryOptions, requireAdmittedSceneEntry, requireCertifiedEntry } from "./play-roles.js";
import { minimumAdmissionTierFor } from "../config/load.js";
import type { AdmissionTier } from "../compiler/cut-admission-schema.js";

export type CreatedWorldBranch = {
  head: string;
  usedCanonicalInitial: boolean;
  preparedRevisionHash?: string;
  readerContext?: ReaderEntryContext;
};

export async function createWorldBranch(
  root: string,
  branchId: string,
  seedPath?: string,
  sourceId?: string,
  cacheRoot?: string,
  entryActorId?: string,
  expectedPreparedRevisionHash?: string,
  expectedEntryCutHash?: string,
  options: { minimumAdmissionTier?: AdmissionTier; entryCutId?: string } = {},
): Promise<CreatedWorldBranch> {
  if (options.entryCutId && !entryActorId) throw new Error("ENTRY_CUT_REQUIRES_ACTOR: choose the character who enters at this cut");
  const minimumAdmissionTier = options.minimumAdmissionTier ?? await minimumAdmissionTierFor(root);
  const workspace = await WorkspaceStore.create(root);
  const sources = await workspace.listSources();
  const source = sourceId
    ? await workspace.getSource(sourceId)
    : sources.length === 1
      ? sources[0]!
      : undefined;
  if (sourceId && !source) throw new Error(`Unknown source id: ${sourceId}`);
  if (!sourceId && sources.length > 1) {
    throw new Error(`Multiple sources are registered; specify --source. Available: ${sources.map((item) => item.id).join(", ")}`);
  }
  const effectiveSourceId = source?.id;
  const prepared = source ? await new PreparedNovelCache(root, cacheRoot).loadFreshActive(source, { minimumAdmissionTier }) : null;
  if (source && !prepared) throw new Error("WORLD_CLOSURE_BLOCKED: source-backed play requires a certified prepared revision");
  if (source && seedPath) throw new Error("WORLD_CLOSURE_BLOCKED: an arbitrary seed cannot replace a certified novel entry");
  if (prepared && !entryActorId) entryActorId = certifiedEntryOptions(prepared.bundle, minimumAdmissionTier)[0]?.actorId;
  if (prepared && !entryActorId) throw new Error("MAJOR_ROLE_NOT_CERTIFIED: no certified role entry is available");
  if (expectedPreparedRevisionHash && prepared?.bundleHash !== expectedPreparedRevisionHash) {
    throw new Error(
      `Active prepared revision changed from ${expectedPreparedRevisionHash} to ${prepared?.bundleHash ?? "none"}; refresh the frozen base before creating an instance.`,
    );
  }
  const artifacts = prepared ? {
    entities: prepared.bundle.canonical.entities,
    propositions: prepared.bundle.canonical.propositions,
    attributions: prepared.bundle.canonical.attributions,
    claims: prepared.bundle.canonical.claims,
    events: prepared.bundle.canonical.events,
    eventParticipations: prepared.bundle.canonical.eventParticipations,
    eventRelations: prepared.bundle.canonical.eventRelations,
    spatialRelations: prepared.bundle.canonical.spatialRelations,
    sceneOccurrences: prepared.bundle.canonical.sceneOccurrences,
    eventFrames: prepared.bundle.canonical.eventFrames,
    semanticEffects: prepared.bundle.canonical.semanticEffects,
    perceptionObservations: prepared.bundle.canonical.perceptionObservations,
    acquisitions: prepared.bundle.canonical.acquisitions,
    utteranceExpressions: prepared.bundle.canonical.utteranceExpressions,
    actionSchemas: prepared.bundle.canonical.actionSchemas,
    eventExecutions: prepared.bundle.canonical.eventExecutions ?? [],
    actionConstraints: prepared.bundle.canonical.actionConstraints,
    normTemplates: prepared.bundle.canonical.normTemplates,
    processTemplates: prepared.bundle.canonical.processTemplates,
    rules: prepared.bundle.canonical.rules,
    goals: prepared.bundle.canonical.goals,
    models: prepared.bundle.canonical.models,
    possibilities: prepared.bundle.canonical.possibilities,
    initialWorld: prepared.bundle.canonical.initialWorld,
    ...(prepared.bundle.canonical.timeline ? { timeline: prepared.bundle.canonical.timeline } : {}),
    ...(prepared.bundle.canonical.timeline && prepared.bundle.admission?.timelineHash === prepared.bundle.canonical.timeline.hash
      ? { canonHorizonIndex: prepared.bundle.admission.horizonIndex } : {}),
    ...(prepared.bundle.canonical.voiceIndex?.entries.length ? { voiceIndex: prepared.bundle.canonical.voiceIndex } : {}),
  } : undefined;
  const { engine } = await openWorkspaceWorld(root, undefined, {
    ...(effectiveSourceId ? { sourceId: effectiveSourceId } : {}),
    ...(prepared ? { preparedRevisionHash: prepared.bundleHash, artifacts } : {}),
  });
  const canonicalInitial = seedPath
    ? null
    : prepared?.bundle.canonical.initialWorld ?? await new InitialWorldStore(root).get(effectiveSourceId);
  if (seedPath && entryActorId) throw new Error("A character entry checkpoint cannot be combined with an explicit seed file.");
  if (entryActorId && !prepared) {
    throw new Error("Character-specific entry requires an active prepared novel revision.");
  }
  if (options.entryCutId && !prepared) throw new Error("ENTRY_CUT_REQUIRES_PREPARED_REVISION: a scene entry needs an active admitted revision");
  const entrySeed = entryActorId && prepared
    ? options.entryCutId
      ? requireAdmittedSceneEntry(prepared.bundle, options.entryCutId, entryActorId, expectedEntryCutHash, minimumAdmissionTier)
      : requireCertifiedEntry(prepared.bundle, entryActorId, expectedEntryCutHash, minimumAdmissionTier)
    : undefined;
  const entryCutId = options.entryCutId ?? (entrySeed && "cutId" in entrySeed && typeof entrySeed.cutId === "string" ? entrySeed.cutId : undefined);
  if (!seedPath && !canonicalInitial) {
    throw new Error("No accepted initial world. Review and accept an initial-world proposal before creating a playable branch, or pass --seed explicitly.");
  }
  if (effectiveSourceId && canonicalInitial) {
    if (!canonicalInitial.evidence.some((reference) => reference.span.sourceId === effectiveSourceId)) {
      throw new Error(`Accepted initial world does not belong to source ${effectiveSourceId}.`);
    }
    assertEvidenceExclusiveToSource(canonicalInitial.evidence, effectiveSourceId, "Accepted initial world");
  }
  const seed = seedPath
    ? stateDeltaSchema.parse(JSON.parse(await fs.readFile(seedPath, "utf8")))
    : entrySeed?.delta ?? canonicalInitial!.delta;
  const checkpointPresence = entrySeed?.participantPresence?.length
    ? entrySeed.participantPresence
    : canonicalInitial?.participantPresence?.length
      ? canonicalInitial.participantPresence
      : undefined;
  const checkpointActorObservations = seedPath
    ? []
    : entrySeed?.actorObservations?.length
      ? entrySeed.actorObservations
      : canonicalInitial?.actorObservations ?? [];
  if (!seedPath) {
    const represented = new Set(seed.operations.flatMap((operation) => "entityId" in operation ? [operation.entityId] : []));
    const explicitlyDead = new Set<string>();
    for (const operation of seed.operations) {
      if (!("entityId" in operation) || operation.field !== "character.alive") continue;
      if (operation.op === "set" && operation.value === false) explicitlyDead.add(operation.entityId);
      else explicitlyDead.delete(operation.entityId);
    }
    for (const operation of canonicalInitial?.knowledge?.operations ?? []) {
      represented.add(operation.actorId);
      if (operation.op === "learn" && operation.sourceActorId) represented.add(operation.sourceActorId);
    }
    if (![...represented].some((entityId) =>
      engine.context.entities.get(entityId)?.kind === "character" && !explicitlyDead.has(entityId))) {
      throw new Error("The accepted opening world is evidence-backed but semantically unplayable: it represents no non-dead character in committed state or knowledge. Rebuild and publish the opening state before creating a branch.");
    }
  }
  const head = await engine.createBranch(
    branchId,
    source?.titleInference?.title ?? branchId,
    seed,
    seedPath ? undefined : entrySeed?.knowledge ?? canonicalInitial?.knowledge,
    effectiveSourceId,
    prepared?.bundleHash,
    seedPath ? [] : entrySeed?.evidence ?? canonicalInitial?.evidence,
    seedPath ? {} : {
      ...(entrySeed?.storyTime
        ? { storyTime: entrySeed.storyTime }
        : canonicalInitial?.checkpoint?.storyTime
          ? { storyTime: canonicalInitial.checkpoint.storyTime }
          : {}),
      elapsedDays: entrySeed?.projectionSeed?.elapsedDays ?? canonicalInitial?.projectionSeed?.elapsedDays ?? 0,
    },
    seedPath ? {} : {
      ...(entryActorId ? { entryActorId } : {}),
      ...(entryCutId ? { entryCutId } : {}),
      ...((entrySeed?.projectionSeed ?? canonicalInitial?.projectionSeed) ? { projectionSeed: entrySeed?.projectionSeed ?? canonicalInitial?.projectionSeed } : {}),
      ...(entrySeed
        ? { realizesCanonicalEventIds: entrySeed.realizesCanonicalEventIds }
        : {}),
      ...(checkpointPresence ? { participantPresence: checkpointPresence } : {}),
      ...(checkpointActorObservations.length
        ? { actorObservations: checkpointActorObservations }
        : {}),
    },
  );
  return {
    head,
    usedCanonicalInitial: Boolean(canonicalInitial && !seedPath),
    ...(prepared ? { preparedRevisionHash: prepared.bundleHash } : {}),
    ...(entrySeed ? { readerContext: entrySeed.readerContext } : {}),
  };
}
