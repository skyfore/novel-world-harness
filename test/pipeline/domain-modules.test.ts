import { describe, expect, it } from "vitest";
import { BASE_ACTION_SCHEMAS, REQUEST_RESOURCE } from "../../src/compiler/pipeline/domain-modules.js";
import { resolveActionInvocation } from "../../src/world/action-ontology.js";
import { DEFAULT_STATE_FIELDS, StateSchemaRegistry, applyStateDelta, emptyWorldState } from "../../src/world/state.js";
import type { Entity, StateOperation } from "../../src/world/model.js";

const schemas = new Map(BASE_ACTION_SCHEMAS.map((schema) => [schema.id, schema]));
const entity = (id: string, kind: Entity["kind"]): Entity => ({ id, kind, canonicalName: id, aliases: [], evidence: [] });
const entities = new Map([entity("lin", "character"), entity("mo", "character"), entity("gate", "location"), entity("key", "artifact")].map((item) => [item.id, item]));
const none = { hasKnowledge: false, hasTimeAdvance: false, hasSceneTransition: false };
const move = (actorId: string, operations: Array<Record<string, unknown>>, extra: Partial<typeof none> = {}) => resolveActionInvocation(
  { lane: "schema-bound", schemaId: "base-action-move", roleBindings: [{ roleId: "mover", entityIds: ["lin"] }, { roleId: "destination", entityIds: ["gate"] }], parameters: {} },
  schemas, entities, { participants: ["lin", "gate"], actorId, proposedDelta: { version: 1, operations: operations as never }, ...none, ...extra });

