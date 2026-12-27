import { historyPremiseSchema } from "../../world/initial.js";
import { Type } from "typebox";
import { z } from "zod";
import { idSchema, participantPresenceModeSchema, stateOperationSchema } from "../../world/model.js";
import { buildAssertions } from "./artifacts.js";
import { convergeCanonical } from "./canon.js";
import { scopeSubmitter } from "./repair-guard.js";
import { gateOf, type ScopePlan, type StageContext, type StageDefinition } from "./runner.js";
import { extentSelectorSchema, spanSelectorSchema, ScopeText, windowUnits } from "./text.js";
import { pipelineTool, T } from "./tooling.js";
import { loadPipelineView, measureView } from "./view.js";

/**
 * Opening (kept from the old chain, design 5.1): the evidence-backed initial
 * world at the first scene — who is there, where everyone stands, and the
 * reader setup. Built through the same proposal path as every artifact.
 */
const citation = z.union([spanSelectorSchema, extentSelectorSchema]);

/** The initial-world tool; the gap loop reuses it for opening positions (design D3). */
export function openingTools(ctx: StageContext, scope: ScopePlan) {
  return [pipelineTool({
    name: "propose_initial_world", label: "Propose initial world",
    description: "The initial world at the opening checkpoint: presence of characters, starting locations (positions), other state operations, reader setup, and citations.",
    parameters: Type.Object({ sharedPast: Type.Optional(Type.Array(Type.Unknown())), readerSetup: Type.Optional(Type.String()), presence: Type.Array(Type.Object({ entity: Type.String(), mode: Type.String() }, { additionalProperties: false })),
      positions: Type.Optional(Type.Array(Type.Object({ entity: Type.String(), location: Type.String() }, { additionalProperties: false }))), operations: Type.Optional(Type.Array(Type.Unknown())),
      evidence: Type.Array(Type.Union([T.span(), T.extent()])), readerContext: Type.Optional(Type.Unknown()) }, { additionalProperties: false }),
    input: openingInput,
    async execute(input) {
      const view = await loadPipelineView(ctx.root, ctx.sourceId);
      const entities = new Set(view.bundle.canonical.entities.map((entity) => entity.id));
      for (const id of [...input.presence.map((item) => item.entity), ...input.positions.flatMap((item) => [item.entity, item.location])]) if (!entities.has(id)) throw new Error(`Unknown entity ${id}.`);
      const text = new ScopeText(ctx.sourceId, view.bytes, windowUnits(view.structure, view.bytes, { startByte: 0, endByte: ctx.limit }));
      const evidence = input.evidence.map((item) => text.evidence("unit" in item ? text.span(item) : text.extent(item)));
      const payload = {
        version: 1, ...(input.sharedPast ? { sharedPast: input.sharedPast } : {}), ...(input.readerSetup ? { readerSetup: input.readerSetup } : {}), ...(input.readerContext ? { readerContext: input.readerContext } : {}),
        participantPresence: input.presence.map((item) => ({ entityId: item.entity, mode: item.mode })),
        delta: { version: 1, operations: [...input.positions.map((item) => ({ op: "set" as const, entityId: item.entity, field: "character.location", value: item.location })), ...input.operations] },
        evidence,
      };
      const support = input.sharedPast?.map((premise, i) => {
        const citation = input.evidence[premise.evidenceIndex];
        if (!citation) throw new Error("Historical premise points outside opening evidence.");
        const settled = premise.resolution.basis === "text";
        return { path: "/sharedPast/" + i + "/resolution", citations: [citation],
          relation: settled ? "supports" as const : "contextualizes" as const,
          strength: settled ? "explicit" as const : "weak-inference" as const, interpretation: premise.reviewWhen };
      }) ?? [];
      const assertions = buildAssertions(ctx, scope.id, text, "initial-world", payload, input.evidence, []);
      if (support.length) assertions.push(...buildAssertions(ctx, scope.id, text, "initial-world", payload, [], support));
      await scopeSubmitter(ctx, scope.id, view.bundle)("initial-world", payload, "pipeline-opening", assertions);
      return { convergenceIssues: await convergeCanonical(ctx) };
    },
  })];
}

