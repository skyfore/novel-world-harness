import { relativeContestRoles } from "../world/resource-contest.js";
import { missingLifeDependencies } from "./life-dependencies.js";
import { playMinimum } from "./cut-admission-schema.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { workspaceStateDir } from "../agent/runtime-paths.js";
import { bundleCanonTimeline, cutIdFor, openingTimelineIndex, timelineBlockedFromIndex, timelineGroupStart, timelineIndex, TIMELINE_ADVISORY_CODES, type CanonTimeline } from "../world/canon-timeline.js";
import { WorldContextStore } from "../world/context.js";
import { WorldEngine } from "../world/engine.js";
import { deriveCharacterEntryOptions, deriveSceneEntrySeed, type CharacterEntrySeed } from "../world/entry-context.js";
import type { ValidationIssue } from "../world/model.js";
import { WorldRuntime } from "../world/runtime.js";
import { CanonReplayError, executeSceneEvent } from "../world/source-history.js";
import { sceneLocationIssues } from "../world/scene-occurrence.js";
import { assertPreparedReadiness, preparedSubjectHash, validateFrozenAccounting } from "./certification.js";
import { buildPreparedClosure } from "./closure.js";
import { AdmissionDependencies } from "./admission-dependencies.js";
import { issueAttributionCatalog, partitionIssueAttribution } from "./issue-attribution.js";
import { inspectEntryActions, probeEntry } from "./playability.js";
import type { PreparedNovelBundle } from "./prepared-cache.js";
import { assessSemanticSupport } from "./semantic-support.js";

export * from "./cut-admission-schema.js";
import { admissionManifestSchema, cutAdmissionSchema, DEFAULT_MINIMUM_ADMISSION_TIER, tierAtLeast, type ActorAdmission, type AdmissionManifest, type AdmissionTier, type CutAdmission } from "./cut-admission-schema.js";

/** A playable entry candidate at one cut; the seed may report the basis it actually used. */
export type CutEntryCandidate = { actorId: string; entryBasis: ActorAdmission["entryBasis"]; seed: () => CharacterEntrySeed & { entryBasis?: ActorAdmission["entryBasis"] } };
export type CutDescriptor = Pick<CutAdmission, "cutId" | "beforeEventId" | "sceneIds" | "index">;

export type AdmissionOptions = {
  /** Issues retained from inputs or the closure assessment; attributed ones block cuts whose closure contains their node. */
  inputIssues?: readonly ValidationIssue[];
  /** Run the seven deterministic probes per cut x actor (default true). */
  probe?: boolean;
  /** Entry candidates per cut; defaults to opening actors, checkpoint actors and present scene actors. */
  entryCandidates?: (bundle: PreparedNovelBundle, cut: CutDescriptor) => CutEntryCandidate[];
};

export { cutIdFor } from "../world/canon-timeline.js";

/** Analyse a bundle under its frozen timeline (a derived one only for legacy candidates). */
export function withFrozenTimeline(bundle: PreparedNovelBundle): PreparedNovelBundle {
  return bundle.canonical.timeline ? bundle : { ...bundle, canonical: { ...bundle.canonical, timeline: bundleCanonTimeline(bundle) } };
}

export type PositionBlocker = { from: number; issue: ValidationIssue };

/**
 * First blocked timeline position for each source of blocking. Position i is
 * the world just before entries[i]; position n is after the last event.
 * A position is replayable when it is at or after the opening and no blocker
 * applies; the horizon is the contiguous replayable run from the opening.
 */
export function horizonFromBlockers(baseline: number, size: number, blockers: readonly PositionBlocker[]): number {
  const first = blockers.reduce((first, blocker) => Math.min(first, blocker.from), size + 1);
  return first <= baseline ? baseline - 1 : first - 1;
}

/** Positions from which a blocking source unit (starting before the position's discourse byte) applies. */
export function accountingBlockers(timeline: Pick<CanonTimeline, "entries">, units: ReadonlyArray<{ startByte: number; issue: ValidationIssue }>): PositionBlocker[] {
  if (!units.length) return [];
  const earliest = [...units].sort((a, b) => a.startByte - b.startByte)[0]!;
  const from = timeline.entries.find((entry) => entry.discourseByte > earliest.startByte)?.index ?? timeline.entries.length;
  const { code, message, path } = earliest.issue;
  return [{ from, issue: { code: "CUT_SOURCE_UNACCOUNTED", message: `Source before this cut is not accounted for (${code}: ${message})`, ...(path ? { path } : {}) } }];
}

