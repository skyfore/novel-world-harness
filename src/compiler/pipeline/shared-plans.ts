import { contentHash } from "../../world/canonical.js";
import type { CharacterGoal } from "../../world/actors.js";
import type { CanonicalEvent } from "../../world/model.js";
import { sharedPassage } from "../../world/semantic-state.js";
import type { PreparedNovelBundle } from "../prepared-cache.js";
import { verifiedPassage } from "./text.js";

type Canon = PreparedNovelBundle["canonical"];

/** Derive a personal planning choice from an ordered offer and two independently
 * anchored commitments. No location, consent, or successful trip is inferred. */
export function sharedRouteChoices(c: Canon, bytes: Uint8Array) {
  const events: CanonicalEvent[] = [], goals: CharacterGoal[] = [];
  const entities = new Map(c.entities.map(e => [e.id, e]));
  const grounded = (item: { evidence: CharacterGoal["evidence"] }) => item.evidence.length && item.evidence.every(r => verifiedPassage(bytes, r));
  const present = (event: CanonicalEvent, id: string) => event.participantPresence?.some(p => p.entityId === id && p.mode === "physical");
  const agent = (event: CanonicalEvent, id: string) => present(event, id) && c.eventParticipations.some(p =>
    p.eventId === event.id && p.role === "agent" && p.presence === "physical" && p.entityId === id);
  const plan = (event: CanonicalEvent, id: string) => {
    const [op] = event.observedOutcome.operations;
    return event.observedOutcome.operations.length === 1 && op?.op === "set" && op.field === "character.plan"
      && op.entityId === id && typeof op.value === "string" ? op.value : undefined;
  };
  for (const aim of c.goals) {
    const proposer = aim.actorId;
    const route = aim.completion?.find(p => p.op === "fact-equals" && p.entityId === proposer && p.field === "character.proposedDestinations");
    const choice = aim.completion?.find(p => p.op === "fact-equals" && p.entityId === proposer && p.field === "character.priorityDestination");
    if (route?.op !== "fact-equals" || choice?.op !== "fact-equals" || !Array.isArray(route.value)
      || route.value.length !== 2 || !grounded(aim)) continue;
    const [first, second] = route.value;
    if (typeof first !== "string" || typeof second !== "string" || first === second || choice.value !== first) continue;
    const a = entities.get(first), b = entities.get(second);
    if (a?.kind !== "location" || b?.kind !== "location") continue;
    const ordered = (value: string) => {
      const start = value.indexOf(a.canonicalName), next = value.indexOf(b.canonicalName);
      return start > 0 && next > start && /(?:先|first)/iu.test(value.slice(0, start))
        && /(?:再|然后|then)/iu.test(value.slice(start + a.canonicalName.length, next))
        && !/(?:并非|拒绝|不接受|假如|如果|是否|[?？]|\b(?:not|if|might)\b)/iu.test(value);
    };
    const offers = c.events.filter(e => e.participants.includes(first) && e.participants.includes(second)
      && agent(e, proposer) && ordered(plan(e, proposer) ?? "") && grounded(e)
      && sharedPassage(e.evidence, aim.evidence) && e.evidence.some(ref => ordered(verifiedPassage(bytes, ref)!))
      && !e.action && !c.eventExecutions.some(x => x.canonicalEventId === e.id && x.action));
    if (offers.length !== 1) continue;
    const offer = offers[0]!;
    const answers = c.events.flatMap(e => {
      if (e.storyTime.kind !== "relative" || e.storyTime.relation !== "after" || e.storyTime.anchorEventId !== offer.id
        || !e.causalParents.includes(offer.id) || !present(e, proposer) || !grounded(e)) return [];
      return e.participants.filter(id => id !== proposer && present(offer, id) && agent(e, id)
        && ordered(plan(e, id) ?? "")).map(actor => ({ actor, event: e }));
    });
    if (answers.length !== 1 || events.some(e => e.id === offer.id)) continue;
    const answer = answers[0]!;
    const actors = [proposer, answer.actor];
    const options: CharacterGoal[] = [];
    for (const actorId of actors) {
      const anchor = actorId === proposer ? offer : answer.event;
      const commitments = c.goals.filter(g => g.actorId === actorId && g.activation?.afterCanonicalEventIds.length === 1
        && g.activation.afterCanonicalEventIds[0] === anchor.id && !g.activation.preconditions.length && !g.activation.storyWindow
        && !g.activation.afterExperiencedCanonicalEventIds?.length && !g.expiry?.length && !g.blockedByKnowledge?.length
        && g.targetIds?.includes(first) && g.targetIds.includes(second) && sharedPassage(g.evidence, anchor.evidence)
        && sharedPassage(g.evidence, offer.evidence) && grounded(g));
      if (commitments.length !== 1) continue;
      const parent = commitments[0]!, id = "first-stop-" + contentHash([offer.id, answer.event.id, actorId, first]).slice(0, 24);
      if (c.goals.some(g => g.id === id)) continue;
      // Keep the actor's own withdrawal condition. In particular, a previously
      // accepted joint plan cannot drive the actor after trust has been lost.
      const partner = actorId === proposer ? answer.actor : proposer;
      const expiry = c.goals.filter(g => g.actorId === actorId && g.targetIds?.includes(partner) && grounded(g))
        .flatMap(g => g.expiry?.filter(p => p.op === "entity-in" && p.entityId === actorId
          && p.field === "character.trustLostIn" && p.member === partner) ?? []);
      options.push({ id, actorId, priority: parent.priority, targetIds: [first], requiresKnowledge: parent.requiresKnowledge,
        ...(expiry.length ? { expiry } : {}),
        description: /\p{Script=Han}/u.test(a.canonicalName) ? "将" + a.canonicalName + "列为第一站" : "Prioritize " + a.canonicalName,
        activation: { afterCanonicalEventIds: [offer.id, answer.event.id], preconditions: [
          { op: "fact-equals", entityId: actorId, field: "character.plan", value: plan(anchor, actorId)! },
          { op: "entity-in", entityId: actorId, field: "character.proposedDestinations", member: first },
        ] },
        completion: [{ op: "fact-equals", entityId: actorId, field: "character.priorityDestination", value: first }],
        evidence: parent.evidence });
    }
    if (options.length !== 2) continue;
    events.push({ ...offer, observedOutcome: { version: 1, operations: [...offer.observedOutcome.operations,
      ...actors.map(entityId => ({ op: "set" as const, entityId, field: "character.proposedDestinations", value: [first, second] }))] } });
    goals.push(...options);
  }
  return { events, goals };
}
