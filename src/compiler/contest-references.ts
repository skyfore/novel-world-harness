import { contentHash } from "../world/canonical.js";
import type { CanonicalEvent, ResourceContest } from "../world/model.js";
import { occurrenceMeaningIssues } from "../world/resource-contest.js";
import type { PreparedNovelBundle } from "./prepared-cache.js";
import { verifiedPassage } from "./pipeline/text.js";

type Pair = NonNullable<ResourceContest["relativeMentions"]>;

/** Resolve a pair of definite descriptions only within the cited adjudication.
 * Both readings must independently name exactly the same two alternatives. */
export function contestReferences(bundle: PreparedNovelBundle, bytes: Uint8Array) {
  const { entityResolutions, annotations } = bundle.compilerSnapshot;
  const superseded = new Set(entityResolutions.map(r => r.supersedesResolutionId));
  const alternatives = new Map(entityResolutions.filter(r => r.status === "ambiguous" && !superseded.has(r.id))
    .map(r => [r.mentionId, r.candidates.map(c => c.entityId)]));
  const candidates = annotations.flatMap(m => {
    if (m.annotationType !== "entity-mention" || m.form !== "nominal" || !m.kindCandidates.includes("character")) return [];
    const ids = alternatives.get(m.id);
    if (ids?.length !== 2) return [];
    const { sourceId, startByte, endByte, startLine, endLine, exactHash } = m.anchor;
    const evidence = { strength: "explicit" as const, span: { sourceId, startByte, endByte, startLine, endLine, quoteHash: exactHash } };
    const phrase = verifiedPassage(bytes, evidence);
    if (!phrase || phrase !== m.surface) return [];
    const role = /^(?:优先级更高的(?:一人|人|一方)|优先级较高者|the higher[- ]priority (?:one|contender))$/iu.test(phrase) ? "higher"
      : /^(?:另一人|另一方|the other(?: one| contender)?)$/iu.test(phrase) ? "other" : undefined;
    return role ? [{ role, ids, ref: { mentionId: m.id, evidence } }] : [];
  });
  return (event: CanonicalEvent): Pair | undefined => {
    const rule = event.resourceContest;
    if (!rule) return;
    const pairs = candidates.filter(c => rule.contenderIds.every(id => c.ids.includes(id)) && event.evidence.some(r =>
      r.strength === "explicit" && r.span.sourceId === c.ref.evidence.span.sourceId
      && r.span.startByte! <= c.ref.evidence.span.startByte && r.span.endByte! >= c.ref.evidence.span.endByte));
    if (pairs.length !== 2) return;
    const higher = pairs.find(p => p.role === "higher")?.ref, other = pairs.find(p => p.role === "other")?.ref;
    if (higher && other && higher.evidence.span.endByte <= other.evidence.span.startByte) return { higher, other };
  };
}

export function boundContestMentions(bundle: PreparedNovelBundle, bytes: Uint8Array): string[] {
  const c = bundle.canonical;
  const decisions = c.events.filter(e => e.resourceContest?.relativeMentions);
  if (!decisions.length) return [];
  const resolve = contestReferences(bundle, bytes);
  const events = new Map(c.events.map(e => [e.id, e])), entities = new Map(c.entities.map(e => [e.id, e]));
  return decisions.flatMap(e => {
    const pair = resolve(e);
    if (!pair || contentHash(pair) !== contentHash(e.resourceContest!.relativeMentions)
      || occurrenceMeaningIssues(e, entities, events).length) return [];
    return [pair.higher.mentionId, pair.other.mentionId];
  });
}