/** One forward replay shared by repair planning and final admission. */
export function inspectCanonicalReplay(input: PreparedNovelBundle): AdmissionManifest["replay"] {
  const bundle = withFrozenTimeline(input);
  const timeline = bundle.canonical.timeline!, size = timeline.entries.length;
  const baseline = openingTimelineIndex(timeline, bundle.canonical.initialWorld);
  const index = timelineIndex(timeline);
  const replay: AdmissionManifest["replay"] = { limitIndex: size };
  const last = timeline.entries.at(-1);
  if (last) {
    const event = bundle.canonical.events.find((item) => item.id === last.eventId)!;
    // History before a cut is replayed the way play commits canon: as canonical occurrences.
    try { executeSceneEvent(bundle, event, undefined, { canonOccurrences: true }); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof CanonReplayError) {
        replay.limitIndex = timelineGroupStart(timeline, error.eventId, index) ?? baseline;
        replay.failedEventId = error.eventId;
      } else replay.limitIndex = -1;
      replay.failure = message;
    }
  }
  return replay;
}

export async function buildAdmissionManifest(input: PreparedNovelBundle, options: AdmissionOptions = {}): Promise<AdmissionManifest> {
  const bundle = withFrozenTimeline(input);
  const timeline = bundle.canonical.timeline!;
  const index = timelineIndex(timeline);
  const size = timeline.entries.length;
  const baseline = openingTimelineIndex(timeline, bundle.canonical.initialWorld);
  const subjectHash = preparedSubjectHash(bundle);
  const catalog = issueAttributionCatalog(bundle);
  const blockers: PositionBlocker[] = [];

  const replay = inspectCanonicalReplay(bundle);
  if (replay.failure) {
    const message = replay.failedEventId ? `Canonical event ${replay.failedEventId} fails engine validation on replay: ${replay.failure}` : `The opening cannot be replayed: ${replay.failure}`;
    blockers.push({ from: replay.limitIndex + 1, issue: { code: "CUT_PREFIX_REPLAY_FAILED", message,
      ...(replay.failedEventId ? { path: "event/" + replay.failedEventId } : {}) } });
  }

  // 2. Source accounting before the cut's discourse position.
  const unitStart = new Map(bundle.compilerSnapshot.structure?.units.map((unit) => [unit.id, unit.anchor.startByte]) ?? []);
  let accounting: ValidationIssue[] = [];
  try { accounting = validateFrozenAccounting(bundle); } catch (error) { accounting = [{ code: "SOURCE_PARTITION_INVALID", message: String(error) }]; }
  const accountingSplit = partitionIssueAttribution(accounting, catalog);
  blockers.push(...accountingBlockers(timeline, accountingSplit.attributed.flatMap((issue) => {
    const start = unitStart.get(issue.node.slice("unit/".length));
    return issue.node.startsWith("unit/") && start !== undefined ? [{ startByte: start, issue }] : [];
  })));

  const missing = missingLifeDependencies(bundle)[0];
  if (missing) {
    const from = timeline.entries.find(entry => entry.discourseByte > missing.startByte)?.index ?? size;
    blockers.push({ from, issue: missing.issue });
  }

  // 3. Dangling or invalid dependencies inside the cut's closure.
  const graph = buildPreparedClosure(bundle);
  const support = partitionIssueAttribution(assessSemanticSupport(bundle, bundle.readiness?.quality?.supportReviews).issues, catalog).attributed;
  const closure = new AdmissionDependencies(graph, bundle.source.id, timeline.entries, support);
  const inputSplit = partitionIssueAttribution([...graph.issues, ...(options.inputIssues ?? [])], catalog);
  const invalidByNode = new Map<string, ValidationIssue[]>();
  for (const issue of inputSplit.attributed) {
    const failure = { code: "CUT_DEPENDENCY_INVALID", message: issue.code + ": " + issue.message, path: issue.node };
    const from = closure.first.get(issue.node);
    if (from !== undefined) blockers.push({ from, issue: failure });
    const issues = invalidByNode.get(issue.node) ?? [];
    issues.push(failure);
    invalidByNode.set(issue.node, issues);
  }

  // 4. Constraint cycles block every later cut.
  const blockedFrom = timelineBlockedFromIndex(timeline);
  if (blockedFrom !== undefined) blockers.push({ from: blockedFrom + 1, issue: { code: "TIMELINE_CONSTRAINT_CYCLE", message: `A temporal constraint cycle at timeline index ${blockedFrom} must be reconciled first`, path: `event/${timeline.entries[blockedFrom]!.eventId}` } });

  const horizonIndex = horizonFromBlockers(baseline, size, blockers);
  let certified = false;
  try { assertPreparedReadiness(input); certified = true; } catch { certified = false; }

  // 5. Cuts: scene starts, the opening position and grounded entry checkpoints.
  const descriptors = new Map<string, CutDescriptor>();
  const addCut = (position: number, sceneId?: string) => {
    const entry = timeline.entries[position];
    if (!entry) return;
    const cutId = cutIdFor(entry.eventId, timeline.hash);
    const cut = descriptors.get(cutId) ?? { cutId, beforeEventId: entry.eventId, sceneIds: [], index: position };
    if (sceneId && !cut.sceneIds.includes(sceneId)) cut.sceneIds = [...cut.sceneIds, sceneId].sort();
    descriptors.set(cutId, cut);
  };
  const events = new Map(bundle.canonical.events.map(item => [item.id, item]));
  const scenes = new Map(bundle.canonical.sceneOccurrences.map(item => [item.id, item]));
  const sceneStarts = new Map<string, number>();
  function recordStart(sceneId: string, eventId: string) {
    const start = timelineGroupStart(timeline, eventId, index);
    if (start !== undefined && scenes.has(sceneId)) sceneStarts.set(sceneId, Math.min(sceneStarts.get(sceneId) ?? start, start));
  }
  for (const scene of scenes.values()) for (const id of scene.eventIds) recordStart(scene.id, id);
  for (const event of events.values()) for (const id of event.sceneOccurrenceIds ?? []) recordStart(id, event.id);
  for (const [id, start] of sceneStarts) addCut(start, id);
  addCut(baseline);
  for (const event of events.values()) if (event.characterEntryCheckpoints?.length) {
    const start = timelineGroupStart(timeline, event.id, index);
    if (start !== undefined) addCut(start);
  }
  const advisoryPositions = timeline.issues.filter(issue => TIMELINE_ADVISORY_CODES.has(issue.code) && issue.path?.startsWith("event/"))
    .map(issue => ({ issue, position: index.get(issue.path!.slice(6)) ?? Infinity }));
  const candidates = options.entryCandidates ?? sceneEntryCandidates(baseline, events, scenes);
  const probing = options.probe !== false ? await ProbeWorld.open(bundle, subjectHash) : undefined;
  const cuts: CutAdmission[] = [];
  try {
    for (const cut of [...descriptors.values()].sort((a, b) => a.index - b.index)) {
      const blocking = blockers.filter((blocker) => cut.index >= blocker.from).map((blocker) => blocker.issue);
      if (cut.index < baseline) blocking.push({ code: "CUT_BEFORE_OPENING", message: "This cut precedes the frozen opening; replay needs a complete historical checkpoint" });
      const sceneNodes = cut.sceneIds.map((id) => `scene/${id}`);
      const { dependsOn, dependencyPrefix, closureHash, unreviewed } = closure.at(cut.index, sceneNodes);
      // A scene starts before its first event. A bad future outcome need not invalidate the state before it.
      for (const node of sceneNodes) for (const issue of invalidByNode.get(node) ?? []) blocking.push(issue);
      const advisories = [
        ...advisoryPositions.filter(entry => entry.position < cut.index).map(entry => entry.issue),
        ...sceneLocationIssues(cut.sceneIds.map(id => scenes.get(id)!)),
      ];
      const actors: ActorAdmission[] = [];
      for (const candidate of candidates(bundle, cut)) {
        const actor: ActorAdmission = { actorId: candidate.actorId, tier: "blocked", entryBasis: candidate.entryBasis, probes: [], issues: [] };
        actors.push(actor);
        if (blocking.length) { actor.issues.push({ code: "CUT_NOT_REPLAYABLE", message: "The cut itself is not replayable" }); continue; }
        let seed: CharacterEntrySeed;
        try {
          const derived = candidate.seed();
          seed = derived;
          actor.entryCutHash = seed.cut.hash;
          if (derived.entryBasis) actor.entryBasis = derived.entryBasis;
        }
        catch (error) { actor.issues.push({ code: "ENTRY_CONTEXT_MISSING", message: error instanceof Error ? error.message : String(error) }); continue; }
        if (!probing) { actor.tier = "replayable"; continue; }
        const result = await probing.probe(seed, candidate.actorId, `cut-${cut.index}-${candidate.actorId}`);
        actor.probes = result.probes;
        actor.issues.push(...result.issues);
        if (result.status !== "ready") { actor.tier = "replayable"; continue; }
        actor.tier = unreviewed ? "enterable" : certified ? "certified" : "reviewed";
        if (unreviewed) actor.issues.push({ code: "CUT_MECHANISM_SUPPORT_UNREVIEWED", message: `${unreviewed} executable field(s) in this cut's closure lack independent mechanism review` });
      }
      const best = actors.reduce<AdmissionTier>((tier, actor) => tierAtLeast(actor.tier, tier) ? actor.tier : tier, "replayable");
      cuts.push(cutAdmissionSchema.parse({
        ...cut, ...(cut.sceneIds[0] ? { sceneId: cut.sceneIds[0] } : {}),
        discourseByte: timeline.entries[cut.index]!.discourseByte,
        tier: blocking.length ? "blocked" : best,
        actors: actors.sort((a, b) => a.actorId.localeCompare(b.actorId)),
        blocking: dedupeIssues(blocking), advisories,
        dependsOn, dependencyPrefix, closureHash,
      }));
    }
  } finally {
    await probing?.close();
  }

  return admissionManifestSchema.parse({
    version: 1, sourceId: bundle.source.id, subjectHash, timelineHash: timeline.hash, baselineIndex: baseline, horizonIndex,
    replay, dependencyOrder: closure.order, cuts, globalIssues: dedupeIssues([...accountingSplit.global, ...inputSplit.global]),
  });
}

