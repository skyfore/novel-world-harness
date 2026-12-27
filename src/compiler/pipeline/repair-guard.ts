import { contentHash } from "../../world/canonical.js";
import { CanonicalModelStore, ProposalStore } from "../../world/canonical-model.js";
import type { EvidenceAssertion } from "../../world/model.js";
import { inspectCanonicalReplay, withFrozenTimeline } from "../cut-admission.js";
import { baselineCatalog, type PreparedNovelBundle } from "../prepared-cache.js";
import { compilerProposalArtifactId, compilerProposalSchemas, type CompilerProposalKind } from "../proposals.js";
import { CompilerValidator } from "../validator.js";
import { submitCanonical } from "./canon.js";
import type { StageContext } from "./runner.js";

type Canon = PreparedNovelBundle["canonical"];
const buckets = {
  entity: "entities", proposition: "propositions", attribution: "attributions", claim: "claims",
  "canonical-event": "events", "event-participation": "eventParticipations", "event-relation": "eventRelations",
  "semantic-effect": "semanticEffects", "event-execution": "eventExecutions", "action-schema": "actionSchemas",
  "event-frame": "eventFrames", "action-constraint": "actionConstraints", "world-rule": "rules",
  "character-goal": "goals", "process-template": "processTemplates", "norm-template": "normTemplates",
  "spatial-relation": "spatialRelations", "perception-observation": "perceptionObservations",
  acquisition: "acquisitions", "utterance-expression": "utteranceExpressions", "scene-occurrence": "sceneOccurrences",
} as const satisfies Partial<Record<CompilerProposalKind, keyof Canon>>;

function retain(old: readonly unknown[], proposed: readonly unknown[], label: string) {
  const available = new Set(proposed.map(item => contentHash(item)));
  if (old.some(item => !available.has(contentHash(item)))) throw new Error("Gap repair would discard " + label);
}

/** Preview against the actual prefix. Revalidate the existing consumers of an
 * edit too, including decisions, executions, conditions and semantic effects.
 * A prior, unrelated validation failure must not veto a repair. */
export function previewGapChange(root: string, bundle: PreparedNovelBundle, kind: CompilerProposalKind, input: unknown) {
  if (!(kind in buckets) && kind !== "initial-world") return bundle;
  const payload = compilerProposalSchemas[kind as keyof typeof buckets | "initial-world"].parse(input);
  const id = compilerProposalArtifactId(kind, payload, "");
  const c = bundle.canonical, canonical = { ...c };
  delete canonical.timeline;
  let replacing = false;
  if (kind === "initial-world") {
    const opening = compilerProposalSchemas["initial-world"].parse(payload);
    retain(c.initialWorld.evidence, opening.evidence, "opening evidence");
    retain(c.initialWorld.delta.operations, opening.delta.operations, "opening state");
    canonical.initialWorld = opening;
    replacing = true;
  } else {
    const key = buckets[kind as keyof typeof buckets];
    const rows = c[key] ?? [];
    const prior = rows.find(r => r.id === id);
    replacing = Boolean(prior);
    if (prior) retain(prior.evidence, payload.evidence, kind + " evidence");
    if (kind === "canonical-event" && prior) {
      const event = compilerProposalSchemas["canonical-event"].parse(payload);
      const previous = c.events.find(e => e.id === id)!;
      retain(previous.observedOutcome.operations, event.observedOutcome.operations, "recorded state effects");
      retain(previous.observedKnowledge?.operations ?? [], event.observedKnowledge?.operations ?? [], "recorded knowledge");
      retain(previous.causalParents, event.causalParents, "causal dependencies");
      if (previous.resourceContest && contentHash(previous.resourceContest) !== contentHash(event.resourceContest ?? null))
        throw new Error("Gap repair would discard an established adjudication");
    }
    Object.assign(canonical, { [key]: prior ? rows.map(r => r.id === id ? payload : r) : [...rows, payload] });
  }
  const next = { ...bundle, canonical };
  if (replacing) {
    const validator = new CompilerValidator(new CanonicalModelStore(root));
    const original = baselineCatalog(bundle), projected = baselineCatalog(next);
    for (const record of projected.artifacts) {
      if (record.kind === kind && record.label === id) continue; // proposal convergence validates the replacement itself
      const errors = validator.validateWithCatalog(record.kind, record.payload, projected.catalog).errors;
      if (!errors.length) continue;
      const known = validator.validateWithCatalog(record.kind, record.payload, original.catalog).errors;
      const added = errors.find(e => !known.some(k => k.code === e.code && k.path === e.path && k.message === e.message));
      if (added) throw new Error(record.kind + "/" + record.label + " " + added.code + " " + added.message);
    }
  }
  if (c.initialWorld.evidence.length && c.events.length) {
    const before = withFrozenTimeline(bundle), after = withFrozenTimeline(next);
    const prefix = (b: PreparedNovelBundle) => b.canonical.timeline!.entries
      .slice(0, Math.max(0, inspectCanonicalReplay(b).limitIndex)).map(e => e.eventId);
    const survived = new Set(prefix(after));
    const lost = prefix(before).find(eventId => !survived.has(eventId));
    if (lost) throw new Error("Gap repair would break canonical replay at " + lost + ". Supply a supported mechanism first.");
  }
  return next;
}

/** One projection per host-locked tool batch. Quarantine a failing draft with
 * its source assertions before the tool can change annotations or converge. */
export function scopeSubmitter(ctx: StageContext, scopeId: string, bundle: PreparedNovelBundle) {
  let current = bundle;
  return async (kind: CompilerProposalKind, payload: unknown, worker?: string, assertions?: EvidenceAssertion[]) => {
    const id = await submitCanonical(ctx, scopeId, kind, payload, worker, assertions);
    if (scopeId.startsWith("gaps-")) {
      try { current = previewGapChange(ctx.root, current, kind, payload); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await new ProposalStore(ctx.root).reject(id, [{ code: "GAP_REPAIR_REGRESSION", message }]);
        throw new Error("GAP_REPAIR_REGRESSION " + message);
      }
    }
    return id;
  };
}
