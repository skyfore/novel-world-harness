import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { BASE_ACTION_SCHEMAS } from "../src/compiler/pipeline/domain-modules.js";
import { WorldEngine } from "../src/world/engine.js";
import { canonicalEventSchema, type Entity, type EventProposal, type StoryTime } from "../src/world/model.js";
import { APPROVE_RESOURCE, BID_RESOURCE, occurrenceMeaningIssues } from "../src/world/resource-contest.js";
import { StateSchemaRegistry, DEFAULT_STATE_FIELDS } from "../src/world/state.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
const evidence = [{ span: { sourceId: "book", startLine: 1, endLine: 1, startByte: 0, endByte: 5, quoteHash: "quote" }, strength: "explicit" as const }];
const shift = { kind: "ordinal", label: "second shift", orderHint: 2 } as const;
const bidders = ["first", "second"];
const rule = { resourceId: "tool", adjudicatorId: "referee", triggerEventId: "shift", attemptEventId: "reach",
  contenderIds: bidders, allocation: "unique-higher-priority" };
function event(id: string, participants: string[], storyTime: StoryTime) {
  return canonicalEventSchema.parse({ id, title: id, participants, storyTime, evidence, preconditions: [], causalParents: [], confidence: 1,
    participantPresence: participants.filter(p => p !== "tool").map(entityId => ({ entityId, mode: "physical" })),
    observedOutcome: { version: 1, operations: id === "reach" ? bidders.map(entityId => ({
      op: "add-member", field: "character.resourceBids", entityId, member: "tool",
    })) : [] }, ...(id === "allocate" ? { resourceContest: rule } : {}) });
}
const trigger = event("shift", [], shift);
const attempt = event("reach", [...bidders, "tool"], { kind: "relative", anchorEventId: "shift", relation: "during" });
const decision = event("allocate", ["referee", "tool"], { kind: "relative", anchorEventId: "reach", relation: "after" });
const events = new Map([trigger, attempt, decision].map(e => [e.id, e]));
const entities = new Map<string, Entity>([...bidders, "referee", "tool"].map(id =>
  [id, { id, kind: id === "tool" ? "artifact" : "character", canonicalName: id, aliases: [], evidence }]));

async function fixture(early = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-contest-"));
  roots.push(root);
  const engine = new WorldEngine(root, { sourceId: "book", entities, events, rules: new Map(),
    actionSchemas: new Map(BASE_ACTION_SCHEMAS.map(schema => [schema.id, schema])),
    stateSchema: new StateSchemaRegistry(DEFAULT_STATE_FIELDS) }, undefined, "first");
  const head = await engine.createBranch("main", "main", { version: 1, operations: [
    { op: "set", entityId: "tool", field: "artifact.quantity", value: 1 },
    ...bidders.map(entityId => ({ op: "set" as const, entityId, field: "character.resourceNeeds", value: ["tool"] })),
    ...(early ? [] : attempt.observedOutcome.operations),
  ] }, undefined, "book", undefined, evidence, { storyTime: early ? { ...shift, label: "first shift", orderHint: 1 } : shift });
  const base = { branchId: "main", expectedHead: head, ruleEventId: "allocate" };
  const proposal = { branchId: "main", expectedParentCommit: head, title: "Apply", source: "player" as const, actorId: "first",
    participants: ["first", "tool"], causalParents: [], evidence, preconditions: [], proposedTime: shift, proposalId: "apply" };
  return { engine, base, proposal };
}

it("requires anchored physical contenders and refuses to bake a winner into the source", () => {
  expect(occurrenceMeaningIssues(decision, entities, events)).toEqual([]);
  const invalid = new Map(events).set("reach", { ...attempt, participantPresence: [] });
  expect(occurrenceMeaningIssues(decision, entities, invalid)[0]?.code).toBe("INVALID_RESOURCE_CONTEST");
  expect(occurrenceMeaningIssues({ ...decision, observedOutcome: { version: 1, operations: [
    { op: "set", field: "artifact.custodian", entityId: "tool", value: "first" },
  ] } }, entities, events)[0]?.code).toBe("INVALID_RESOURCE_CONTEST");
  expect(canonicalEventSchema.safeParse({ ...decision, resourceContest: { ...rule, contenderIds: ["first", "first"] } }).success).toBe(false);
});

