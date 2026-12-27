import type { EvidenceRef, ValidationIssue } from "../world/model.js";
import type { LifeReview } from "./pipeline/store.js";
import type { PreparedNovelBundle } from "./prepared-cache.js";
import { occurrenceMeaningIssues } from "../world/resource-contest.js";

type Finding = LifeReview["findings"][number];
type Link = { kind: Finding["kind"]; sourceId: string; id: string; startByte: number; endByte: number; requireDirectCitation: boolean };

type Canon = PreparedNovelBundle["canonical"];

/** A reading is a question, not proof. Keep legacy classifications intact and
 * use the same set of supported combinations when collecting new readings. */
export const dependencyKinds: Record<NonNullable<Finding["aspect"]>, readonly Finding["kind"][]> = {
  stock: ["opportunity", "transfer"], capacity: ["opportunity", "practice"], requirement: ["livelihood", "opportunity", "duty"],
  negated: ["journey"], commitment: ["duty"], intention: ["duty", "report"],
  trigger: ["expectation", "opportunity", "report"], attempt: ["opportunity", "transfer"],
};

/** A gap tool can add evidence and mechanisms, but cannot rewrite the blind reading. */
export function dependencySupport(f: Pick<Finding, "kind" | "aspect">) {
  const aspect = f.aspect;
  if (!aspect) return { instruction: "Require a typed effect or obligation at the citation." };
  const kinds = dependencyKinds[aspect];
  if (!kinds.includes(f.kind)) {
    const reviewOnly = "Review the unsupported classification " + f.kind + "/" + aspect
      + " in the independent reading. Supported kinds for this aspect are " + kinds.join(", ") + ".";
    return { instruction: reviewOnly, reviewOnly };
  }
  const support: Record<typeof aspect, string> = {
    stock: "Require a quantity for the item or its mapped handoff with an invariant earlier count.",
    capacity: "Require the device limit of this item. Stock alone does not prove capacity.",
    requirement: f.kind === "livelihood" ? "Require each user's cited goal and need for the instrument."
      : "Require an open contest with a conditional priority role and an obligation for any required reassessment.",
    negated: "Bind the agent and denied destination without relocation.",
    commitment: "Bind a plan to its goal, or a return due to a matching obligation.",
    intention: "Require a cited plan with a corresponding goal or mapped intention. Do not execute the planned act.",
    trigger: f.kind === "report" ? "Bind the witness, personal experience gate and causal change of trust."
      : "Require an explicit necessary enabling relation to a temporally anchored event.",
    attempt: "Bind both physical bidders to their own bids and an open adjudication. Preserve custody.",
  };
  return { instruction: support[aspect] };
}

/** A reading may describe a limit, a condition or an attempted action.
 * Look for independent typed support at the same quoted words. A tag
 * by itself cannot turn an absent consequence into a successful one. */
