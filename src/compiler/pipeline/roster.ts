import { contentHash } from "../../world/canonical.js";
import { roleDevelopmentExpectationSchema } from "../role-roster-entry.js";
import { windowUnits } from "./text.js";
import { Type } from "typebox";
import { z } from "zod";
import { idSchema } from "../../world/model.js";
import { DEFAULT_COMPLETENESS_POLICY, measureWorldCompleteness } from "../world-completeness.js";
import { gateOf, type StageDefinition } from "./runner.js";
import type { RosterDocument } from "./store.js";
import { pipelineTool, T } from "./tooling.js";
import { loadPipelineView, type PipelineView } from "./view.js";

/**
 * Light roster (design 5.7). Candidates come from source statistics:
 * speaking characters, the most frequent event agents and viewpoint
 * characters. One bounded independent review sees only those statistics and
 * sampled passages, never the compiled character models, and answers two
 * questions: who among them is a major role, and who major is missing. A
 * missing major stays in the denominator even without an entity.
 */
export const ROSTER_AGENT_CANDIDATES = 12;

export function rosterCandidates(view: PipelineView, limit: number): RosterDocument["candidates"] {
  // Raw attributed lines for every character; "speaking" basis only at the policy threshold.
  const report = measureWorldCompleteness(view.bundle, view.bytes, { ...view.options, scope: { startByte: 0, endByte: limit }, policy: { ...DEFAULT_COMPLETENESS_POLICY, speakingLineThreshold: 1 } });
  const names = new Map(view.bundle.canonical.entities.map((entity) => [entity.id, entity.canonicalName]));
  const characters = new Set(view.bundle.canonical.entities.filter((entity) => entity.kind === "character").map((entity) => entity.id));
  const candidates = new Map<string, RosterDocument["candidates"][number]>();
  const add = (actorId: string, basis: "speaking" | "agent" | "viewpoint", lines = 0, agentEvents = 0) => {
    if (!characters.has(actorId)) return;
    const entry = candidates.get(actorId) ?? { actorId, name: names.get(actorId) ?? actorId, lines: 0, agentEvents: 0, basis: [] };
    entry.lines = Math.max(entry.lines, lines); entry.agentEvents = Math.max(entry.agentEvents, agentEvents);
    if (!entry.basis.includes(basis)) entry.basis.push(basis);
    candidates.set(actorId, entry);
  };
  const lines = new Map(report.speakingCharacters.map((item) => [item.actorId, item.lines]));
  for (const item of report.speakingCharacters) if (item.lines >= DEFAULT_COMPLETENESS_POLICY.speakingLineThreshold) add(item.actorId, "speaking", item.lines);
  const agents = new Map<string, number>();
  for (const item of view.bundle.canonical.eventParticipations) if (item.role === "agent") agents.set(item.entityId, (agents.get(item.entityId) ?? 0) + 1);
  for (const [actorId, count] of [...agents.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, ROSTER_AGENT_CANDIDATES)) add(actorId, "agent", 0, count);
  for (const scene of view.bundle.canonical.sceneOccurrences) for (const actorId of scene.viewpointActorIds) add(actorId, "viewpoint");
  for (const [actorId, count] of agents) if (candidates.has(actorId)) candidates.get(actorId)!.agentEvents = count;
  for (const [actorId, count] of lines) if (candidates.has(actorId)) candidates.get(actorId)!.lines = count;
  return [...candidates.values()].sort((a, b) => b.lines - a.lines || b.agentEvents - a.agentEvents || a.actorId.localeCompare(b.actorId));
}

/** Keep early, middle and late evidence separate. A sample never claims a whole-source review. */
function rosterSamples(view: PipelineView, candidates: RosterDocument["candidates"], limit: number) {
  const units = windowUnits(view.structure, view.bytes, { startByte: 0, endByte: limit }).filter(unit => unit.narrative);
  return candidates.map(candidate => {
    const hits = units.filter(unit => unit.text.includes(candidate.name));
    const selected = new Set([hits[0], hits[Math.floor(hits.length / 2)], hits.at(-1)]);
    return { actorId: candidate.actorId, passages: [...selected].flatMap(unit => {
      if (!unit) return [];
      const offset = unit.text.indexOf(candidate.name);
      return [{ unitId: unit.unitId, label: unit.label, text: unit.text.slice(Math.max(0, offset - 48), offset + 80).replace(/\s+/gu, " ") }];
    }) };
  });
}

const reviewInput = z.object({
  majors: z.array(idSchema).max(64),
  expectations: z.array(z.object({ actorId: idSchema, expectation: roleDevelopmentExpectationSchema }).strict()).max(64).default([]),
  missing: z.array(z.object({ name: z.string().trim().min(1).max(80), rationale: z.string().trim().min(1).max(500), unit: z.string().optional() }).strict()).max(32).default([]),
  rationale: z.string().trim().min(1).max(2_000),
}).strict();