describe("base action domain module", () => {
  it("instantiates move within its envelope: only the mover's location changes, with no precondition on an unstated life status", () => {
    const resolved = move("lin", [{ op: "set", entityId: "lin", field: "character.location", value: "gate" }], { hasSceneTransition: true });
    expect(resolved.issues).toEqual([]);
    // A dead initiator is refused by the engine (ACTOR_DEAD); an unknown life status must not block the move.
    expect(resolved.preconditions).toEqual([]);
    expect(resolved.stateEffects.map((effect) => effect.operation)).toEqual([{ op: "set", entityId: "lin", field: "character.location", value: "gate" }]);
  });

  it("cannot be used to do anything else: another initiator, another field, knowledge, or an effect it does not declare", () => {
    expect(move("mo", [{ op: "set", entityId: "lin", field: "character.location", value: "gate" }]).issues.map((item) => item.code)).toContain("ACTION_INITIATOR_MISMATCH");
    expect(move("lin", [{ op: "set", entityId: "lin", field: "character.alive", value: false }]).issues.map((item) => item.code)).toContain("ACTION_EFFECT_FIELD_FORBIDDEN");
    expect(move("lin", [{ op: "set", entityId: "lin", field: "character.location", value: "gate" }], { hasKnowledge: true }).issues.map((item) => item.code)).toContain("ACTION_KNOWLEDGE_EFFECT_FORBIDDEN");
    expect(move("lin", [{ op: "set", entityId: "mo", field: "character.location", value: "gate" }]).issues.length).toBeGreaterThan(0);
  });

  it("requires a personal need and only registers the request on the requester", () => {
    const request = (actorId: string, operation: StateOperation) => resolveActionInvocation({
      lane: "schema-bound", schemaId: REQUEST_RESOURCE, parameters: {},
      roleBindings: [{ roleId: "requester", entityIds: ["lin"] }, { roleId: "item", entityIds: ["key"] }],
    }, schemas, entities, { participants: ["lin", "key"], actorId, proposedDelta: { version: 1, operations: [operation] }, ...none });
    const change = { op: "add-member" as const, entityId: "lin", field: "character.resourceRequests", member: "key" };
    expect(request("lin", change)).toMatchObject({ issues: [],
      preconditions: [{ op: "entity-in", entityId: "lin", field: "character.resourceNeeds", member: "key" }] });
    for (const invalid of [request("mo", change), request("lin", { ...change, entityId: "mo" }),
      request("lin", { ...change, field: "character.inventory" }),
      request("lin", { op: "set", entityId: "key", field: "artifact.custodian", value: "lin" })]) {
      expect(invalid.issues.length).toBeGreaterThan(0);
    }
  });

  it("enforces a stated concurrent use limit on actual devices, allowing an atomic switchover", () => {
    const devices = new Map(entities).set("a", entity("a", "artifact")).set("b", entity("b", "artifact"));
    const fields = new StateSchemaRegistry(DEFAULT_STATE_FIELDS);
    const power = { op: "add-member" as const, entityId: "key", field: "artifact.poweredDevices", member: "a" };
    const state = applyStateDelta(emptyWorldState("root"), { version: 1, operations: [
      { op: "set", entityId: "key", field: "artifact.deviceLimit", value: 1 }, power,
    ] }, fields, devices, new Map());
    const apply = (...operations: StateOperation[]) => applyStateDelta(state, { version: 1, operations }, fields, devices, new Map());
    const other = { ...power, member: "b" };
    expect(() => apply(other)).toThrow("Concurrent device limit");
    expect(() => apply({ ...power, member: "lin" })).toThrow("Invalid powered device");
    expect(apply(other, { ...power, op: "remove-member" }).values.key?.["artifact.poweredDevices"]).toEqual(["b"]);
    expect(state.values.key?.["artifact.poweredDevices"]).toEqual(["a"]);
  });

  it("rejects custody-only handoffs", () => {
    const result = resolveActionInvocation({ lane: "schema-bound", schemaId: "base-action-give", parameters: {},
      roleBindings: [{ roleId: "giver", entityIds: ["lin"] }, { roleId: "item", entityIds: ["key"] }, { roleId: "recipient", entityIds: ["mo"] }] },
    schemas, entities, { participants: ["lin", "mo", "key"], actorId: "lin", proposedDelta: { version: 1,
      operations: [{ op: "set", entityId: "key", field: "artifact.custodian", value: "mo" }] }, ...none });
    expect(result.issues.map(item => item.code)).toContain("ACTION_REQUIRED_EFFECT_MISSING");
  });

  it("give requires the giver to hold the item and moves custody only to the recipient; take requires an unheld item", () => {
    const give = resolveActionInvocation({ lane: "schema-bound", schemaId: "base-action-give", parameters: {},
      roleBindings: [{ roleId: "giver", entityIds: ["lin"] }, { roleId: "item", entityIds: ["key"] }, { roleId: "recipient", entityIds: ["mo"] }] },
    schemas, entities, { participants: ["lin", "mo", "key"], actorId: "lin", proposedDelta: { version: 1, operations: [
      { op: "set", entityId: "key", field: "artifact.custodian", value: "mo" },
      { op: "remove-member", entityId: "lin", field: "character.inventory", member: "key" },
      { op: "add-member", entityId: "mo", field: "character.inventory", member: "key" },
    ] }, ...none });
    expect(give.issues).toEqual([]);
    expect(give.preconditions).toEqual([{ op: "fact-equals", entityId: "key", field: "artifact.custodian", value: "lin" }]);
    const take = resolveActionInvocation({ lane: "schema-bound", schemaId: "base-action-take", parameters: {},
      roleBindings: [{ roleId: "taker", entityIds: ["mo"] }, { roleId: "item", entityIds: ["key"] }] },
    schemas, entities, { participants: ["mo", "key"], actorId: "mo", proposedDelta: { version: 1, operations: [
      { op: "set", entityId: "key", field: "artifact.custodian", value: "mo" },
      { op: "add-member", entityId: "mo", field: "character.inventory", member: "key" },
    ] }, ...none });
    expect(take.issues).toEqual([]);
    expect(take.preconditions).toEqual([{ op: "not", item: { op: "fact-exists", entityId: "key", field: "artifact.custodian" } }]);
  });

  it("cannot bypass presence: every bound role must be a participant of the event", () => {
    const give = resolveActionInvocation({ lane: "schema-bound", schemaId: "base-action-give", parameters: {},
      roleBindings: [{ roleId: "giver", entityIds: ["lin"] }, { roleId: "item", entityIds: ["key"] }, { roleId: "recipient", entityIds: ["mo"] }] },
    schemas, entities, { participants: ["lin", "key"], actorId: "lin", proposedDelta: { version: 1, operations: [{ op: "set", entityId: "key", field: "artifact.custodian", value: "mo" }] }, ...none });
    expect(give.issues.map((item) => item.code)).toContain("ACTION_ROLE_NOT_PARTICIPANT");
    expect(move("lin", [{ op: "set", entityId: "lin", field: "character.location", value: "gate" }], { hasSceneTransition: true }).issues).toEqual([]);
    const away = resolveActionInvocation({ lane: "schema-bound", schemaId: "base-action-move", roleBindings: [{ roleId: "mover", entityIds: ["lin"] }, { roleId: "destination", entityIds: ["gate"] }], parameters: {} },
      schemas, entities, { participants: ["gate"], actorId: "lin", proposedDelta: { version: 1, operations: [{ op: "set", entityId: "lin", field: "character.location", value: "gate" }] as never }, ...none, hasSceneTransition: true });
    expect(away.issues.map((item) => item.code)).toContain("ACTION_ROLE_NOT_PARTICIPANT");
  });
});
