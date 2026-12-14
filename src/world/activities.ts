import type { HistoryPremise } from "./initial.js";
import { deriveAdHocAction } from "./action-invocation.js";
import { contentHash } from "./canonical.js";
import type { WorldModelContext } from "./engine.js";
import type { WorldProjectionBundle } from "./projection-service.js";
import type { ActivityReceipt, CommittedEvent, EventProposal, Possibility, ValidationIssue } from "./model.js";
import type { PossibilityTemplate } from "./possibility-model.js";
import { evaluatePredicateTruth } from "./state.js";

export const ACTIVITY_PREFIX = "scheduled-";

type Schedule = Pick<WorldProjectionBundle, "history" | "state" | "knowledge">;
type Occurrence = { template: PossibilityTemplate; id: string; receipt: ActivityReceipt };

export function activityIssues(templates: readonly PossibilityTemplate[], sharedPast?: readonly HistoryPremise[]): ValidationIssue[] {
  const errors: ValidationIssue[] = [];
  const knownOrigins = sharedPast && new Set(sharedPast.map(item => item.id));
  const pools = new Map<string, string>();
  const byId = new Map(templates.map(item => [item.id, item]));
  const downstream = new Map<string, string[]>(), required = new Map<string, number>();
  for (const item of templates) {
    const rule = item.activity;
    const fail = (message: string) => errors.push({ code: "ACTIVITY_INVALID", path: "possibility/" + item.id, message });
    if (item.id.startsWith(ACTIVITY_PREFIX)) fail("Reserved scheduled occurrence identifier.");
    if (!rule) continue;
    const requiredOrigins = new Set<string>();
    for (const { originId } of rule.requiresPast ?? []) {
      if (knownOrigins && !knownOrigins.has(originId)) fail("Missing historical origin " + originId);
      if (requiredOrigins.has(originId)) fail("An activity cannot select the same origin twice: " + originId);
      requiredOrigins.add(originId);
    }
    if (item.canonicalEventId || item.canonicalScaffold || ["canon-analogue", "actor-plan", "player-choice", "due-process"].includes(item.kind)
      || item.timeAdvance || item.candidateWindow || item.dueAtElapsedDays !== undefined || item.causalLinks?.length || item.causalParents.length) {
      fail("A scheduled activity uses its own due dates and receipt triggers, independent of canon and process clocks.");
    }
    if (!item.evidence.length || ![item.proposedDelta, item.proposedKnowledge, item.proposedProcesses, item.proposedNorms, item.proposedSemantics]
      .some(delta => delta?.operations.length)) fail("Scheduling needs a source and a concrete consequence.");
    if ((rule.instruments.length || rule.requiresKnowledge.length || rule.requiresPractice) && !item.sourceActorId) {
      fail("Tools, practice and knowledge must be bound to the acting body.");
    }
    if (item.sourceActorId && (!item.participants.includes(item.sourceActorId)
      || !item.participantPresence?.some(p => p.entityId === item.sourceActorId && p.mode === "physical"))) {
      fail("The acting body must be physically present for a scheduled task.");
    }
    if (rule.observations.some(observation => !item.participants.includes(observation.actorId)
      || !item.participantPresence?.some(p => p.entityId === observation.actorId && p.mode === "physical"))) {
      fail("Activity observations require a physically present participant. Use delivery for remote reports.");
    }
    if (rule.after && (!byId.get(rule.after.templateId)?.activity || rule.after.templateId === item.id)) fail("Unknown or self-triggered receipt.");
    if (rule.expects && (!rule.observations.some(o => o.actorId === rule.expects!.actorId)
      || byId.get(rule.expects.replyTemplateId)?.activity?.after?.templateId !== item.id)) {
      fail("An expectation needs a witnessed promise and a reply tied to that exact occurrence.");
    }
    if (rule.after?.unlessObserved) {
      const promise = byId.get(rule.after.templateId)?.activity?.expects;
      if (!promise || promise.actorId !== item.sourceActorId || promise.replyTemplateId !== rule.after.unlessObserved
        || item.id === promise.replyTemplateId) fail("Only the waiting actor can reconsider after witnessing the promised reply.");
    }
    const causes = new Set([rule.after, rule.requiresPractice].flatMap(edge => edge ? [edge.templateId] : []));
    required.set(item.id, causes.size);
    for (const id of causes) {
      const list = downstream.get(id) ?? [];
      list.push(item.id);
      downstream.set(id, list);
    }
    if (rule.requiresPractice && (!byId.get(rule.requiresPractice.templateId)?.activity
      || byId.get(rule.requiresPractice.templateId)?.sourceActorId !== item.sourceActorId)) fail("Practice must belong to this actor.");
    if (rule.pool) {
      const hash = contentHash(rule.pool);
      if (pools.has(rule.pool.id) && pools.get(rule.pool.id) !== hash) fail("Conflicting capacity, renewal or allocation for pool " + rule.pool.id);
      pools.set(rule.pool.id, hash);
    }
  }
  const queue = [...required].flatMap(([id, count]) => count === 0 ? [id] : []);
  for (const id of queue) for (const next of downstream.get(id) ?? []) {
    const left = required.get(next)! - 1;
    required.set(next, left);
    if (!left) queue.push(next);
  }
  if (queue.length !== required.size) errors.push({ code: "ACTIVITY_DEPENDENCY_UNRESOLVED", message: "Activity chain has no initial occurrence." });
  return errors;
}

