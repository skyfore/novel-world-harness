import { lifeStage, reconcileLife } from "./life.js";
import { boundContestMentions } from "../contest-references.js";
import type { SourceDocument } from "../../storage/workspace-store.js";
import type { StageAgent } from "./agent.js";
import { censusStage } from "./census.js";
import { checkPipelineClosure, type PipelineClosure } from "./closure.js";
import { executionGaps, gapsStage } from "./gaps.js";
import { repairExecution } from "./execution-repair.js";
import { loadPipelineView, type PipelineView } from "./view.js";
import { inspectCanonicalReplay } from "../cut-admission.js";
import { identityStage } from "./identity.js";
import { observationStage } from "./observation.js";
import { openingStage } from "./opening.js";
import { rosterStage } from "./roster.js";
import { runStage, type PipelineModelStage, type StageContext, type StageDefinition, type StageRunSummary } from "./runner.js";
import { scenesStage } from "./scenes.js";
import { prefixLimit, prepareSourceStage } from "./source-stage.js";
import { addUsage, emptyUsage, PipelineStore, type PipelineRun } from "./store.js";
import { worldStage } from "./world.js";

/**
 * The slim compile chain (design 5.1):
 * source → life → census → observation → identity → scenes → world → roster → opening → closure
 * then archive / admit and the certification track, driven by compile-novel.
 */
export const PIPELINE_VERSION = 64 as const;
export const PIPELINE_STAGE_ORDER = ["life", "census", "observation", "identity", "scenes", "world", "roster", "opening"] as const satisfies readonly PipelineModelStage[];

export const STAGE_DEFINITIONS: Record<PipelineModelStage, StageDefinition> = {
  life: lifeStage, census: censusStage, observation: observationStage, identity: identityStage, scenes: scenesStage, world: worldStage, roster: rosterStage, opening: openingStage, gaps: gapsStage,
};

export type PipelineOptions = {
  root: string;
  source: SourceDocument;
  agent: StageAgent;
  generatedBy?: { provider?: string; model?: string };
  throughChapter?: number;
  throughByte?: number;
  runId?: string;
  signal?: AbortSignal;
  report?: (message: string) => void;
  /** Scopes of one stage that may run side by side when their ranges do not overlap (default 1). */
  concurrency?: number;
  /** Model provenance per stage when stages route to different profiles (design 5.9). */
  stageGeneratedBy?: StageContext["stageGeneratedBy"];
};

/** Resolve (and persist) the prefix limit. A later call without a limit reuses the saved one. */
export async function pipelineContext(options: PipelineOptions): Promise<StageContext> {
  const store = new PipelineStore(options.root, options.source.id);
  const chapters = await prepareSourceStage(options.root, options.source);
  const saved = await store.run();
  const explicit = options.throughChapter !== undefined || options.throughByte !== undefined;
  const limit = explicit ? prefixLimit(chapters, options.source.bytes, options) : saved?.limit ?? options.source.bytes;
  const now = new Date().toISOString();
  const run: PipelineRun = { version: 1, sourceId: options.source.id, limit, ...(options.throughChapter ? { throughChapter: options.throughChapter } : saved?.throughChapter && !explicit ? { throughChapter: saved.throughChapter } : {}),
    ...(options.throughByte ? { throughByte: options.throughByte } : saved?.throughByte && !explicit ? { throughByte: saved.throughByte } : {}), startedAt: saved?.startedAt ?? now, updatedAt: now };
  await store.writeRun(run);
  return { root: options.root, sourceId: options.source.id, limit, agent: options.agent, store, runId: options.runId ?? `pipeline-${Date.now().toString(36)}`,
    generatedBy: options.generatedBy ?? {}, ...(options.signal ? { signal: options.signal } : {}), report: options.report ?? (() => undefined),
    ...(options.concurrency ? { concurrency: options.concurrency } : {}), ...(options.stageGeneratedBy ? { stageGeneratedBy: options.stageGeneratedBy } : {}) };
}

