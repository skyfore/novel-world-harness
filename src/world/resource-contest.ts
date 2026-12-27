import { contentHash } from "./canonical.js";
import type { CommitProposalResult, WorldEngine, WorldModelContext } from "./engine.js";
import type { CanonicalEvent, Entity, EventProposal, ResourceContest, ValidationIssue, WorldState } from "./model.js";

export const APPROVE_RESOURCE = "base-action-approve-resource";
export const BID_RESOURCE = "base-action-bid-resource";
const approval = "artifact.approvedRecipient";
const bids = "character.resourceBids";
const hasBid = (state: WorldState, actor: string, resource: string) => {
  const items = state.values[actor]?.[bids];
  return Array.isArray(items) && items.includes(resource);
};

export function occurrenceMeaningIssues(event: CanonicalEvent, entities: ReadonlyMap<string, Entity>, events: ReadonlyMap<string, CanonicalEvent>): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const denial = event.negatedJourney;
  if (denial && (entities.get(denial.actorId)?.kind !== "character" || entities.get(denial.destinationId)?.kind !== "location"
    || !event.participants.includes(denial.actorId) || !event.participants.includes(denial.destinationId)
    || event.observedOutcome.operations.some(op => "field" in op && op.field === "character.location" && op.entityId === denial.actorId))) {
    issues.push({ code: "INVALID_NEGATED_JOURNEY", message: "A denied journey requires both participants and must not relocate the actor." });
  }
  const rule = event.resourceContest;
  if (!rule) return issues;
  const attempt = events.get(rule.attemptEventId), trigger = events.get(rule.triggerEventId);
  const physical = (e: CanonicalEvent, id: string) => entities.get(id)?.kind === "character" && e.participants.includes(id)
    && e.participantPresence?.some(p => p.entityId === id && p.mode === "physical");
  if (!trigger || !attempt || trigger.id === event.id || attempt.id === event.id || !physical(event, rule.adjudicatorId)
    || [event, trigger, attempt].some(item => !item.evidence.some(ref => ref.strength === "explicit"
      && event.evidence.some(citation => citation.span.sourceId === ref.span.sourceId)))
    || attempt.storyTime.kind === "relative" && attempt.storyTime.offset !== undefined
    || entities.get(rule.resourceId)?.kind !== "artifact" || !event.participants.includes(rule.resourceId)
    || !attempt.participants.includes(rule.resourceId) || !rule.contenderIds.every(id => physical(attempt, id)
      && attempt.observedOutcome.operations.some(op => op.op === "add-member" && op.entityId === id
        && op.field === bids && op.member === rule.resourceId))
    || attempt.storyTime.kind !== "relative" || attempt.storyTime.anchorEventId !== trigger.id || attempt.storyTime.relation !== "during"
    || event.storyTime.kind !== "relative" || event.storyTime.anchorEventId !== attempt.id || event.storyTime.relation !== "after"
    || Object.values(rule.relativeMentions ?? {}).some(({ evidence }) => evidence.strength !== "explicit"
      || !event.evidence.some(r => r.strength === "explicit" && r.span.sourceId === evidence.span.sourceId
        && r.span.startByte! <= evidence.span.startByte! && r.span.endByte! >= evidence.span.endByte!))
    || Object.values(rule.relativeRoles ?? {}).some(id => entities.get(id)?.kind !== "character"
      || !event.participants.includes(id) || attempt.participants.includes(id))
    || [attempt, event].some(e => e.observedOutcome.operations.some(op => "field" in op && op.entityId === rule.resourceId
      && ["artifact.owner", "artifact.custodian", approval].includes(op.field)))) {
    issues.push({ code: "INVALID_RESOURCE_CONTEST", message: "Bind the two physical contenders, item, trigger and adjudicator. An open contest may not preselect a recipient." });
  }
  return issues;
}

/** A role label in an adjudication is resolved only on the branch where scores are known. */
export function relativeContestRoles(eventIds: readonly string[], events: ReadonlyMap<string, CanonicalEvent>) {
  return new Set(eventIds.flatMap(id => Object.values(events.get(id)?.resourceContest?.relativeRoles ?? {})));
}

function inWindow(rule: ResourceContest, state: WorldState, context: WorldModelContext, realized?: ReadonlySet<string>) {
  const trigger = context.events?.get(rule.triggerEventId);
  if (!trigger) return false;
  const clock = state.logicalTime.storyTime;
  if (clock?.kind === "relative") return realized?.has(trigger.id) && clock.anchorEventId === trigger.id
    && clock.relation === "during" && !clock.offset;
  // At a scene cut the clock is already at the trigger, but its outcome is
  // not yet realized. Never equate two unanchored or unknown times.
  return trigger.storyTime.kind !== "unknown" && trigger.storyTime.kind !== "relative" && clock
    && contentHash(trigger.storyTime) === contentHash(clock);
}