function actorCanProceed(item: PossibilityTemplate, projection: Schedule) {
  const actor = item.sourceActorId, rule = item.activity!, values = projection.state.values;
  if (actor) {
    if (values[actor]?.["character.alive"] !== true) return false;
    if (!rule.instruments.every(id => {
      const tool = values[id];
      return tool?.["artifact.owner"] === actor
        && (tool["artifact.custodian"] === undefined || tool["artifact.custodian"] === actor)
        && (tool["artifact.location"] === undefined || tool["artifact.location"] === values[actor]?.["character.location"]);
    })) return false;
    if (!rule.requiresKnowledge.every(id => {
      const fact = projection.knowledge.actors[actor]?.[id];
      return fact?.status === "knows" && fact.reception?.understood !== false;
    })) return false;
  }
  const bodies = item.participantPresence?.filter(p => p.mode === "physical").map(p => p.entityId) ?? [];
  if (bodies.some(id => values[id]?.["character.alive"] !== true)) return false;
  if (bodies.length > 1) {
    const location = values[bodies[0]!]?.["character.location"];
    if (!location || !bodies.every(id => values[id]?.["character.location"] === location)) return false;
  }
  const truth = (p: PossibilityTemplate["preconditions"][number]) => evaluatePredicateTruth(projection.state, p);
  return item.preconditions.every(p => truth(p) === "true") && [...item.blockers, ...(item.expiry ?? [])].every(p => truth(p) === "false");
}

function witnessedReplies(events: readonly CommittedEvent[], actorId: string) {
  return new Map(events.flatMap(event => {
    const trigger = event.activityReceipt?.triggerEventId;
    const observation = event.actorObservations?.find(item => item.actorId === actorId);
    return trigger && observation ? [[trigger, observation.summary] as const] : [];
  }));
}

/** Only personal observations reach narration. Silent delivery and no delivery look identical. */
export function actorExpectations(templates: readonly PossibilityTemplate[], projection: Pick<Schedule, "history" | "state">, actorId: string) {
  const promises = new Map(templates.flatMap(item => item.activity?.expects?.actorId === actorId
    ? [[item.id, item.activity.expects] as const] : []));
  if (!promises.size) return [];
  const replies = new Set([...promises.values()].map(item => item.replyTemplateId));
  const witnessed = new Map<string, string>();
  const pending = new Map<string, { observation: string; dueDay: number }>();
  const today = projection.state.logicalTime.elapsedDays ?? 0;
  for (const { event } of projection.history) {
    const receipt = event.activityReceipt;
    if (!receipt) continue;
    const observation = event.actorObservations?.find(item => item.actorId === actorId);
    if (!observation) continue;
    const expected = promises.get(receipt.templateId);
    if (expected) pending.set(event.eventId, { observation: observation.summary,
      dueDay: (event.logicalTime.elapsedDays ?? 0) + expected.withinDays });
    if (receipt.triggerEventId && replies.has(receipt.templateId)) witnessed.set(receipt.triggerEventId, observation.summary);
  }
  const records = [...pending].map(([eventId, item]) => {
    const reply = witnessed.get(eventId);
    return { observation: item.observation, status: reply ? "acknowledged" as const
      : today >= item.dueDay ? "unconfirmed" as const : "waiting" as const, ...(reply ? { reply } : {}) };
  });
  // Unrelated events cannot crowd out an overdue promise.
  return [...records.filter(item => item.status === "unconfirmed").slice(-8),
    ...records.filter(item => item.status === "waiting").slice(-4),
    ...records.filter(item => item.status === "acknowledged").slice(-4)];
}