/**
 * Every character who can plausibly enter at a cut: opening actors at the
 * opening position, actors with a compiled checkpoint on the cut's event, and
 * actors present in a scene that starts there. deriveSceneEntrySeed decides.
 */
function sceneEntryCandidates(
  baseline: number,
  events: ReadonlyMap<string, PreparedNovelBundle["canonical"]["events"][number]>,
  scenes: ReadonlyMap<string, PreparedNovelBundle["canonical"]["sceneOccurrences"][number]>,
): NonNullable<AdmissionOptions["entryCandidates"]> {
  let openingActors: Set<string> | undefined, characters: Set<string> | undefined;
  return (bundle, cut) => {
    openingActors ??= new Set(deriveCharacterEntryOptions(bundle).filter((option) => option.entry.kind === "opening").map((option) => option.actorId));
    characters ??= new Set(bundle.canonical.entities.filter((entity) => entity.kind === "character").map((entity) => entity.id));
    const event = events.get(cut.beforeEventId);
    const checkpointActors = new Set((event?.characterEntryCheckpoints ?? []).map((checkpoint) => checkpoint.actorId));
    const present = cut.sceneIds.flatMap(id => {
      const scene = scenes.get(id)!;
      const roles = relativeContestRoles(scene.eventIds, events);
      return scene.presentActorIds.filter(actor => !roles.has(actor));
    });
    const actors = new Set([...(cut.index === baseline ? openingActors : []), ...checkpointActors, ...present].filter((id) => characters!.has(id)));
    return [...actors].sort().map((actorId): CutEntryCandidate => ({
      actorId,
      entryBasis: cut.index === baseline && openingActors!.has(actorId) ? "opening" : checkpointActors.has(actorId) ? "checkpoint" : "derived",
      seed: () => deriveSceneEntrySeed(bundle, cut.cutId, actorId),
    }));
  };
}