const openingInput = z.object({
  sharedPast: z.array(historyPremiseSchema).optional(),
  readerSetup: z.string().trim().min(1).max(2_000).optional(),
  presence: z.array(z.object({ entity: idSchema, mode: participantPresenceModeSchema }).strict()).min(1).max(64),
  positions: z.array(z.object({ entity: idSchema, location: idSchema }).strict()).max(64).default([]),
  operations: z.array(stateOperationSchema).max(64).default([]),
  evidence: z.array(citation).min(1).max(16),
  readerContext: z.unknown().optional(),
}).strict();

export const openingStage: StageDefinition = {
  stage: "opening",
  plan(ctx, view) {
    const first = view.bundle.canonical.sceneOccurrences.flatMap((scene) => scene.evidence.map((item) => item.span.endByte ?? 0)).sort((a, b) => a - b)[0];
    return [{ id: `opening-${ctx.sourceId}`, range: { startByte: 0, endByte: Math.min(ctx.limit, first ?? ctx.limit) }, items: [], title: "opening checkpoint" }];
  },
  prompt(ctx, view, scope, previous) {
    const text = new ScopeText(ctx.sourceId, view.bytes, windowUnits(view.structure, view.bytes, scope.range));
    return [
      "Preserve facts formed before entry as sharedPast:[{id,evidenceIndex,reviewWhen,resolution:{basis:unresolved|text|assumption,alternativeId?}}]. Use zero-based opening evidence. Use unresolved without an alternative when a record is missing. Use text only for explicit evidence. An assumption is a separate interpretation, never proof. Keep secrets out of reader setup and actor observations. Use the same origin ids for every later activity that relies on them.",
      "Record character.alive explicitly via operations for each actor whose life status the opening establishes. Cite what supports active life or death. A position, a mention or an absent death notice cannot settle it. Leave genuinely unresolved actors unplayable.",
      'Example operation for a character acting at the cut: {"op":"set","entityId":"<id>","field":"character.alive","value":true}.',
      "Opening checkpoint: compile the initial world as it stands when the first scene begins. Who is present and how (physical, remote, mentioned…), where each present character is, any state the text establishes, and a short reader setup that withholds later outcomes. Cite the text. Use propose_initial_world, then finish_scope.",
      previous ? `Previous attempt failed: ${previous.checks.filter((check) => !check.passed).map((check) => `${check.id}: ${check.detail}`).join("; ")}` : "",
      "Entities:", ...view.bundle.canonical.entities.map((entity) => `${entity.id} (${entity.kind}) ${entity.canonicalName}`),
      "Historical dependencies to review (group alternatives under one origin, leave unsupported choices unresolved):",
      ...view.bundle.canonical.possibilities.flatMap(item => (item.activity?.requiresPast ?? [])
        .map(origin => `${item.id} requires ${origin.originId} = ${origin.alternativeId}`)),
      "--- opening text ---", text.render(),
    ].filter(Boolean).join("\n");
  },
  tools: (ctx, scope) => openingTools(ctx, scope),
  async commit(ctx) { return convergeCanonical(ctx); },
  gate(ctx, view) {
    const initial = view.bundle.canonical.initialWorld;
    const report = measureView(view, { startByte: 0, endByte: ctx.limit });
    const positions = report.measures.find((item) => item.id === "space.opening-positions")!;
    return gateOf([
      { id: "opening.initial-world", passed: initial.evidence.length > 0, detail: initial.evidence.length ? `${initial.delta.operations.length} operations` : "no evidence-backed initial world" },
      { id: "space.opening-positions", passed: positions.status === "satisfied", detail: `${positions.numerator}/${positions.total} (${positions.status})` },
    ]);
  },
};
