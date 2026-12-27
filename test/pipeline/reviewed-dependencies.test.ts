import { expect, it } from "vitest";
import { identityResolutionSchema } from "../../src/compiler/entity-resolution.js";
import { reconcileLife } from "../../src/compiler/life-dependencies.js";
import { destinationChoices } from "../../src/compiler/pipeline/execution-repair.js";
import { characterGoalSchema } from "../../src/world/actors.js";
import { bindEvidence } from "../../src/compiler/pipeline/artifacts.js";
import { lifeReviewSchema } from "../../src/compiler/pipeline/store.js";
import { ScopeText } from "../../src/compiler/pipeline/text.js";
import type { PreparedNovelBundle } from "../../src/compiler/prepared-cache.js";
import { canonicalEventSchema } from "../../src/world/model.js";

const bytes = Buffer.from("林未去港口。林留下。林提议先去港口再去城门。");
const text = new ScopeText("book", bytes, [
  { label: "u0001", unitId: "line", text: bytes.toString(), narrative: true, startByte: 0, endByte: bytes.length },
]);
const clause = { unit: "u0001", text: "林未去港口" };
const second = { unit: "u0001", text: "林留下" };
const evidence = text.evidence(text.span(clause));
const denial = canonicalEventSchema.parse({ id: "denial", title: "Did not go", participants: ["lin", "port"], evidence: [evidence],
  negatedJourney: { actorId: "lin", destinationId: "port" }, preconditions: [], causalParents: [], confidence: 1,
  storyTime: { kind: "unknown" }, observedOutcome: { version: 1, operations: [] } });
const review = lifeReviewSchema.parse({ scopeId: "reading", sourceId: "book", sourceHash: "a".repeat(64), startByte: 0, endByte: bytes.length,
  review: "Travel", findings: [{ summary: "No journey", kind: "journey", aspect: "negated", basis: "stated", revisit: "Where is Lin?", evidence }] });
const canon = { events: [denial], eventParticipations: [
  { eventId: "denial", entityId: "lin", role: "agent" }, { eventId: "denial", entityId: "port", role: "destination" },
], goals: [], entities: [], actionSchemas: [], possibilities: [], processTemplates: [], normTemplates: [], eventRelations: [] } as unknown as PreparedNovelBundle["canonical"];

it("binds an explicit denied journey to the correct agent and place without requiring movement", () => {
  expect(reconcileLife([review], canon)[0]).toMatchObject({ status: "linked", matches: ["denial"] });
  const moved = canonicalEventSchema.parse({ ...denial, observedOutcome: { version: 1, operations: [
    { op: "set", entityId: "lin", field: "character.location", value: "port" },
  ] } });
  for (const event of [moved, { ...denial, negatedJourney: undefined },
    { ...denial, evidence: [{ ...evidence, span: { ...evidence.span, sourceId: "another" } }] },
    { ...denial, evidence: [{ ...evidence, strength: "strong-inference" as const }] },
    { ...denial, evidence: [text.evidence(text.span({ ...clause, text: "林未去" }))] }]) {
    expect(reconcileLife([review], { ...canon, events: [event] })[0]?.status).toBe("missing");
  }
  expect(reconcileLife([review], { ...canon, eventParticipations: [] })[0]?.status).toBe("missing");
  const reported = { ...review, findings: [{ ...review.findings[0]!, basis: "reported" as const }] };
  expect(reconcileLife([reported], canon)[0]?.status).toBe("unresolved");
});

it("creates a planning action only for the cited, offered option and keeps the journey unchanged", () => {
  const evidence = text.evidence(text.span({ unit: "u0001", text: "林提议先去港口再去城门" }));
  const offer = canonicalEventSchema.parse({ ...denial, id: "offer", title: "Choose between two stops",
    participants: ["lin", "gate", "port"], negatedJourney: undefined, evidence: [evidence],
    observedOutcome: { version: 1, operations: [{ op: "set", field: "character.proposedDestinations", entityId: "lin", value: ["gate", "port"] }] } });
  const goal = characterGoalSchema.parse({ id: "choose", actorId: "lin", targetIds: ["port"], description: "Prioritize the port",
    requiresKnowledge: [], priority: 1, evidence: [evidence], activation: { afterCanonicalEventIds: ["offer"], preconditions: [
      { op: "entity-in", entityId: "lin", field: "character.proposedDestinations", member: "port" },
    ] }, completion: [{ op: "fact-equals", entityId: "lin", field: "character.priorityDestination", value: "port" }] });
  const world = { ...canon, events: [offer], entities: [{ id: "port", kind: "location" as const, aliases: [], canonicalName: "Port", evidence: [evidence] }], goals: [goal] };
  const choices = destinationChoices(world, bytes);
  expect(choices[0]?.candidateAction?.proposedDelta.operations).toEqual([
    { op: "set", field: "character.priorityDestination", entityId: "lin", value: "port" },
  ]);
  expect(destinationChoices({ ...world, goals: choices }, bytes)).toEqual([]);
  expect(destinationChoices({ ...world, goals: [{ ...goal, completion: [] }] }, bytes)).toEqual([]);
  expect(destinationChoices({ ...world, events: [denial] }, bytes)).toEqual([]);
  expect(destinationChoices(world, Buffer.alloc(bytes.length))).toEqual([]);
});

it("keeps inference local to the exact path and anchor, rejecting conflicting strengths", () => {
  const payload = { dispositions: [{ evidence: { $evidence: [clause, second] } }, { evidence: { $evidence: [clause] } }] };
  const binding = { path: "/dispositions/0", citations: [clause], relation: "supports" as const, strength: "strong-inference" as const };
  expect(bindEvidence(payload, text, [clause], [binding])).toMatchObject({
    evidence: [{ strength: "explicit" }],
    dispositions: [{ evidence: [{ strength: "strong-inference" }, { strength: "explicit" }] }, { evidence: [{ strength: "explicit" }] }],
  });
  expect(() => bindEvidence(payload, text, [], [binding, { ...binding, strength: "explicit" }])).toThrow("Conflicting support");
});

it("separates named joint and distributed referents from an unenumerated collective", () => {
  const candidates = ["a", "b"].map(entityId => ({ entityId, confidence: 1, basisMentionIds: ["m"], evidenceAssertionIds: [], rationale: "Named here" }));
  const reading = { version: 1, sourceId: "book", id: "resolution", mentionId: "m", candidates, rationale: "Both people",
    derivation: { runId: "run", worker: "reader", ontologyVersion: "entity-resolution-v1" } };
  for (const status of ["joint", "distributive"]) {
    const group = { ...reading, status };
    expect(identityResolutionSchema.safeParse(group).success).toBe(true);
    for (const bad of [{ candidates: candidates.slice(0, 1) }, { candidates: [candidates[0], candidates[0]] }, { entityId: "a" }, { aliasType: "name" }]) {
      expect(identityResolutionSchema.safeParse({ ...group, ...bad }).success).toBe(false);
    }
  }
  expect(identityResolutionSchema.safeParse({ ...reading, status: "collective", candidates: [] }).success).toBe(true);
  expect(identityResolutionSchema.safeParse({ ...reading, status: "collective" }).success).toBe(false);
});