/** Freshness of a frozen manifest against the bundle it claims to describe. */
export function admissionManifestIssues(bundle: PreparedNovelBundle, manifest: AdmissionManifest | null | undefined): string[] {
  if (!manifest) return ["CUT_ADMISSION_MISSING: this revision has no frozen cut admission manifest"];
  const issues: string[] = [];
  if (manifest.sourceId !== bundle.source.id) issues.push("CUT_ADMISSION_SOURCE_MISMATCH: manifest belongs to another source");
  if (!bundle.canonical.timeline) issues.push("CUT_ADMISSION_TIMELINE_MISSING: the revision has no frozen canonical timeline");
  else if (manifest.timelineHash !== bundle.canonical.timeline.hash) issues.push("CUT_ADMISSION_STALE: the canonical timeline changed after admission");
  if (manifest.subjectHash !== preparedSubjectHash(bundle)) issues.push("CUT_ADMISSION_STALE: prepared inputs changed after admission");
  return issues;
}

/** Every admitted cut x actor at or above the minimum tier, in timeline order. */
export function admittedEntries(bundle: PreparedNovelBundle, minimum: AdmissionTier = DEFAULT_MINIMUM_ADMISSION_TIER): Array<{ cut: CutAdmission; actor: ActorAdmission }> {
  const manifest = bundle.admission;
  if (!manifest || admissionManifestIssues(bundle, manifest).length) return [];
  const threshold = playMinimum(minimum);
  return manifest.cuts.flatMap(cut => !tierAtLeast(cut.tier, threshold) ? []
    : cut.actors.filter(actor => actor.entryCutHash && tierAtLeast(actor.tier, threshold)).map(actor => ({ cut, actor })));
}

