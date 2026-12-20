import { coversLifeWindow, lifeWindows, reconcileLife } from "./life.js";
import { ProposalStore } from "../../world/canonical-model.js";
import { validateSourceAnnotationClosure } from "../annotations.js";
import { PreparedNovelCache } from "../prepared-cache.js";
import { admissionManifestIssues, buildAdmissionManifest, admittedEntries } from "../cut-admission.js";
import { playMinimum, type AdmissionTier, type AdmissionManifest } from "../cut-admission-schema.js";
import type { CompletenessMeasure, WorldCompletenessReport } from "../world-completeness.js";
import { PipelineStore } from "./store.js";
import { loadPipelineView, measureView } from "./view.js";

/**
 * Closure (design 5.8), replacing the old eleven dimensions with three:
 * structural and evidence validity, the completeness report (no gap in
 * range; every unknown carries its reason), and the per-cut admission list.
 */
export type PipelineClosure = {
  version: 1;
  sourceId: string;
  limit: number;
  checkedAt: string;
  structural: { pendingProposals: number; annotationIssues: string[]; heldScopes: string[]; unfinishedScopes: string[] };
  completeness: { report: Pick<WorldCompletenessReport, "summary" | "policy" | "version">; gaps: Array<Pick<CompletenessMeasure, "id" | "numerator" | "total" | "note">>; unknown: Array<{ id: string; reason: string }> };
  admission: { checked: boolean; admittedCuts: number; enterable: number; blocked: number; replayOnly: number; minimumTier: AdmissionTier; failures: Array<{ actorId: string; cutId: string; reasons: string[] }> } | null;
  issues: string[];
  independentReading: { windows: number; reviewed: number; findings: number; linked: number; missing: number; unresolved: number };
  contentReady: boolean;
  passed: boolean;
};

/** Why a measure is unknown, or null when the unknown is unexplained (that fails closure). */
function unknownReason(measure: CompletenessMeasure, report: WorldCompletenessReport): string | null {
  if (measure.total === 0) return "nothing in range to measure";
  if (measure.denominator === "roster" && !report.roster.reviewed) return "roster not independently reviewed (blocks only full certification, decision D7)";
  if (measure.note) return measure.note;
  return null;
}

/** Keep admission diagnostics visible even when a long list of held scopes fills the CLI preview. */
export function closureFailureSummary(closure: Pick<PipelineClosure, "issues" | "admission">): string {
  const details = closure.issues.filter(issue => !issue.startsWith("scope "));
  const scopes = closure.issues.length - details.length;
  const firstFailure = closure.admission?.enterable === 0 && closure.admission.failures[0];
  const preview = [
    ...details.filter(issue => issue.startsWith("entry assessment unavailable") || issue.startsWith("no cut admits")),
    ...(firstFailure ? [`Entry for ${firstFailure.actorId}: ${firstFailure.reasons[0]}`] : []),
    ...(scopes ? [`${scopes} held or unfinished scopes. See compile-novel status.`] : []),
    ...details,
  ];
  return [...new Set(preview)].slice(0, 20).join("; ");
}

