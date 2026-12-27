import { contentHash } from "../../world/canonical.js";
import type { CharacterGoal } from "../../world/actors.js";
import type { EvidenceRef, Predicate, StateOperation } from "../../world/model.js";
import { sharedPassage } from "../../world/semantic-state.js";
import type { PreparedNovelBundle } from "../prepared-cache.js";
import { verifiedPassage } from "./text.js";
import { REQUEST_RESOURCE } from "./domain-modules.js";

type Canon = PreparedNovelBundle["canonical"];

function covered(refs: readonly EvidenceRef[], evidence: readonly EvidenceRef[]) {
  return refs.length > 0 && refs.every(({ span, strength }) => strength === "explicit" && evidence.some(open =>
    open.strength === "explicit" && open.span.sourceId === span.sourceId
    && span.startByte !== undefined && span.endByte !== undefined
    && open.span.startByte !== undefined && open.span.startByte <= span.startByte
    && open.span.endByte !== undefined && open.span.endByte >= span.endByte));
}

// Only accept an explicit simultaneous-use bound asserted by the annotated
// single-subject occurrence AND its opening quote. Stock alone proves no limit.
function singleDeviceLimit(title: string, quote: string) {
  const clause = /(?:一次|同时|每次)只能(?:供|为)(?:一|1)台(?:机器|设备)(?:使用|供电)|(?:can (?:only )?(?:power|supply) (?:only )?one (?:machine|device) at a time)/iu;
  const stated = clause.exec(title)?.[0];
  return Boolean(stated && quote.includes(stated)
    && !/(?:并非|不再|未必|假如|如果|是否|[?？]|\b(?:not|if|might)\b)/iu.test(title + " " + quote));
}

/**
 * A shared, explicitly experienced need for the same scarce instrument permits
 * making a request. It never establishes access, possession or the outcome.
 * Restrict this adapter to concurrent, co-located actors with independently
 * grounded goals. Don't promote future goals or infer needs from presence.
 */