/** Rebuilt only from pinned rules and actual history. A fork inherits past allocations and never future reservations. */
export function dueActivities(templates: readonly PossibilityTemplate[], projection: Schedule, controlledActorId?: string, sharedPast: readonly HistoryPremise[] = []): Occurrence[] {
  if (!templates.some(item => item.activity)) return [];
  const issues = activityIssues(templates);
  if (issues.length) throw new Error(issues.map(issue => issue.message).join(", "));
  const today = projection.state.logicalTime.elapsedDays ?? 0;
  const past = new Map<string, CommittedEvent[]>(), used = new Map<string, number>();
  for (const { event } of projection.history) {
    const receipt = event.activityReceipt;
    if (!receipt) continue;
    const events = past.get(receipt.templateId) ?? [];
    events.push(event);
    past.set(receipt.templateId, events);
    if (receipt.poolId) {
      const key = receipt.poolId + "/" + receipt.poolPeriod;
      used.set(key, (used.get(key) ?? 0) + 1);
    }
  }
  const prior = new Map(sharedPast.map(premise => [premise.id, premise.resolution]));
  const ready: Occurrence[] = [];
  for (const template of templates) {
    const rule = template.activity;
    if (!rule || today < rule.startDay || (controlledActorId && template.sourceActorId === controlledActorId)) continue;
    const origins = (rule.requiresPast ?? []).flatMap(required => {
      const resolution = prior.get(required.originId);
      return resolution && resolution.basis !== "unresolved" && resolution.alternativeId === required.alternativeId
        ? [{ ...required, basis: resolution.basis }] : [];
    });
    if (origins.length !== (rule.requiresPast?.length ?? 0) || !actorCanProceed(template, projection)) continue;
    if (rule.requiresPractice) {
      const { templateId, withinDays, count } = rule.requiresPractice;
      const nth = past.get(templateId)?.at(-count);
      if (!nth || (withinDays !== undefined && today - (nth.logicalTime.elapsedDays ?? 0) > withinDays)) continue;
    }
    const own = past.get(template.id) ?? [];
    const last = own.at(-1)?.activityReceipt;
    const next = last ? last.occurrence + 1 : 0;
    let occurrence = next, dueDay = rule.startDay;
    let triggerEventId: string | undefined;
    if (rule.after) {
      const triggers = past.get(rule.after.templateId) ?? [];
      if (rule.after.unlessObserved && template.sourceActorId) {
        const replies = witnessedReplies(past.get(rule.after.unlessObserved) ?? [], template.sourceActorId);
        while (occurrence < triggers.length && replies.has(triggers[occurrence]!.eventId)) occurrence++;
      }
      const trigger = triggers[occurrence];
      if (!trigger) continue;
      dueDay = Math.max(dueDay, (trigger.logicalTime.elapsedDays ?? 0) + rule.after.delayDays);
      triggerEventId = trigger.eventId;
    } else if (rule.repeat) {
      const latest = Math.floor((today - rule.startDay) / rule.repeat.everyDays);
      if (rule.repeat.missed === "expire") occurrence = latest;
      if (latest < next || occurrence >= (rule.repeat.occurrences ?? Infinity)) continue;
      dueDay += occurrence * rule.repeat.everyDays;
    } else if (next) continue;
    if (dueDay > today || !Number.isSafeInteger(occurrence)) continue;
    const period = rule.pool?.renewDays ? Math.floor(today / rule.pool.renewDays) : 0;
    const receipt: ActivityReceipt = {
      templateId: template.id, templateHash: contentHash(template), occurrence, dueDay,
      skipped: occurrence - next,
      ...(origins.length ? { origins } : {}),
      consecutiveAbsences: rule.pool?.renewDays ? Math.max(0, period - (last?.poolPeriod ?? (Math.floor(rule.startDay / rule.pool.renewDays) - 1)) - 1) : 0,
      ...(triggerEventId ? { triggerEventId } : {}),
      ...(rule.responsibleId ? { responsibleId: rule.responsibleId } : {}),
      ...(rule.pool ? { poolId: rule.pool.id, poolPeriod: period } : {}),
    };
    ready.push({ template, id: ACTIVITY_PREFIX + contentHash([template.id, occurrence, triggerEventId ?? null]), receipt });
  }
  // Each refresh reserves only currently available places, rechecking after each actual commit.
  const absence = (entry: Occurrence) => entry.template.activity!.pool?.allocation === "longest-absent" ? entry.receipt.consecutiveAbsences : 0;
  ready.sort((a, b) => absence(b) - absence(a) || b.template.activity!.priority - a.template.activity!.priority
    || a.receipt.dueDay - b.receipt.dueDay || a.template.id.localeCompare(b.template.id));
  return ready.filter(({ template, receipt }) => {
    const pool = template.activity!.pool;
    if (!pool) return true;
    const key = pool.id + "/" + receipt.poolPeriod, taken = used.get(key) ?? 0;
    if (taken >= pool.capacity) return false;
    used.set(key, taken + 1);
    return true;
  });
}