/** Fail-closed gate for starting play at one cut as one actor. */
export function assertCutAdmission(bundle: PreparedNovelBundle, cutId: string, actorId: string, minimum: AdmissionTier = DEFAULT_MINIMUM_ADMISSION_TIER): { cut: CutAdmission; actor: ActorAdmission } {
  const freshness = admissionManifestIssues(bundle, bundle.admission);
  if (freshness.length) throw new Error(`CUT_NOT_ADMITTED: ${freshness.join("; ")}`);
  const cut = bundle.admission!.cuts.find((item) => item.cutId === cutId);
  if (!cut) throw new Error(`CUT_NOT_ADMITTED: unknown cut ${cutId}; list cuts and copy cutId before retrying once`);
  if (cut.tier === "blocked") throw new Error(`CUT_NOT_ADMITTED: cut ${cutId} is blocked (${cut.blocking.map((issue) => issue.code).join(", ")})`);
  const actor = cut.actors.find((item) => item.actorId === actorId);
  if (!actor) throw new Error(`CUT_NOT_ADMITTED: ${actorId} has no admitted entry at cut ${cutId}`);
  minimum = playMinimum(minimum);
  if (!actor.entryCutHash || !tierAtLeast(cut.tier, minimum) || !tierAtLeast(actor.tier, minimum)) throw new Error(`CUT_NOT_ADMITTED: ${actorId} at cut ${cutId} is ${actor.tier}; ${minimum} is required (${actor.issues.map((issue) => issue.code).join(", ") || "no probe evidence"})`);
  return { cut, actor };
}

/** A revision is playable when it is fully certified or admits at least one entry at the minimum tier. */
export function assertPlayableRevision(bundle: PreparedNovelBundle, minimum: AdmissionTier = DEFAULT_MINIMUM_ADMISSION_TIER): "certified" | "admitted" {
  let readinessError: unknown;
  try {
    assertPreparedReadiness(bundle);
    if (!bundle.admission || admittedEntries(bundle, minimum).length) return "certified";
    readinessError = new Error("Certified revision has no matching live entry.");
  } catch (error) { readinessError = error; }
  if (admittedEntries(bundle, minimum).length) return "admitted";
  const freshness = admissionManifestIssues(bundle, bundle.admission);
  throw new Error(`${readinessError instanceof Error ? readinessError.message : String(readinessError)}${freshness.length ? `; ${freshness.join("; ")}` : `; CUT_ADMISSION_EMPTY: no cut admits an entry at ${minimum} or above`}`);
}

function dedupeIssues(issues: readonly ValidationIssue[]): ValidationIssue[] {
  return [...new Map(issues.map((issue) => [`${issue.code}/${issue.path ?? ""}/${issue.message}`, issue])).values()];
}