export const rosterStage: StageDefinition = {
  stage: "roster",
  plan(ctx) {
    return [{ id: `roster-${ctx.sourceId}-review`, range: { startByte: 0, endByte: ctx.limit }, items: [], title: "independent roster review" }];
  },
  async prepare(ctx) {
    const view = await loadPipelineView(ctx.root, ctx.sourceId);
    const candidates = rosterCandidates(view, ctx.limit);
    const current = await ctx.store.roster();
    // New candidates invalidate an old review: the reviewer must see the denominator as it now stands.
    const sampleHash = contentHash([view.source.contentSha256, ctx.limit, rosterSamples(view, candidates, ctx.limit)]);
    const same = current?.sampleHash === sampleHash && JSON.stringify(current.candidates) === JSON.stringify(candidates);
    await ctx.store.writeRoster({ version: 1, candidates, sampleHash, ...(same && current?.review ? { review: current.review } : {}) });
  },
  prompt(ctx, view) {
    const candidates = view.roster?.candidates ?? [];
    const samples = new Map(rosterSamples(view, candidates, ctx.limit).map(item =>
      [item.actorId, item.passages.map(p => "[" + p.label + "] " + p.text).join(" / ")]));
    return [
      "Independent roster review. You see only source statistics and sampled passages, not any compiled character model. Answer two questions with review_roster:",
      "1. Which candidates are major roles of this text (drive events, recur, have their own goals)? 2. Is any major character missing from the candidates (name them, with a unit if you can)?",
      "For each major state a development expectation independent of the compiled model. Use {actorId, expectation:{kind:stable|unknown, rationale, basisUnitIds:[unit labels]}} or kind changes with changes:[{dimensionId,direction:increase|decrease,rationale,beforeUnitIds,afterUnitIds}]. Judge costs, exceptions and who benefits. Do not infer stability from a single scene. Copy only the displayed labels for this person.",
      "Then call finish_scope.",
      "Candidates (id | name | attributed lines | events as agent | basis | samples):",
      ...candidates.map((item) => `${item.actorId} | ${item.name} | ${item.lines} | ${item.agentEvents} | ${item.basis.join("+")} | ${samples.get(item.actorId)}`),
    ].join("\n");
  },
  tools(ctx, scope) {
    return [pipelineTool({
      name: "review_roster", label: "Review roster", description: "Record the independent roster review: major candidate ids, missing majors by name, and the rationale.",
      parameters: Type.Object({ majors: Type.Array(Type.String()), expectations: Type.Optional(Type.Array(Type.Object({ actorId: Type.String(), expectation: Type.Unknown() }))), missing: Type.Optional(Type.Array(Type.Object({ name: Type.String(), rationale: T.rationale(), unit: Type.Optional(Type.String()) }, { additionalProperties: false }))), rationale: T.rationale() }, { additionalProperties: false }),
      input: reviewInput,
      async execute(input) {
        const roster = await ctx.store.roster();
        if (!roster) throw new Error("No roster candidates; the host prepares them first.");
        const known = new Set(roster.candidates.map((item) => item.actorId));
        const unknown = input.majors.filter((id) => !known.has(id));
        if (unknown.length) throw new Error(`Not candidates: ${unknown.join(", ")}; name a missing major under missing instead.`);
        const view = await loadPipelineView(ctx.root, ctx.sourceId);
        const samples = rosterSamples(view, roster.candidates, ctx.limit);
        const shown = new Map(samples.flatMap(sample => sample.passages.map(p => [p.label, p.unitId] as const)));
        const reviewed = samples.map(({ actorId, passages }) => {
          const unitIds = passages.map(p => p.unitId);
          const mapUnits = (labels: string[]) => labels.map(label => {
            const id = shown.get(label);
            if (!id || !unitIds.includes(id)) throw new Error("Unknown sample for " + actorId + ": " + label);
            return id;
          });
          const expectation = input.expectations.find(item => item.actorId === actorId)?.expectation;
          if (!expectation) return { actorId, unitIds };
          if (expectation.kind === "changes") for (const change of expectation.changes) {
            change.beforeUnitIds = mapUnits(change.beforeUnitIds);
            change.afterUnitIds = mapUnits(change.afterUnitIds);
            if (Math.max(...change.beforeUnitIds.map(id => unitIds.indexOf(id))) >= Math.min(...change.afterUnitIds.map(id => unitIds.indexOf(id)))) {
              throw new Error("A character change needs distinct, ordered observations.");
            }
          } else expectation.basisUnitIds = mapUnits(expectation.basisUnitIds);
          return { actorId, unitIds, expectation };
        });
        if (new Set(input.expectations.map(item => item.actorId)).size !== input.expectations.length
          || input.expectations.some(item => !known.has(item.actorId))) throw new Error("Each expectation must identify one known candidate once.");
        await ctx.store.writeRoster({ ...roster, review: { samples: reviewed, scopeId: scope.id, reviewedAt: new Date().toISOString(), majors: input.majors,
          missing: input.missing.map((item) => ({ name: item.name, rationale: item.rationale, ...(item.unit && shown.has(item.unit) ? { unitId: shown.get(item.unit) } : {}) })), rationale: input.rationale } });
        return { majors: input.majors.length, missing: input.missing.length };
      },
    })];
  },
  gate(_ctx, view) {
    return gateOf([{ id: "characters.roster-reviewed", passed: Boolean(view.roster?.review), detail: view.roster?.review ? `${view.roster.review.majors.length} majors, ${view.roster.review.missing.length} missing` : "not reviewed" }]);
  },
};

export { DEFAULT_COMPLETENESS_POLICY };
