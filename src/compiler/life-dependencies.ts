import type { EvidenceRef, ValidationIssue } from "../world/model.js";
import type { LifeReview } from "./pipeline/store.js";
import type { PreparedNovelBundle } from "./prepared-cache.js";

type Finding = LifeReview["findings"][number];
type Link = { kind: Finding["kind"]; sourceId: string; id: string; startByte: number; endByte: number; requireDirectCitation: boolean };

type Canon = PreparedNovelBundle["canonical"];

/** A reading may describe a limit, a condition or an attempted action.
 * Look for independent typed support at the same quoted words. A tag
 * by itself cannot turn an absent consequence into a successful one. */
function qualifiedLinks(c: Canon, findings: readonly Finding[]) {
  const links = new Map<Finding, Set<string>>();
  if (!findings.length) return links;
  const events = new Map(c.events.map(e => [e.id, e]));
  const intervals = c.events.flatMap(event => event.evidence.flatMap(({ span, strength }) =>
    strength === "explicit" && span.startByte !== undefined && span.endByte !== undefined
      ? [{ event, start: span.startByte, end: span.endByte, source: span.sourceId }] : [])).sort((a, b) => a.start - b.start);
  const byEvent = new Map<string, Canon["eventParticipations"]>();
  for (const p of c.eventParticipations ?? []) {
    const list = byEvent.get(p.eventId) ?? [];
    list.push(p);
    byEvent.set(p.eventId, list);
  }
  const covers = (refs: readonly EvidenceRef[], f: Finding) => {
    const span = f.evidence.span;
    return refs.some(r => r.strength === "explicit" && r.span.sourceId === span.sourceId
      && r.span.startByte! <= span.startByte! && r.span.endByte! >= span.endByte!);
  };
  let cursor = 0, active: typeof intervals = [];
  for (const f of findings) {
    if (!f.aspect) continue;
    const ids = new Set<string>();
    links.set(f, ids);
    const { sourceId, startByte, endByte } = f.evidence.span;
    if (f.evidence.strength !== "explicit" || startByte === undefined || endByte === undefined || endByte <= startByte) continue;
    while (cursor < intervals.length && intervals[cursor]!.start <= startByte) active.push(intervals[cursor++]!);
    active = active.filter(item => item.end > startByte);
    for (const { event: e, end, source } of active) {
      if (source !== sourceId || end < endByte) continue;
      const roles = byEvent.get(e.id) ?? [];
      const role = (id: string, kind: typeof roles[number]["role"]) =>
        e.participants.includes(id) && roles.some(p => p.entityId === id && p.role === kind);
      const ops = e.observedOutcome.operations;
      const opening = c.initialWorld && covers(c.initialWorld.evidence, f) ? c.initialWorld.delta.operations : [];
      switch (f.aspect) {
        case "stock":
          if (f.kind === "opportunity" && ops.some(op => op.op === "set" && op.field === "artifact.quantity"
            && typeof op.value === "number" && role(op.entityId, "theme"))) ids.add(e.id);
          break;
        case "capacity":
          if (f.kind === "opportunity" && [...opening, ...ops].some(op => op.op === "set" && op.field === "artifact.deviceLimit"
            && typeof op.value === "number" && role(op.entityId, "theme") && e.participants.length === 1)) ids.add(e.id);
          break;
        case "requirement": {
          const users = roles.filter(p => p.role === "experiencer");
          if (f.kind === "livelihood" && users.length && roles.some(p => p.role === "instrument" && users.every(user =>
            [...opening, ...ops].some(op => "field" in op && op.entityId === user.entityId && op.field === "character.resourceNeeds"
              && (op.op === "set" && Array.isArray(op.value) && op.value.includes(p.entityId) || op.op === "add-member" && op.member === p.entityId))
            && c.goals.some(g => g.actorId === user.entityId && g.targetIds?.includes(p.entityId) && covers(g.evidence, f))))) ids.add(e.id);
          break;
        }
        case "negated": {
          const denial = e.negatedJourney;
          if (f.kind === "journey" && denial && role(denial.actorId, "agent") && role(denial.destinationId, "destination")
            && !ops.some(op => "field" in op && op.field === "character.location" && op.entityId === denial.actorId)) ids.add(e.id);
          break;
        }
        case "commitment":
          if (f.kind === "duty" && ops.some(op => op.op === "set" && op.field === "character.plan" && typeof op.value === "string"
            && role(op.entityId, "agent") && c.goals.some(g => g.actorId === op.entityId && g.activation?.afterCanonicalEventIds.includes(e.id)
              && covers(g.evidence, f)))) ids.add(e.id);
          break;
        case "intention":
          if (f.kind === "duty" && ops.some(op => op.op === "set" && op.field === "character.plan" && role(op.entityId, "agent")
            && c.semanticEffects?.some(effect => effect.kind === "state-change" && effect.lowering.status === "mapped"
              && effect.canonicalEventId === e.id && effect.subjectEntityId === op.entityId && effect.args.field === op.field
              && effect.args.value === op.value && covers(effect.evidence, f)))) ids.add(e.id);
          break;
        case "trigger":
          if (f.kind === "expectation" && c.eventRelations.some(r => {
            const time = events.get(r.toEventId)?.storyTime;
            return r.fromEventId === e.id && r.type === "enables" && r.status === "explicit" && r.operationality === "necessary"
              && time?.kind === "relative" && time.anchorEventId === e.id && covers(r.evidence, f);
          })) ids.add(e.id);
          break;
        case "attempt":
          if (f.kind === "opportunity" && !ops.some(op => "field" in op && ["artifact.custodian", "artifact.owner", "artifact.approvedRecipient"].includes(op.field))
            && c.events.some(decision => {
              const contest = decision.resourceContest;
              return contest?.attemptEventId === e.id && role(contest.resourceId, "theme") && contest.contenderIds.every(id =>
                role(id, "agent") && ops.some(op => op.op === "add-member" && op.field === "character.resourceBids"
                  && op.entityId === id && op.member === contest.resourceId));
            })) ids.add(e.id);
          break;
      }
    }
  }
  return links;
}

/** Cross-check the blind reading against typed effects at the same passage, never by character name. */
export function reconcileLife(reviews: readonly LifeReview[], canonical: PreparedNovelBundle["canonical"]) {
  const links: Link[] = [];
  function link(kind: Link["kind"], id: string, refs: readonly EvidenceRef[], requireDirectCitation = false) {
    for (const { span } of refs) if (span.startByte !== undefined && span.endByte !== undefined) {
      links.push({ kind, id, sourceId: span.sourceId, startByte: span.startByte, endByte: span.endByte, requireDirectCitation });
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
  const qualified = qualifiedLinks(canonical, ordered.map(item => item.finding).filter(f => f.aspect));
  let cursor = 0, active: Link[] = [];
  return ordered.map(({ scopeId, finding }) => {
    const { startByte, endByte } = finding.evidence.span;
    active = active.filter(item => item.endByte > startByte!);
    while (cursor < links.length && links[cursor]!.startByte < endByte!) active.push(links[cursor++]!);
    const matches = finding.aspect ? [...(qualified.get(finding) ?? [])] : [...new Set(active.filter(item => item.kind === finding.kind
      && item.sourceId === finding.evidence.span.sourceId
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