function winner(rule: ResourceContest, scores: readonly [number, number]) {
  return scores[0] === scores[1] ? undefined : rule.contenderIds[scores[0] > scores[1] ? 0 : 1];
}

/** Enforce one decision at the engine boundary, including raw ad-hoc proposals. */
export function resourceDecisionIssues(proposal: EventProposal, state: WorldState, context: WorldModelContext,
  realized?: ReadonlySet<string>): ValidationIssue[] {
  const failures: ValidationIssue[] = [];
  const fail = (code: string, message: string) => failures.push({ code, message });
  const operations = proposal.proposedDelta.operations;
  const decision = proposal.resourceDecision;
  if (decision && (operations.length !== 1 || !operations.some(op => op.op === "set" && op.field === approval))) {
    fail("INVALID_RESOURCE_DECISION", "An approval may only set the approved recipient.");
  }
  for (const op of operations) {
    if (!("field" in op)) continue;
    // During a contest, a direct transfer cannot substitute for approval.
    if (proposal.source === "actor" || proposal.source === "player") {
      const actor = op.op === "set" && ["artifact.owner", "artifact.custodian"].includes(op.field) && typeof op.value === "string"
        ? op.value : op.field === "character.inventory" ? op.entityId : undefined;
      if (actor && context.events) for (const { resourceContest: rule } of context.events.values()) {
        if (!rule?.contenderIds.includes(actor)) continue;
        const acquires = op.field !== "character.inventory" ? op.entityId === rule.resourceId
          : op.op === "add-member" ? op.member === rule.resourceId
            : op.op === "set" && Array.isArray(op.value) && op.value.includes(rule.resourceId);
        if (acquires && inWindow(rule, state, context, realized) && state.values[rule.resourceId]?.[approval] !== actor) {
          fail("RESOURCE_APPROVAL_MISSING", "The contender has no approval to acquire this item.");
          break;
        }
      }
    }
    if (op.field === bids) {
      const occurrence = proposal.source === "canon-candidate" && proposal.possibilityId?.startsWith("canon-")
        ? context.events?.get(proposal.possibilityId.slice(6)) : undefined;
      if (occurrence?.observedOutcome.operations.some(change => contentHash(change) === contentHash(op))) continue;
      const rule = op.op === "add-member" && [...(context.events?.values() ?? [])].find(e =>
        e.resourceContest?.resourceId === op.member && e.resourceContest.contenderIds.includes(op.entityId)
        && inWindow(e.resourceContest, state, context, realized))?.resourceContest;
      if (rule && state.values[rule.resourceId]?.[approval] != null) fail("RESOURCE_ALREADY_APPROVED", "An approval is already committed for this item.");
      else if (!rule || proposal.actorId !== op.entityId || hasBid(state, op.entityId, rule.resourceId)
        || proposal.action?.lane !== "schema-bound" || proposal.action.schemaId !== BID_RESOURCE) {
        fail("RESOURCE_BID_INVALID", "The actor must submit their own first bid during an open contest.");
      }
    }
    if (op.field !== approval) continue;
    const event = decision && context.events?.get(decision.ruleEventId);
    const rule = event?.resourceContest;
    if (!rule || !decision || !event || !context.events || occurrenceMeaningIssues(event, context.entities, context.events).length
      || proposal.action?.lane !== "schema-bound" || proposal.action.schemaId !== APPROVE_RESOURCE
      || proposal.source !== "actor" || proposal.actorId !== rule.adjudicatorId || op.entityId !== rule.resourceId
      || op.op !== "set" || !rule.contenderIds.includes(String(op.value)) || !inWindow(rule, state, context, realized)) {
      fail("INVALID_RESOURCE_DECISION", "Only the designated adjudicator may approve a current contender.");
      continue;
    }
    if (state.values[rule.resourceId]?.[approval] != null) fail("RESOURCE_ALREADY_APPROVED", "An approval is already committed for this item.");
    if (state.values[rule.resourceId]?.["artifact.quantity"] !== 1) fail("RESOURCE_STOCK_UNKNOWN", "The decision requires a single available item.");
    if (!rule.contenderIds.every(id => hasBid(state, id, rule.resourceId))) fail("RESOURCE_BIDS_INCOMPLETE", "Both contenders must have acted.");
    if (winner(rule, decision.priorities) !== op.value) fail("RESOURCE_PRIORITY_REQUIRED", "A unique higher priority is required.");
  }
  return failures;
}

export type ResourceContestInput = {
  branchId: string; expectedHead: string; ruleEventId: string;
  /** Trusted host input, independent of proposal order and player control. */
  priorities?: Readonly<Record<string, number>>;
};