export function scheduledPossibilities(templates: readonly Possibility[], projection: Schedule, controlledActorId?: string, sharedPast?: readonly HistoryPremise[]): Possibility[] {
  if (!templates.some(item => item.activity)) return [...templates];
  const sources = new Map(templates.map(item => [item.id, item]));
  const plain = templates.map(({ branchId, evaluatedAtCommit, ...template }) => template);
  return [...templates.filter(item => !item.activity), ...dueActivities(plain, projection, controlledActorId, sharedPast)
    .map(({ template, id }) => ({ ...sources.get(template.id)!, id }))];
}

/** Recompute at the actual parent. No caller can mint a receipt or change its costs. */
export function verifyScheduledProposal(proposal: EventProposal, context: WorldModelContext, projection: Schedule, controlledActorId?: string) {
  const templates = context.possibilityTemplates ?? [];
  if (!proposal.possibilityId || (!proposal.possibilityId.startsWith(ACTIVITY_PREFIX)
    && !templates.some(item => item.activity && item.id === proposal.possibilityId))) return {};
  const slot = dueActivities(templates, projection, controlledActorId, context.initialWorld?.sharedPast).find(entry => entry.id === proposal.possibilityId);
  if (slot && proposal.source === "background") {
    const t = slot.template;
    const action = t.action ?? (t.sourceActorId ? deriveAdHocAction({ kind: "act", description: t.title,
      delta: t.proposedDelta ?? { version: 1, operations: [] }, preconditions: t.preconditions }) : undefined);
    const effects = (value: EventProposal | PossibilityTemplate) => contentHash([
      value.title, value.participants, value.participantPresence ?? [], value.evidence, value.action ?? null, value.preconditions,
      value.proposedDelta?.operations ?? [], value.proposedKnowledge?.operations ?? [],
      value.proposedProcesses?.operations ?? [], value.proposedSemantics?.operations ?? [], value.proposedNorms?.operations ?? [],
    ]);
    if (t.sourceActorId === proposal.actorId && effects({ ...t, action }) === effects(proposal)
      && !proposal.causalRelations?.length && !proposal.causalParents.length
      && proposal.proposedTime.kind === "unknown" && !proposal.progress && !proposal.actorAffects?.length
      && !proposal.timeAdvance && !proposal.spokenUtterances?.length && !proposal.writtenMessages?.length
      && !proposal.supersedesCanonicalEventIds?.length && !proposal.canonicalAdaptation
      && contentHash(proposal.actorObservations ?? []) === contentHash(t.activity!.observations)) return { receipt: slot.receipt };
  }
  return { error: { code: "ACTIVITY_NOT_AUTHORIZED", message: "Opportunity absent, consumed or outside its grounded effects.", path: "possibilityId" } };
}