/** A scratch world on the production engine for deterministic entry probes. */
class ProbeWorld {
  private constructor(
    private readonly scratch: string,
    private readonly engine: WorldEngine,
    private readonly runtime: WorldRuntime,
    private readonly context: Awaited<ReturnType<WorldContextStore["capturePrepared"]>>,
    private readonly bundle: PreparedNovelBundle,
    private readonly subjectHash: string,
  ) {}
  static async open(bundle: PreparedNovelBundle, subjectHash: string): Promise<ProbeWorld> {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-cut-admission-"));
    try {
      const context = await new WorldContextStore(scratch).capturePrepared(bundle.source.id, subjectHash, bundle.canonical);
      const engine = new WorldEngine(scratch, context);
      return new ProbeWorld(scratch, engine, new WorldRuntime(engine, async () => []), context, bundle, subjectHash);
    } catch (error) {
      await fs.rm(scratch, { recursive: true, force: true });
      throw error;
    }
  }
  input(seed: CharacterEntrySeed, actorId: string, branchId: string) {
    return { engine: this.engine, runtime: this.runtime, context: this.context, scratch: this.scratch, bundle: this.bundle,
      subjectSnapshotHash: this.subjectHash, actorId, seed, branchId, name: branchId };
  }
  probe(seed: CharacterEntrySeed, actorId: string, branchId: string) {
    return probeEntry(this.input(seed, actorId, branchId));
  }
  async close(): Promise<void> {
    await fs.rm(workspaceStateDir(this.scratch), { recursive: true, force: true });
    await fs.rm(this.scratch, { recursive: true, force: true });
  }
}

/** No manifest is minted here. Only the final, ordered admission probes can admit a role. */
export async function openingActionChecks(input: PreparedNovelBundle, onlyActor?: string) {
  const bundle = withFrozenTimeline(input), { initialWorld, timeline } = bundle.canonical;
  const errors = new Map<string, string[]>();
  if (!timeline?.entries.length || !initialWorld.evidence.length) return errors;
  const entry = timeline.entries[openingTimelineIndex(timeline, initialWorld)];
  if (!entry) return errors;
  const actors = deriveCharacterEntryOptions(bundle).filter(option => option.entry.kind === "opening"
    && (!onlyActor || option.actorId === onlyActor)
    && initialWorld.delta.operations.some(op => op.op === "set" && op.entityId === option.actorId && op.field === "character.alive" && op.value === true));
  if (!actors.length) return errors;
  const world = await ProbeWorld.open(bundle, preparedSubjectHash(bundle));
  try {
    for (const [i, { actorId }] of actors.entries()) {
      try {
        const seed = deriveSceneEntrySeed(bundle, cutIdFor(entry.eventId, timeline.hash), actorId);
        errors.set(actorId, await inspectEntryActions(world.input(seed, actorId, "opening-" + i)));
      } catch (error) {
        errors.set(actorId, [error instanceof Error ? error.message : String(error)]);
      }
    }
    return errors;
  } finally { await world.close(); }
}

/**
 * Scenes still lacking a location contract, queued for a narrow completion
 * pass in horizon order: scenes whose cut lies within the horizon first, then
 * by cut position. The evidence scope is limited to the scene's own discourse.
 */
export function sceneLocationCompletionQueue(bundle: PreparedNovelBundle, manifest: { cuts: ReadonlyArray<{ index: number; sceneIds: readonly string[] }>; horizonIndex: number }) {
  const position = new Map(manifest.cuts.flatMap((cut) => cut.sceneIds.map((sceneId) => [sceneId, cut.index] as const)));
  return bundle.canonical.sceneOccurrences
    .filter((scene) => !scene.locationId && !scene.locationUnknown)
    .map((scene) => ({ sceneId: scene.id, cutIndex: position.get(scene.id), withinHorizon: (position.get(scene.id) ?? Number.MAX_SAFE_INTEGER) <= manifest.horizonIndex,
      discourseSegmentIds: [...scene.discourseSegmentIds], evidence: structuredClone(scene.evidence), presentActorIds: [...scene.presentActorIds] }))
    .sort((a, b) => Number(b.withinHorizon) - Number(a.withinHorizon) || (a.cutIndex ?? Number.MAX_SAFE_INTEGER) - (b.cutIndex ?? Number.MAX_SAFE_INTEGER) || a.sceneId.localeCompare(b.sceneId));
}