export async function runPipelineStage(options: PipelineOptions, stage: PipelineModelStage, scopeIds?: readonly string[]): Promise<StageRunSummary> {
  const ctx = await pipelineContext(options);
  if (stage === "gaps" && !scopeIds) return (await gapRound(ctx)).summary;
  return runStage(STAGE_DEFINITIONS[stage], ctx, scopeIds ? { scopeIds } : {});
}

/** A held scope cannot spend more model calls. Only close repaired, still
 * identifiable subjects whose original stage gate now passes in full. */
async function recheckRepairs(ctx: StageContext, view: PipelineView) {
  const held = view.receipts.filter(r => r.status === "held" && r.range.endByte <= ctx.limit && r.gate && !r.gate.passed
    && (r.stage === "identity" || r.stage === "gaps"));
  if (!held.length) return new Set<string>();
  const reviews = (await ctx.store.lifeReviews(ctx.limit)).filter(r => r.sourceId === view.source.id && r.sourceHash === view.source.contentSha256);
  const readings = reconcileLife(reviews, view.bundle.canonical);
  const linked = new Set(readings.filter(r => r.status === "linked").map(({ finding: f }) =>
    `life-${f.kind}-${f.evidence.span.startByte}-${f.evidence.span.endByte}`));
  const conditional = new Set(boundContestMentions(view.bundle, view.bytes.subarray(0, ctx.limit)));
  const references = view.bundle.compilerSnapshot.annotations.flatMap(m =>
    m.annotationType === "entity-mention" && conditional.has(m.id) ? [m.anchor] : []);
  const repaired = new Set<string>();
  for (const receipt of held) {
    ctx.signal?.throwIfAborted();
    const bound = references.some(a => a.startByte >= receipt.range.startByte && a.endByte <= receipt.range.endByte);
    const targets = receipt.items.filter(k => !k.startsWith("segment:"));
    const failed = receipt.gate!.checks.filter(t => !t.passed);
    if (!failed.length) continue;
    if (receipt.stage === "identity") {
      if (!bound || targets.length || failed.some(t => t.id !== "identity.mentions-resolved")) continue;
    } else {
      const replay = targets.length === 1 && targets[0]!.startsWith("replay@");
      if (!targets.length || failed.some(t => t.id !== (replay ? "gaps.execution" : "gaps.target-closed"))) continue;
      if (replay) {
        if (!view.bundle.canonical.events.some(e => targets[0] === "replay@" + e.id)) continue;
      } else if (!targets.every(key => linked.has(key) || key === "mentions@" + receipt.range.startByte && bound)) continue;
    }
    const definition = receipt.stage === "identity" ? identityStage : gapsStage;
    const gate = await definition.gate(ctx, view, { ...receipt, title: "Recheck repaired dependencies" });
    if (!gate.passed || !gate.checks.length || (receipt.releases?.length ?? 0) >= 64) continue;
    const at = new Date().toISOString();
    const release = { at, attempts: receipt.attempts, priorGate: receipt.gate, priorError: receipt.error,
      note: "Deterministic dependency repair. Original stage gate passed without a model retry." };
    await ctx.store.writeReceipt({ ...receipt, status: "completed", attempts: 0, gate, finishedAt: at, error: undefined,
      releases: [...(receipt.releases ?? []), release] });
    repaired.add(receipt.id);
    ctx.report(`Rechecked ${receipt.id}: original gate passed.`);
  }
  return repaired;
}

