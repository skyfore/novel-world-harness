import { contentHash } from "../../world/canonical.js";
import type { CanonicalEvent, EvidenceRef } from "../../world/model.js";
import { occurrenceMeaningIssues } from "../../world/resource-contest.js";
import type { SceneOccurrence } from "../../world/scene-occurrence.js";
import { contestReferences } from "../contest-references.js";
import type { LifeReview } from "./store.js";
import { verifiedPassage } from "./text.js";
import type { PipelineView } from "./view.js";

const inside = (ref: EvidenceRef, outer: EvidenceRef) => outer.strength === "explicit" && ref.strength === "explicit"
  && ref.span.sourceId === outer.span.sourceId && ref.span.startByte! >= outer.span.startByte! && ref.span.endByte! <= outer.span.endByte!;

/** Continued narration can cross a time jump. Partition a summary only where its
 * original explicit anchors separate every occurrence and every physical role. */
function splitAtTrigger(scene: SceneOccurrence, trigger: CanonicalEvent, events: Map<string, CanonicalEvent>, bytes: Uint8Array) {
  if (scene.storyInterval || scene.locationId || scene.entryConditions.length || scene.exitConditions.length
    || scene.viewpointActorIds.length || scene.evidence.length < 2 || !scene.evidence.every(ref => verifiedPassage(bytes, ref))) return [];
  const refs = [...scene.evidence].sort((a, b) => a.span.startByte! - b.span.startByte!);
  const at = refs.findIndex(r => trigger.evidence.every(t => inside(t, r)));
  if (at < 1 || refs[at - 1]!.span.endByte! > refs[at]!.span.startByte!) return [];
  const parts = [refs.slice(0, at), refs.slice(at)].map((evidence, index) => {
    const rows = scene.eventIds.flatMap(id => {
      const e = events.get(id);
      return e?.evidence.length && e.evidence.every(r => evidence.some(ref => inside(r, ref))) ? [e] : [];
    });
    const presentActorIds = [...new Set(rows.flatMap(e => e.participantPresence?.filter(p => p.mode === "physical").map(p => p.entityId) ?? []))];
    return { ...scene, id: index ? "scene-trigger-" + contentHash([scene.id, trigger.id]).slice(0, 24) : scene.id,
      evidence, eventIds: rows.map(e => e.id), presentActorIds };
  });
  const ids = parts.flatMap(p => p.eventIds);
  const actors = new Set(parts.flatMap(p => p.presentActorIds));
  if (!parts.every(p => p.eventIds.length) || ids.length !== scene.eventIds.length || new Set(ids).size !== ids.length
    || actors.size !== scene.presentActorIds.length || !scene.presentActorIds.every(id => actors.has(id))) return [];
  return parts;
}

/** Restore a witnessed attempt only when the independent reading, physical
 * agents, item, timing and the decision all agree. Never assign the resource. */
export function contestRepairs(view: PipelineView, bytes: Uint8Array, reviews: readonly LifeReview[]) {
  const { canonical: c } = view.bundle;
  const events = new Map(c.events.map(e => [e.id, e])), entities = new Map(c.entities.map(e => [e.id, e]));
  const changes = new Map<string, CanonicalEvent>(), scenes: SceneOccurrence[] = [];
  const prerequisites: CanonicalEvent[] = [];
  const decisions = c.events.filter(e => e.resourceContest);
  if (!decisions.length) return { events: [], scenes, prerequisites };
  const references = contestReferences(view.bundle, bytes);
  const attempts = reviews.filter(r => r.sourceId === view.source.id && r.sourceHash === view.source.contentSha256)
    .flatMap(r => r.findings.filter(f => f.aspect === "attempt" && (f.kind === "transfer" || f.kind === "opportunity")
      && f.basis === "stated" && f.evidence.span.sourceId === r.sourceId && f.evidence.span.startByte! >= r.startByte
      && f.evidence.span.endByte! <= r.endByte && verifiedPassage(bytes, f.evidence)));
  const replace = (e: CanonicalEvent) => { changes.set(e.id, e); events.set(e.id, e); };
  for (const decision of decisions) {
    const rule = decision.resourceContest!;
    const original = events.get(rule.attemptEventId), trigger = events.get(rule.triggerEventId);
    if (!original || !trigger || ![original, trigger, decision].every(e => e.evidence.length && e.evidence.every(r => verifiedPassage(bytes, r)))) continue;
    const attempt = structuredClone(original);
    const roles = c.eventParticipations.filter(p => p.eventId === attempt.id);
    if (!attempt.observedOutcome.operations.length && !attempt.action && !attempt.observedKnowledge
      && attempts.some(f => attempt.evidence.some(ref => inside(f.evidence, ref)))
      && roles.filter(p => p.role === "agent").length === rule.contenderIds.length
      && roles.filter(p => p.role === "agent" || p.role === "theme").every(p =>
        p.evidence.some(r => verifiedPassage(bytes, r) && attempt.evidence.some(ref => inside(r, ref))))
      && roles.some(p => p.entityId === rule.resourceId && p.role === "theme")
      && rule.contenderIds.every(id => roles.some(p => p.entityId === id && p.role === "agent" && p.presence === "physical"))) {
      attempt.observedOutcome.operations = rule.contenderIds.map(entityId =>
        ({ op: "add-member", entityId, field: "character.resourceBids", member: rule.resourceId }));
    }
    // A relative occurrence cannot be compared with its own unresolved clock.
    // Keep the trigger as both a causal parent and a necessary, explicit edge.
    if (attempt.causalParents.includes(trigger.id) && c.eventRelations.some(r => r.type === "enables" && r.status === "explicit"
      && r.operationality === "necessary" && r.fromEventId === trigger.id && r.toEventId === attempt.id
      && r.evidence.some(ref => verifiedPassage(bytes, ref)))) {
      attempt.preconditions = attempt.preconditions.filter(p => p.op !== "story-time-at-or-after" || contentHash(p.time) !== contentHash(attempt.storyTime));
    }
    const proposed = new Map(events).set(attempt.id, attempt);
    if (occurrenceMeaningIssues(decision, entities, proposed).length) continue;
    if (contentHash(attempt) !== contentHash(original)) {
      prerequisites.push(attempt);
      events.set(attempt.id, attempt);
    }
    const pair = references(decision);
    if (pair && !rule.relativeMentions) replace({ ...decision, resourceContest: { ...rule, relativeMentions: pair } });
    for (const scene of c.sceneOccurrences.filter(s => s.eventIds.includes(trigger.id) && s.eventIds.includes(attempt.id))) {
      if (trigger.storyTime.kind === "unknown" || !scene.discourseSegmentIds.length || !scene.discourseSegmentIds.every(id =>
        view.bundle.compilerSnapshot.annotations.some(a => a.id === id && a.annotationType === "discourse-segment" && a.kind === "summary"))) continue;
      if (scenes.some(s => s.id === scene.id)) continue;
      const parts = splitAtTrigger(scene, trigger, events, bytes);
      if (!parts.length) continue;
      scenes.push(...parts);
      for (const id of parts[1]!.eventIds) {
        const e = events.get(id)!;
        replace({ ...e, sceneOccurrenceIds: (e.sceneOccurrenceIds ?? [scene.id]).map(s => s === scene.id ? parts[1]!.id : s) });
      }
    }
  }
  return { events: [...changes.values()], scenes, prerequisites };
}