export async function resolveResourceContest(engine: WorldEngine, input: ResourceContestInput,
  commitDecision: (proposal: EventProposal) => Promise<CommitProposalResult>) {
  const { branchId, expectedHead, ruleEventId, priorities } = input;
  if (await engine.branches.readHead(branchId) !== expectedHead) throw new Error("STALE_PARENT: refresh the contest before deciding.");
  const context = await engine.contextForCommit(expectedHead);
  const event = context.events?.get(ruleEventId), rule = event?.resourceContest;
  if (!event || !rule || !context.events || occurrenceMeaningIssues(event, context.entities, context.events).length) {
    throw new Error("INVALID_RESOURCE_CONTEST: no source-supported decision for this event.");
  }
  const state = await engine.projector.project(expectedHead);
  const pending = (reason: string) => ({ status: "pending" as const, reason, head: expectedHead });
  if (state.values[rule.resourceId]?.[approval] != null) return pending("already-approved");
  if (!rule.contenderIds.every(id => hasBid(state, id, rule.resourceId))) return pending("missing-bid");
  const [left, right] = rule.contenderIds;
  const a = priorities?.[left], b = priorities?.[right];
  if (a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b)) return pending("missing-priority");
  const scores: [number, number] = [a, b], recipient = winner(rule, scores);
  if (!recipient) return pending("tied-priority");
  const other = recipient === left ? right : left;
  const proposal: EventProposal = {
    proposalId: "approval-" + contentHash([ruleEventId, recipient, expectedHead, scores]).slice(0, 24),
    branchId, expectedParentCommit: expectedHead, source: "actor", actorId: rule.adjudicatorId,
    participants: [rule.adjudicatorId, rule.resourceId, ...rule.contenderIds],
    participantPresence: [rule.adjudicatorId, ...rule.contenderIds].map(entityId => ({ entityId, mode: "physical" })),
    title: event.title, proposedTime: state.logicalTime.storyTime ?? { kind: "unknown" },
    action: { lane: "schema-bound", schemaId: APPROVE_RESOURCE, parameters: {}, roleBindings: [
      { roleId: "adjudicator", entityIds: [rule.adjudicatorId] }, { roleId: "item", entityIds: [rule.resourceId] },
      { roleId: "recipient", entityIds: [recipient] }, { roleId: "other", entityIds: [other] },
    ] },
    resourceDecision: { ruleEventId, priorities: scores }, evidence: event.evidence, causalParents: [],
    preconditions: rule.contenderIds.map(entityId => ({ op: "entity-in", entityId, field: bids, member: rule.resourceId })),
    proposedDelta: { version: 1, operations: [{ op: "set", field: approval, entityId: rule.resourceId, value: recipient }] },
  };
  const accepted = await commitDecision(proposal);
  if (!accepted.report.accepted || !accepted.eventHash) throw new Error(accepted.report.errors.map(i => i.code + " " + i.message).join(", "));
  // Rebuild against the committed head. Do not re-use an earlier denial or
  // let another writer change the state against which the loser is assessed.
  const retry = await engine.previewProposalAtCommit({
    proposalId: "reassess-" + contentHash([ruleEventId, other, accepted.newHead]).slice(0, 24), branchId,
    expectedParentCommit: accepted.newHead, source: engine.controlledActorId === other ? "player" : "actor", actorId: other,
    title: "Reassess resource bid", participants: [other, rule.resourceId], participantPresence: [{ entityId: other, mode: "physical" }],
    action: { lane: "schema-bound", schemaId: BID_RESOURCE, parameters: {},
      roleBindings: [{ roleId: "bidder", entityIds: [other] }, { roleId: "item", entityIds: [rule.resourceId] }] },
    proposedTime: state.logicalTime.storyTime ?? { kind: "unknown" }, causalParents: [], evidence: event.evidence,
    preconditions: [{ op: "entity-in", entityId: other, field: "character.resourceNeeds", member: rule.resourceId }],
    proposedDelta: { version: 1, operations: [{ op: "add-member", entityId: other, field: bids, member: rule.resourceId }] },
  });
  const reasons = retry.report.errors.map(issue => issue.code);
  if (retry.report.accepted || !reasons.includes("RESOURCE_ALREADY_APPROVED")) throw new Error("RESOURCE_REASSESSMENT_FAILED");
  return { status: "approved" as const, recipient, eventHash: accepted.eventHash, head: accepted.newHead,
    roles: {
      ...(rule.relativeRoles ? { [rule.relativeRoles.higher]: recipient, [rule.relativeRoles.other]: other } : {}),
      ...(rule.relativeMentions ? { [rule.relativeMentions.higher.mentionId]: recipient, [rule.relativeMentions.other.mentionId]: other } : {}),
    },
    reassessment: { actorId: other, head: retry.previousHead, reasons } };
}