async function gapRound(ctx: StageContext, replayBaseline?: StageContext["replayBaseline"]) {
  const repair = async (view: PipelineView) => {
    ctx.signal?.throwIfAborted();
    const issues = await repairExecution(ctx, view);
    for (const issue of issues) ctx.report("Execution repair: " + issue);
    if (!issues.length && view.receipts.some(r => r.status === "held")) return recheckRepairs(ctx, await loadPipelineView(ctx.root, ctx.sourceId));
    return new Set<string>();
  };
  const before = await loadPipelineView(ctx.root, ctx.sourceId);
  const replay = inspectCanonicalReplay(before.bundle);
  replayBaseline ??= replay;
  const checked = await repair(before);
  const summary = await runStage(gapsStage, { ...ctx, replayBaseline });
  for (const r of before.receipts) {
    if (r.stage === "gaps" && checked.has(r.id) && !summary.completed.includes(r.id)
      && !summary.held.includes(r.id) && !summary.skipped.includes(r.id)) summary.completed.push(r.id);
  }
  // Even a held scope can have committed a new effect. Check the actual
  // resulting prefix, including the final round where there was no progress.
  const answered = await repair(await loadPipelineView(ctx.root, ctx.sourceId));
  summary.completed.push(...summary.held.filter(id => answered.has(id)));
  summary.held = summary.held.filter(id => !answered.has(id));
  const after = await loadPipelineView(ctx.root, ctx.sourceId);
  const current = inspectCanonicalReplay(after.bundle);
  ctx.report(`Canonical replay before/after repairs: ${replay.limitIndex}/${before.bundle.canonical.events.length} → ${current.limitIndex}/${after.bundle.canonical.events.length}` +
    (current.failure ? " " + current.failure : ""));
  const planned = new Set(after.receipts.filter(r => r.stage === "gaps" && r.status === "held").flatMap(r => r.items));
  const changed = !summary.completed.length && (await executionGaps(after, ctx.limit, undefined, replayBaseline)).some(item => !planned.has(item.key));
  return { summary, changed, replayBaseline };
}

/** Run the gap loop until a round makes no progress (every remaining item is held or answered). */
export async function runGapLoop(options: PipelineOptions, maxRounds = 5): Promise<StageRunSummary[]> {
  const rounds: StageRunSummary[] = [];
  let baseline: StageContext["replayBaseline"];
  for (let round = 0; round < maxRounds; round += 1) {
    const { summary, changed, replayBaseline } = await gapRound(await pipelineContext(options), baseline);
    baseline = replayBaseline;
    rounds.push(summary);
    if (!summary.completed.length && !changed) break;
  }
  return rounds;
}

/** The final round normally does no work. Account for every model call, with one latest status per scope. */
export function summarizeGapRounds(rounds: readonly StageRunSummary[]): StageRunSummary {
  const status = new Map<string, "completed" | "skipped" | "held">();
  const summary: StageRunSummary = { stage: "gaps", completed: [], skipped: [], held: [], usage: emptyUsage() };
  for (const round of rounds) {
    summary.usage = addUsage(summary.usage, round.usage);
    for (const state of ["completed", "skipped", "held"] as const) {
      for (const id of round[state]) status.set(id, state);
    }
  }
  for (const [id, state] of status) summary[state].push(id);
  return summary;
}

export type PipelineResult = { limit: number; stages: StageRunSummary[]; gaps: StageRunSummary[]; closure: PipelineClosure };

/** Run the whole chain through the prefix, then the gap loop, then closure. Held scopes never stop the chain. */
export async function runPipeline(options: PipelineOptions & { stages?: readonly PipelineModelStage[]; gaps?: boolean }): Promise<PipelineResult> {
  const ctx = await pipelineContext(options);
  const stages: StageRunSummary[] = [];
  for (const stage of options.stages ?? PIPELINE_STAGE_ORDER) {
    options.signal?.throwIfAborted();
    options.report?.(`Pipeline stage ${stage}`);
    stages.push(await runStage(STAGE_DEFINITIONS[stage], ctx));
  }
  const gaps = options.gaps === false ? [] : await runGapLoop(options);
  return { limit: ctx.limit, stages, gaps, closure: await checkPipelineClosure(options.root, options.source.id, ctx.limit) };
}