export async function checkPipelineClosure(root: string, sourceId: string, limit: number, options: { admission?: AdmissionManifest | null; minimumAdmissionTier?: AdmissionTier; cacheRoot?: string } = {}): Promise<PipelineClosure> {
  const view = await loadPipelineView(root, sourceId);
  const threshold = playMinimum(options.minimumAdmissionTier);
  let admission: AdmissionManifest | null = null;
  const admissionIssues: string[] = [];
  let entries: ReturnType<typeof admittedEntries> = [];
  try {
    if (options.admission === null) throw new Error("no candidate manifest");
    const { bundle, baselineIssues } = await new PreparedNovelCache(root, options.cacheRoot).repairCandidateSnapshot(view.source);
    if ((bundle.source.compiledThroughByte ?? view.source.bytes) !== Math.min(limit, view.source.bytes)) {
      throw new Error("candidate and closure cover different reading ranges");
    }
    const checked = options.admission ?? await buildAdmissionManifest(bundle, { inputIssues: baselineIssues, probe: true });
    const stale = admissionManifestIssues(bundle, checked);
    if (stale.length) throw new Error(stale.join(", "));
    admission = checked;
    entries = admittedEntries({ ...bundle, admission }, threshold);
    if (!entries.length) admissionIssues.push("no cut admits an entry at " + threshold + " or above");
  } catch (error) {
    admissionIssues.push("entry assessment unavailable: " + String(error).slice(0, 500));
  }
  // With the candidate's admission manifest, enterability is measured, not left unknown.
  const report = measureView(view, { startByte: 0, endByte: limit }, admission ? { admission } : {});
  const pending = await new ProposalStore(root).list("pending", sourceId);
  const annotationIssues = await validateSourceAnnotationClosure(root, sourceId, [], { includeCommitted: true, verifyAnchors: true });
  const store = new PipelineStore(root, sourceId);
  const receipts = await store.receipts();
  const windows = await lifeWindows({ root, sourceId, limit }, view);
  const reviews = new Map((await store.lifeReviews(limit)).map(item => [item.scopeId, item]));
  const covered = windows.flatMap(window => {
    const review = reviews.get(window.id);
    return review && coversLifeWindow(review, window, view) ? [review] : [];
  });
  const readings = reconcileLife(covered, view.bundle.canonical);
  const count = (status: string) => readings.filter(item => item.status === status).length;
  const independentReading = { windows: windows.length, reviewed: covered.length, findings: readings.length,
    linked: count("linked"), missing: count("missing"), unresolved: count("unresolved") };
  const inRange = receipts.filter((receipt) => receipt.range.startByte < limit);
  const held = inRange.filter((receipt) => receipt.status === "held").map((receipt) => receipt.id);
  const unfinished = inRange.filter((receipt) => receipt.status === "running").map((receipt) => receipt.id);
  const gaps = report.measures.filter((item) => item.status === "gap" && item.layer !== "cost");
  const unknown = report.measures.filter((item) => item.status === "unknown").map((item) => ({ id: item.id, reason: unknownReason(item, report) }));
  const issues = [
    ...(windows.length !== covered.length ? ["gap life.review: " + covered.length + "/" + windows.length] : []),
    ...(independentReading.missing ? ["gap life.dependencies: " + independentReading.missing + " stated consequences have no matching effect"] : []),
    ...(pending.length ? [`${pending.length} canonical proposals still pending`] : []),
    ...annotationIssues.slice(0, 20),
    ...held.map((id) => `scope ${id} held for host review`),
    ...unfinished.map((id) => `scope ${id} unfinished`),
    ...gaps.map((item) => `gap ${item.id}: ${item.numerator}/${item.total}${item.id === "agency.speaking-enterable" && report.queues.speakingNotEnterable.length ? ` (not enterable: ${report.queues.speakingNotEnterable.slice(0, 10).join(", ")})` : ""}`),
    ...unknown.filter((item) => item.reason === null).map((item) => `unknown ${item.id} without a reason`),

  ];
  return {
    version: 1, sourceId, limit, checkedAt: new Date().toISOString(),
    structural: { pendingProposals: pending.length, annotationIssues, heldScopes: held, unfinishedScopes: unfinished },
    completeness: { report: { summary: report.summary, policy: report.policy, version: report.version }, gaps: gaps.map(({ id, numerator, total, note }) => ({ id, numerator, total, ...(note ? { note } : {}) })),
      unknown: unknown.map((item) => ({ id: item.id, reason: item.reason ?? "unexplained" })) },
    admission: admission ? { checked: true, admittedCuts: new Set(entries.map(entry => entry.cut.cutId)).size,
      enterable: entries.length, minimumTier: threshold,
      failures: admission.cuts.flatMap(cut => cut.actors.filter(actor => actor.issues.length)
        .map(actor => ({ actorId: actor.actorId, cutId: cut.cutId, reasons: actor.issues.map(issue => issue.message) }))).slice(0, 32),
      replayOnly: admission.cuts.reduce((total, cut) => total + cut.actors.filter(actor => actor.tier === "replayable").length, 0),
      blocked: admission.cuts.filter(cut => cut.tier === "blocked").length } : null,
    independentReading,
    contentReady: issues.length === 0,
    issues: [...issues, ...admissionIssues], passed: issues.length === 0 && admissionIssues.length === 0,
  };
}