function qualifiedLinks(c: Canon, findings: readonly Finding[]) {
  const links = new Map<Finding, Set<string>>();
  if (!findings.length) return links;
  const events = new Map(c.events.map(e => [e.id, e]));
  const entities = new Map(c.entities.map(e => [e.id, e]));
  const contests = c.events.filter(e => e.resourceContest && !occurrenceMeaningIssues(e, entities, events).length);
  const obligations = c.normTemplates.filter(n => n.status === "supported" && n.modality === "obligation");
  const intervals = c.events.flatMap(event => event.evidence.flatMap(({ span, strength }) =>
    strength === "explicit" && span.startByte !== undefined && span.endByte !== undefined
      ? [{ event, start: span.startByte, end: span.endByte, source: span.sourceId }] : [])).sort((a, b) => a.start - b.start);
  const byEvent = new Map<string, Canon["eventParticipations"]>();
  for (const p of c.eventParticipations ?? []) {
    const list = byEvent.get(p.eventId) ?? [];
    list.push(p);
    byEvent.set(p.eventId, list);
  }
  const covers = (refs: readonly EvidenceRef[], { evidence: { span } }: Pick<Finding, "evidence">) => {
    return refs.some(r => r.strength === "explicit" && r.span.sourceId === span.sourceId
      && r.span.startByte! <= span.startByte! && r.span.endByte! >= span.endByte!);
  };
  let cursor = 0, active: typeof intervals = [];
  for (const f of findings) {
    if (!f.aspect) continue;
    const ids = new Set<string>();
    links.set(f, ids);
    const { sourceId, startByte, endByte } = f.evidence.span;
    if (!dependencyKinds[f.aspect].includes(f.kind) || f.evidence.strength !== "explicit" || startByte === undefined || endByte === undefined || endByte <= startByte) continue;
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
        case "stock": {
          if (ops.some(op => op.op === "set" && op.field === "artifact.quantity"
            && typeof op.value === "number" && role(op.entityId, "theme"))) ids.add(e.id);
          // A later handoff may qualify the same unique item without changing
          // its quantity. Require both the cited handoff and an invariant count.
          if (f.kind === "transfer") for (const op of ops) {
            if (op.op !== "set" || op.field !== "artifact.custodian" || !role(op.entityId, "theme")
              || !c.semanticEffects?.some(s => s.kind === "state-change" && s.canonicalEventId === e.id && s.lowering.status === "mapped"
                && s.args.field === op.field && s.args.value === op.value && s.subjectEntityId === op.entityId && covers(s.evidence, f))) continue;
            const stock = c.events.filter(a => a.observedOutcome.operations.some(o => "field" in o && o.entityId === op.entityId && o.field === "artifact.quantity"));
            if (stock.length === 1 && stock[0]!.evidence.some(r => r.strength === "explicit" && r.span.sourceId === source && r.span.endByte! <= startByte)
              && stock[0]!.observedOutcome.operations.some(o => o.op === "set" && o.entityId === op.entityId && o.field === "artifact.quantity" && o.value === 1)
              && c.eventRelations.some(r => r.type === "enables" && r.toEventId === e.id && r.operationality === "necessary"
                && covers(r.evidence, f) && events.get(r.fromEventId)?.participants.includes(op.entityId))) ids.add(e.id);
          }
          break;
        }
        case "capacity":
          if ([...opening, ...ops].some(op => op.op === "set" && op.field === "artifact.deviceLimit"
            && typeof op.value === "number" && role(op.entityId, "theme") && e.participants.length === 1)) ids.add(e.id);
          break;
        case "requirement": {
          const pair = e.resourceContest?.relativeMentions;
          if (pair && contests.includes(e)) {
            if (f.kind === "opportunity" && covers([pair.higher.evidence], f)) ids.add(e.id);
            if (f.kind === "duty" && covers([f.evidence], pair.other)
              && obligations.some(n => covers(n.evidence, f) && n.appliesWhen.some(p => p.op === "story-time-at-or-after"
                && p.time.kind === "relative" && p.time.anchorEventId === e.id && p.time.relation === "after"))) ids.add(e.id);
          }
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
          if (ops.some(op => op.op === "add-member" && op.field === "character.returnsDue" && role(op.entityId, "agent")
            && role(op.member, "theme") && obligations.some(n => covers(n.evidence, f) && n.appliesWhen.some(p =>
              p.op === "entity-in" && p.entityId === op.entityId && p.field === op.field && p.member === op.member)))) ids.add(e.id);
          if (f.kind === "duty" && ops.some(op => op.op === "set" && op.field === "character.plan" && typeof op.value === "string"
            && role(op.entityId, "agent") && c.goals.some(g => g.actorId === op.entityId && g.activation?.afterCanonicalEventIds.includes(e.id)
              && covers(g.evidence, f)))) ids.add(e.id);
          break;
        case "intention":
          if (f.kind === "report" && ops.some(op => op.op === "set" && op.field === "character.plan" && role(op.entityId, "agent")
            && c.goals.some(g => g.actorId === op.entityId && g.activation?.afterCanonicalEventIds.includes(e.id)
              && covers(g.evidence, f) && g.candidateAction && !g.candidateAction.proposedDelta.operations.length))) ids.add(e.id);
          if (f.kind === "duty" && ops.some(op => op.op === "set" && op.field === "character.plan" && role(op.entityId, "agent")
            && c.semanticEffects?.some(effect => effect.kind === "state-change" && effect.lowering.status === "mapped"
              && effect.canonicalEventId === e.id && effect.subjectEntityId === op.entityId && effect.args.field === op.field
              && effect.args.value === op.value && covers(effect.evidence, f)))) ids.add(e.id);
          break;
        case "trigger":
          // Personal observation is not delivery of a message. Bind the observer
          // to both a personal experience gate and a resulting change of trust.
          if (f.kind === "report" && roles.some(p => p.role === "agent" && p.presence === "physical"
            && c.goals.some(g => g.actorId === p.entityId && g.activation?.afterExperiencedCanonicalEventIds?.includes(e.id) && covers(g.evidence, f))
            && c.eventRelations.some(r => r.type === "causes" && r.fromEventId === e.id && covers(r.evidence, f)
              && events.get(r.toEventId)?.observedOutcome.operations.some(o => o.op === "add-member" && o.entityId === p.entityId
                && o.field === "character.trustLostIn" && role(o.member, "theme"))))) ids.add(e.id);
          if (f.kind !== "report" && c.eventRelations.some(r => {
            const time = events.get(r.toEventId)?.storyTime;
            return r.fromEventId === e.id && r.type === "enables" && r.status === "explicit" && r.operationality === "necessary"
              && time?.kind === "relative" && time.anchorEventId === e.id && covers(r.evidence, f);
          })) ids.add(e.id);
          break;
        case "attempt":
          if (!ops.some(op => "field" in op && ["artifact.custodian", "artifact.owner", "artifact.approvedRecipient"].includes(op.field))
            && contests.some(decision => {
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
  const events = new Map(canonical.events.map(e => [e.id, e]));
  for (const effect of canonical.semanticEffects ?? []) {
    if (effect.kind === "state-change" && effect.lowering.status === "mapped" && effect.args.field === "artifact.operatingState"
      && events.get(effect.canonicalEventId)?.observedOutcome.operations.some(op => op.op === "set"
        && op.field === effect.args.field && op.entityId === effect.subjectEntityId && op.value === effect.args.value)) {
      link("livelihood", effect.canonicalEventId, effect.evidence.filter(r => r.strength === "explicit"), true);
    }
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