export function openingResourceRequests(c: Canon, bytes: Uint8Array) {
  const opening = c.initialWorld, ops = opening.delta.operations;
  const goals: CharacterGoal[] = [], additions: StateOperation[] = [];
  const entities = new Map(c.entities.map(e => [e.id, e]));
  const initial = (id: string, field: string) => ops.filter(op => "field" in op && op.entityId === id && op.field === field);
  const read = (id: string, field: string) => {
    const writes = initial(id, field);
    return writes.length === 1 && writes[0]?.op === "set" ? writes[0].value : undefined;
  };
  const present = new Set(opening.participantPresence?.filter(p => p.mode === "physical"
    && read(p.entityId, "character.alive") === true).map(p => p.entityId));
  const citations = opening.evidence.filter(ref => verifiedPassage(bytes, ref)).sort((a, b) => a.span.startByte! - b.span.startByte!);
  const quotes = citations.map(ref => verifiedPassage(bytes, ref)!);
  // One event can span contiguous opening citations, including their line breaks.
  // Reject even one non-whitespace byte outside the cited opening.
  const withinOpening = (ref: EvidenceRef) => {
    if (!verifiedPassage(bytes, ref)) return false;
    let cursor = ref.span.startByte!;
    const end = ref.span.endByte!;
    const blank = (to: number) => !Buffer.from(bytes.subarray(cursor, to)).toString("utf8").trim();
    for (const { span } of citations) {
      if (span.sourceId !== ref.span.sourceId || span.endByte! <= cursor || span.startByte! >= end) continue;
      if (cursor < span.startByte! && !blank(span.startByte!)) return false;
      cursor = span.endByte!;
      if (cursor >= end) return true;
    }
    return blank(end);
  };
  if (present.size < 2 || !quotes.length) return { goals, additions };
  const visible = c.events.filter(e => {
    if (e.preconditions.length || e.causalParents.length || !sharedPassage(e.evidence, opening.evidence)) return false;
    const time = e.storyTime;
    if (time.kind !== "relative") return true;
    return time.relation === "during" && !time.offset && c.events.some(anchor => anchor.id === time.anchorEventId
      && covered(anchor.evidence, citations) && anchor.observedOutcome.operations.length
      && anchor.observedOutcome.operations.every(op => op.op === "set" && read(op.entityId, op.field) === op.value));
  });
  const needs = new Map<string, Set<string>>();
  const stockItems = new Set<string>();
  for (const stock of visible) for (const op of stock.observedOutcome.operations) {
    if (!covered(stock.evidence, citations) || !stock.evidence.every(ref => verifiedPassage(bytes, ref)) || op.op !== "set" || op.field !== "artifact.quantity" || op.value !== 1) continue;
    const resource = op.entityId, item = entities.get(resource);
    if (item?.kind !== "artifact" || initial(resource, "artifact.custodian").length || initial(resource, "artifact.owner").length
      || initial(resource, op.field).length && read(resource, op.field) !== 1) continue;
    const scene = visible.filter(e => stock.sceneOccurrenceIds?.some(id => e.sceneOccurrenceIds?.includes(id)));
    for (const event of scene) {
      if (!event.participants.includes(resource) || !event.evidence.every(withinOpening)) continue;
      const roles = c.eventParticipations.filter(p => p.eventId === event.id);
      if (!roles.some(p => p.entityId === resource && p.role === "instrument")) continue;
      // A contemporaneous declaration of need can already have a typed result.
      // Never import a later effect or relax the activation of the original goal.
      const users = new Set<string>();
      for (const op of event.observedOutcome.operations) {
        if (op.op === "add-member" && op.field === "character.resourceNeeds" && op.member === resource
          && present.has(op.entityId) && roles.some(p => p.entityId === op.entityId && p.role === "experiencer" && p.presence === "physical")) users.add(op.entityId);
      }
      if (users.size !== event.observedOutcome.operations.length || users.size && (event.storyTime.kind !== "relative"
        || event.storyTime.relation !== "during" || event.storyTime.offset || users.size < 2)) continue;
      const candidates = c.goals.filter(goal => present.has(goal.actorId) && goal.targetIds?.includes(resource)
        && (users.size ? users.has(goal.actorId) && goal.activation?.afterCanonicalEventIds.length === 1
          && goal.activation.afterCanonicalEventIds[0] === event.id && !goal.activation.preconditions.length
          && !goal.activation.afterExperiencedCanonicalEventIds?.length && !goal.activation.storyWindow
          : !goal.activation && !goal.completion?.length)
        && !goal.candidateAction && !goal.actionPatterns?.length && !goal.requiresKnowledge.length
        && !goal.expiry?.length && !goal.blockedByKnowledge?.length
        && covered(goal.evidence, citations) && sharedPassage(goal.evidence, event.evidence)
        && goal.evidence.every(ref => verifiedPassage(bytes, ref))
        && roles.some(p => p.role === "experiencer" && p.entityId === goal.actorId && p.presence === "physical"));
      for (const goal of candidates) {
        const id = goal.actorId, location = read(id, "character.location");
        if (!location || !candidates.some(other => other.actorId !== id && read(other.actorId, "character.location") === location
          && sharedPassage(other.evidence, goal.evidence))) continue;
        const existing = read(id, "character.resourceNeeds");
        if (initial(id, "character.resourceNeeds").length && !(Array.isArray(existing) && existing.includes(resource))) continue;
        const goalId = "request-" + contentHash([id, resource, goal.evidence]).slice(0, 24);
        if (goals.some(g => g.id === goalId) || c.goals.some(g => g.id === goalId)) continue;
        if (!stockItems.has(resource)) {
          stockItems.add(resource);
          if (!initial(resource, op.field).length) additions.push(op);
          const limited = scene.some(e => e.participants.length === 1 && e.participants[0] === resource
            && c.eventParticipations.some(p => p.eventId === e.id && p.role === "theme" && p.entityId === resource)
            && e.evidence.some(ref => {
              const quote = verifiedPassage(bytes, ref);
              return quote && quotes.includes(quote) && singleDeviceLimit(e.title, quote);
            }));
          if (limited && !initial(resource, "artifact.deviceLimit").length) {
            additions.push({ op: "set", entityId: resource, field: "artifact.deviceLimit", value: 1 });
          }
        }
        if (!existing) {
          const items = needs.get(id) ?? new Set<string>();
          items.add(resource);
          needs.set(id, items);
        }
        const required: Predicate = { op: "entity-in", entityId: id, field: "character.resourceNeeds", member: resource };
        const requested: Predicate = { op: "entity-in", entityId: id, field: "character.resourceRequests", member: resource };
        const title = (/\p{Script=Han}/u.test(item.canonicalName) ? "申请使用" : "Request use of ") + item.canonicalName;
        goals.push({
          id: goalId, actorId: id, description: title, targetIds: [resource], priority: goal.priority, requiresKnowledge: [],
          activation: { preconditions: [required, { op: "fact-equals", entityId: id, field: "character.location", value: location }], afterCanonicalEventIds: [] },
          completion: [requested], expiry: [{ op: "entity-in", entityId: id, field: "character.inventory", member: resource },
            { op: "fact-exists", entityId: resource, field: "artifact.custodian" }],
          candidateAction: { title, participants: [id, resource], preconditions: [required],
            action: { lane: "schema-bound", schemaId: REQUEST_RESOURCE, parameters: {}, roleBindings: [
              { roleId: "requester", entityIds: [id] }, { roleId: "item", entityIds: [resource] },
            ] }, proposedDelta: { version: 1, operations: [
            { op: "add-member", entityId: id, field: "character.resourceRequests", member: resource },
          ] } }, evidence: goal.evidence,
        });
      }
    }
  }
  for (const [id, items] of needs) additions.push({ op: "set", entityId: id, field: "character.resourceNeeds", value: [...items].sort() });
  return { goals, additions };
}
