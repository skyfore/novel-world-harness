import type { EvidenceRef, ValidationIssue } from "../world/model.js";
import type { LifeReview } from "./pipeline/store.js";
import type { PreparedNovelBundle } from "./prepared-cache.js";

type Finding = LifeReview["findings"][number];
type Link = { kind: Finding["kind"]; id: string; startByte: number; endByte: number; requireDirectCitation: boolean };

/** Cross-check the blind reading against typed effects at the same passage, never by character name. */
export function reconcileLife(reviews: readonly LifeReview[], canonical: PreparedNovelBundle["canonical"]) {
  const links: Link[] = [];
  function link(kind: Link["kind"], id: string, refs: readonly EvidenceRef[], requireDirectCitation = false) {
    for (const { span } of refs) if (span.startByte !== undefined && span.endByte !== undefined) {
      links.push({ kind, id, startByte: span.startByte, endByte: span.endByte, requireDirectCitation });
    }
  }
  function effects(id: string, operations: PreparedNovelBundle["canonical"]["initialWorld"]["delta"]["operations"], evidence: EvidenceRef[]) {
    for (const op of operations) {
      if (!("field" in op)) continue;
      if (op.field === "artifact.owner" || op.field === "artifact.custodian") link("transfer", id, evidence);
      if (op.field === "character.location") link("journey", id, evidence);
      if (["artifact.quantity", "character.wealth", "institution.resources", "faction.resources"].includes(op.field)) link("livelihood", id, evidence);
    }
  }
  for (const event of canonical.events) {
    effects(event.id, event.observedOutcome.operations, event.evidence);
    if (event.observedKnowledge?.operations.length) link("report", event.id, event.evidence);
  }
  for (const item of canonical.acquisitions ?? []) link("report", item.id, item.evidence);
  for (const item of canonical.entities) link("identity", item.id, item.evidence);
  // A goal may cite a whole passage as motivation. Only a citation specific to the
  // finding can support that expectation. A typed activity.expects is already specific.
  for (const item of canonical.goals) link("expectation", item.id, item.evidence, true);
  for (const item of canonical.normTemplates) if (item.status === "supported") link("duty", item.id, item.evidence);
  for (const item of canonical.actionSchemas) link("practice", item.id, item.evidence);
  for (const item of canonical.processTemplates) {
    link("duty", item.id, item.evidence);
    link("livelihood", item.id, item.evidence);
  }
  for (const item of canonical.possibilities) {
    if (item.activity) {
      effects(item.id, item.proposedDelta?.operations ?? [], item.evidence);
      if (item.activity.expects) link("expectation", item.id, item.evidence);
      if (item.activity.requiresPractice) link("practice", item.id, item.evidence);
      if (item.kind === "obligation") link("duty", item.id, item.evidence);
      if (item.proposedKnowledge?.operations.length) link("report", item.id, item.evidence);
    }
    if (item.proposedDelta?.operations.length || item.proposedProcesses?.operations.length) link("opportunity", item.id, item.evidence);
    if (item.proposedNorms?.operations.length) link("duty", item.id, item.evidence);
  }
  links.sort((a, b) => a.startByte - b.startByte);
  const ordered = reviews.flatMap(review => review.findings.map(finding => ({ scopeId: review.scopeId, finding })))
    .sort((a, b) => a.finding.evidence.span.startByte! - b.finding.evidence.span.startByte!);
  let cursor = 0, active: Link[] = [];
  return ordered.map(({ scopeId, finding }) => {
    const { startByte, endByte } = finding.evidence.span;
    active = active.filter(item => item.endByte > startByte!);
    while (cursor < links.length && links[cursor]!.startByte < endByte!) active.push(links[cursor++]!);
    const matches = [...new Set(active.filter(item => item.kind === finding.kind
      && item.startByte < endByte! && item.endByte > startByte!
      && (!item.requireDirectCitation || (item.startByte >= startByte! && item.endByte <= endByte!))).map(item => item.id))];
    // Reported and inferred consequences stay open to later evidence even when a nearby event is certain.
    const status = finding.basis !== "stated" ? "unresolved" : matches.length ? "linked" : "missing";
    return { scopeId, finding, status, matches };
  });
}

/** Only an explicitly stated, unrepresented dependency can block its part of the reading. */
export function missingLifeDependencies(bundle: PreparedNovelBundle): Array<{ startByte: number; issue: ValidationIssue }> {
  if (!bundle.compilerSnapshot.lifeReviews?.length) return [];
  return reconcileLife(bundle.compilerSnapshot.lifeReviews, bundle.canonical)
    .filter(item => item.status === "missing")
    .map(({ scopeId, finding }) => ({
      startByte: finding.evidence.span.startByte!,
      issue: { code: "LIFE_EFFECT_MISSING", path: "life/" + scopeId,
        message: "Unrepresented " + finding.kind + " at byte " + finding.evidence.span.startByte + ". " + finding.revisit },
    }));
}