it("rejects a premature bid, even if the proposal names the future trigger time", async () => {
  const { engine, proposal, base } = await fixture(true);
  const bid: EventProposal = { ...proposal, action: { lane: "schema-bound", schemaId: BID_RESOURCE, parameters: {}, roleBindings: [
    { roleId: "bidder", entityIds: ["first"] }, { roleId: "item", entityIds: ["tool"] },
  ] }, proposedDelta: { version: 1, operations: [attempt.observedOutcome.operations[0]!] } };
  expect((await engine.commitProposal(bid)).report.errors.map(e => e.code)).toContain("RESOURCE_BID_INVALID");
  expect(await engine.branches.readHead("main")).toBe(base.expectedHead);
});

it("refuses direct acquisition or a forged referee action, even with a valid score order", async () => {
  const { engine, proposal, base } = await fixture();
  const direct: EventProposal = { ...proposal, proposedDelta: { version: 1, operations: [
    { op: "set", entityId: "tool", field: "artifact.custodian", value: "first" },
  ] } };
  expect((await engine.commitProposal(direct)).report.errors.map(e => e.code)).toContain("RESOURCE_APPROVAL_MISSING");
  const inventory: EventProposal = { ...proposal, proposedDelta: { version: 1, operations: [
    { op: "set", entityId: "first", field: "character.inventory", value: ["tool"] },
  ] } };
  expect((await engine.commitProposal(inventory)).report.errors.map(e => e.code)).toContain("RESOURCE_APPROVAL_MISSING");
  const forged: EventProposal = { ...proposal, source: "actor", actorId: "referee", participants: ["referee", "tool", ...bidders],
    resourceDecision: { ruleEventId: "allocate", priorities: [2, 1] },
    action: { lane: "schema-bound", schemaId: APPROVE_RESOURCE, parameters: {}, roleBindings: [
      { roleId: "adjudicator", entityIds: ["referee"] }, { roleId: "item", entityIds: ["tool"] },
      { roleId: "recipient", entityIds: ["first"] }, { roleId: "other", entityIds: ["second"] },
    ] }, proposedDelta: { version: 1, operations: [{ op: "set", field: "artifact.approvedRecipient", entityId: "tool", value: "first" }] } };
  expect((await engine.commitProposal(forged)).report.errors.map(e => e.code)).toContain("RESOURCE_DECISION_NOT_AUTHORIZED");
  expect(await engine.branches.readHead("main")).toBe(base.expectedHead);
});

it("leaves uncertain priorities open and adjudicates once against the live branch", async () => {
  const { engine, base } = await fixture();
  for (const priorities of [undefined, { first: 2 }, { first: NaN, second: 1 }, { first: 1, second: 1 }]) {
    expect(await engine.resolveResourceContest({ ...base, priorities })).toMatchObject({ status: "pending", head: base.expectedHead });
  }
  const input = { ...base, priorities: { second: 2, first: 1 } };
  const result = await engine.resolveResourceContest(input);
  expect(result).toMatchObject({ status: "approved", recipient: "second",
    reassessment: { actorId: "first", head: result.head, reasons: expect.arrayContaining(["RESOURCE_ALREADY_APPROVED"]) } });
  expect((await engine.projector.project(result.head)).values.tool).toEqual({ "artifact.quantity": 1, "artifact.approvedRecipient": "second" });
  await expect(engine.resolveResourceContest(input)).rejects.toThrow("STALE_PARENT");
  expect(await engine.resolveResourceContest({ ...base, expectedHead: result.head, priorities: { second: 1, first: 2 } }))
    .toMatchObject({ reason: "already-approved" });
  expect(await engine.branches.readHead("main")).toBe(result.head);
});
