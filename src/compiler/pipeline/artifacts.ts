import { semanticSupportPaths } from "../../world/semantic-effect.js";
import { Type } from "typebox";
import { z } from "zod";
import crypto from "node:crypto";
import { compilerProposalSchemas, compilerProposalArtifactId, type CompilerProposalKind } from "../proposals.js";
import { entitySchema, evidenceRefSchema, evidenceAssertionSchema, type EvidenceAssertion } from "../../world/model.js";
import { convergeCanonical } from "./canon.js";
import { scopeSubmitter } from "./repair-guard.js";
import { checkCharacterNames } from "./identity.js";
import type { ScopePlan, StageContext } from "./runner.js";
import { DISPOSITION_VERDICTS, type PipelineDisposition } from "./store.js";
import { extentSelectorSchema, spanSelectorSchema, ScopeText, windowUnits } from "./text.js";
import { applyEach, pipelineTool, T } from "./tooling.js";
import { loadPipelineView } from "./view.js";

/** Canonical kinds a pipeline scope may propose directly; the service and convergence validate each payload. */
export const PIPELINE_ARTIFACT_KINDS = [
  "entity", "proposition", "attribution", "claim", "event-relation", "spatial-relation", "semantic-effect", "perception-observation", "acquisition", "utterance-expression",
  "action-schema", "event-execution", "action-constraint", "norm-template", "process-template", "world-rule", "character-goal", "character-model", "possibility", "event-frame",
] as const satisfies readonly CompilerProposalKind[];

const citation = z.union([spanSelectorSchema, extentSelectorSchema]);
type Citation = z.infer<typeof citation>;

/**
 * Replace every `{ "$evidence": [citation…] }` placeholder in a payload with
 * host-built EvidenceRefs, and fill a missing top-level `evidence` from the
 * item's citations. The model never writes offsets or hashes.
 */
export function bindEvidence(payload: unknown, text: ScopeText, citations: readonly Citation[],
  support: readonly z.infer<typeof supportSchema>[] = []): unknown {
  const resolve = (items: readonly Citation[]) => items.map((item) => text.evidence("unit" in item ? text.span(item) : text.extent(item)));
  // Only the matching path and exact anchor can change the default strength.
  // Siblings can cite the same words with different interpretations.
  const visit = (value: unknown, path = ""): unknown => {
    if (Array.isArray(value)) return value.map((item, i) => visit(item, path + "/" + i));
    if (!value || typeof value !== "object") return value;
    const record = value as Record<string, unknown>;
    if ("$evidence" in record && Object.keys(record).length === 1) {
      const refs = resolve(z.array(citation).min(1).parse(record.$evidence));
      const parent = path.replace(/\/evidence$/u, "");
      const bindings = support.filter(s => s.path === parent && s.relation === "supports")
        .flatMap(s => resolve(s.citations).map(ref => ({ span: ref.span, strength: s.strength })));
      for (const ref of refs) {
        const strengths = new Set(bindings.filter(({ span }) => span.sourceId === ref.span.sourceId && span.startByte === ref.span.startByte
          && span.endByte === ref.span.endByte && span.quoteHash === ref.span.quoteHash).map(b => b.strength));
        if (strengths.size > 1) throw new Error("Conflicting support strengths at " + parent);
        ref.strength = [...strengths][0] ?? ref.strength;
      }
      return refs;
    }
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, visit(item, path + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1"))]));
  };
  const bound = visit(payload) as Record<string, unknown>;
  if (bound && typeof bound === "object" && !Array.isArray(bound) && !("evidence" in bound) && citations.length) bound.evidence = resolve(citations);
  return bound;
}

const supportSchema = z.object({
  path: z.string().refine((value) => /^(?:\/(?:[^~/]|~[01])*)*$/u.test(value), "path must be a JSON Pointer into the payload ('' for the whole artifact)"),
  citations: z.array(citation).min(1).max(8),
  relation: z.enum(["supports", "contradicts", "contextualizes"]).default("supports"),
  strength: z.enum(["explicit", "strong-inference", "weak-inference"]).default("explicit"),
  interpretation: z.string().trim().min(1).max(1_000).optional(),
}).strict();
const artifactInput = z.object({
  items: z.array(z.object({ kind: z.enum(PIPELINE_ARTIFACT_KINDS), payload: z.record(z.string(), z.unknown()), evidence: z.array(citation).max(16).default([]), support: z.array(supportSchema).max(32).default([]) }).strict()).min(1).max(60),
}).strict();

/**
 * Exact evidence assertions for one proposal: each support entry binds cited
 * anchors to a payload path. With citations but no support, the whole
 * artifact is supported explicitly by them.
 */
export function buildAssertions(ctx: StageContext, scopeId: string, text: ScopeText, kind: string, payload: unknown, citations: readonly Citation[], support: readonly z.infer<typeof supportSchema>[]): EvidenceAssertion[] {
  const artifactId = compilerProposalArtifactId(kind as CompilerProposalKind, payload, "pending");
  const entries = support.length ? support : citations.length ? [{ path: "", citations: [...citations], relation: "supports" as const, strength: "explicit" as const }] : [];
  return entries.map((entry) => {
    const anchors = entry.citations.map((item) => text.anchor("unit" in item ? text.span(item) : text.extent(item)));
    return evidenceAssertionSchema.parse({
      version: 1, id: `ea-${crypto.createHash("sha256").update(`${kind}\u0000${artifactId}\u0000${entry.path}\u0000${JSON.stringify(anchors.map((anchor) => [anchor.startByte, anchor.endByte]))}`).digest("hex").slice(0, 20)}`,
      target: { artifactKind: kind, artifactId, jsonPointer: entry.path }, anchors, relation: entry.relation, strength: entry.strength,
      ...(entry.interpretation ? { interpretation: entry.interpretation } : entry.strength !== "explicit" ? { interpretation: "Inferred from the cited text." } : {}),
      derivation: { runId: ctx.runId, worker: `pipeline-${kind}`, compilerBatchId: scopeId, ...(ctx.generatedBy.provider ? { provider: ctx.generatedBy.provider } : {}), ...(ctx.generatedBy.model ? { model: ctx.generatedBy.model } : {}), ontologyVersion: "evidence-v1" },
    });
  });
}
const dispositionInput = z.object({
  items: z.array(z.object({ measure: z.string().min(1), subject: z.string().min(1).max(300), verdict: z.enum(DISPOSITION_VERDICTS), rationale: z.string().trim().min(1).max(1_000) }).strict()).min(1).max(200),
}).strict();

/** Measures a scope may close by a reviewed conclusion, with the verdicts each accepts. */
export const DISPOSABLE: Record<string, readonly PipelineDisposition["verdict"][]> = {
  "events.effectful": ["no-change"],
  "relations.roster-pairs": ["not-stated"],
  "causality.conditioned-key-events": ["unconditioned"],
  "lore.terms-grounded": ["narration-only"],
  "space.locations-on-graph": ["unknown", "not-stated"],
  "characters.speaking-modelled": ["not-stated"],
  "characters.speaking-with-disposition": ["not-stated"],
  "characters.speaking-with-goal": ["not-stated"],
  "agency.effectful-goals": ["not-stated"],
  "entry.opening": ["not-stated"],
  "characters.roster-modelled": ["not-stated"],
  // Reviewed exceptions close individual queue items. Agentless events also leave the applicable denominator.
  "observation.speech-attributed": ["unknown"],
  "events.typed-agent": ["not-stated"],
  "events.speech-in-beats": ["narration-only"],
  "time.anchored-events": ["not-stated"],
  "scenes.narrative-covered": ["narration-only"],
};

/** The subject kinds each disposable measure speaks about. */
const SUBJECT_KINDS: Record<string, readonly string[]> = {
  "entry.opening": ["actor"],
  "events.effectful": ["event"], "relations.roster-pairs": ["pair"], "causality.conditioned-key-events": ["event"], "lore.terms-grounded": ["term"],
  "space.locations-on-graph": ["location"], "characters.speaking-modelled": ["actor"], "characters.speaking-with-disposition": ["actor"], "characters.speaking-with-goal": ["actor"],
  "agency.effectful-goals": ["actor"], "characters.roster-modelled": ["actor", "missing"], "observation.speech-attributed": ["speech"], "events.typed-agent": ["event"],
  "events.speech-in-beats": ["speech"], "time.anchored-events": ["event"], "scenes.narrative-covered": ["segment"],
};

/** A disposition must name a subject that exists: an unknown subject would silently close nothing. */
function checkSubject(view: Awaited<ReturnType<typeof loadPipelineView>>, measure: string, subject: string): void {
  const kind = subject.slice(0, subject.indexOf(":"));
  const value = subject.slice(subject.indexOf(":") + 1);
  if (!SUBJECT_KINDS[measure]?.includes(kind) || !value) throw new Error(`${measure} takes subjects ${SUBJECT_KINDS[measure]?.map((item) => `${item}:<…>`).join(" or ") ?? "(none)"}, not "${subject}".`);
  const entities = new Set(view.bundle.canonical.entities.map((entity) => entity.id));
  if (kind === "event" && !view.bundle.canonical.events.some((event) => event.id === value)) throw new Error(`Unknown event ${value}.`);
  if (kind === "actor" && !entities.has(value)) throw new Error(`Unknown actor ${value}.`);
  if (kind === "location" && !entities.has(value)) throw new Error(`Unknown location ${value}.`);
  if (kind === "pair" && value.split("|").some((id) => !entities.has(id))) throw new Error(`Unknown actor in pair ${value}.`);
  if (kind === "segment" && !view.bundle.compilerSnapshot.annotations.some((item) => item.id === value && item.annotationType === "discourse-segment")) throw new Error(`Unknown discourse segment ${value}.`);
  if (kind === "speech" && !view.inventory.speech.some((span) => span.kind === "speech" && String(span.startByte) === value)) throw new Error(`No direct-speech span starts at byte ${value}; use the number from the speech:<start> or s<start> id.`);
  if (kind === "missing" && !view.roster?.review?.missing.some((item) => item.name === value)) throw new Error(`The roster review names no missing major "${value}".`);
}

export function artifactTools(ctx: StageContext, scope: ScopePlan, range = scope.range) {
  const text = async () => {
    const view = await loadPipelineView(ctx.root, ctx.sourceId);
    return { view, scopeText: new ScopeText(ctx.sourceId, view.bytes, windowUnits(view.structure, view.bytes, range.endByte > range.startByte ? range : { startByte: 0, endByte: ctx.limit })) };
  };
  return [
    pipelineTool({
      name: "describe_artifact", label: "Inspect artifact schema",
      description: "Read the exact payload schema for one propose_artifacts kind before writing. Put top-level citations in items[].evidence and use $evidence for nested evidence arrays.",
      parameters: Type.Object({ kind: Type.Union(PIPELINE_ARTIFACT_KINDS.map(kind => Type.Literal(kind))) }, { additionalProperties: false }),
      input: z.object({ kind: z.enum(PIPELINE_ARTIFACT_KINDS) }).strict(),
      async execute({ kind }) {
        const schema = z.toJSONSchema(compilerProposalSchemas[kind], {
          io: "input", reused: "ref", unrepresentable: "any",
          override({ zodSchema, jsonSchema }) {
            if (zodSchema !== evidenceRefSchema) return;
            for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
            jsonSchema.description = "Host-supplied evidence reference. Cite the source in items[].evidence or replace the nested array with {$evidence: [citation]}.";
          },
        });
        if (kind === "semantic-effect") return { kind, schema,
          requiredSupport: { "state-change": semanticSupportPaths("state-change"), "temporary-incapacity": semanticSupportPaths("temporary-incapacity") },
          instructions: "Cite each listed JSON pointer in support with its own explicit or strongly inferred evidence. Whole-record evidence alone does not establish these fields." };
        return { kind, schema };
      },
    }),
    pipelineTool({
      name: "propose_artifacts", label: "Propose canonical artifacts",
      description: `Propose canonical artifacts of kinds ${PIPELINE_ARTIFACT_KINDS.join(", ")}. Check describe_artifact for the full payload, without evidence spans: put {"$evidence":[{unit,text}|{from,to}]} wherever the payload needs EvidenceRefs, or list citations in evidence for the top-level field. Exact support: citations also become evidence assertions on the whole artifact; give support [{path:"/clauses/0", citations, strength, interpretation}] to bind specific fields. The host validates and commits; failures come back per item.`,
      parameters: Type.Object({ items: Type.Array(Type.Object({ kind: Type.String(), payload: Type.Record(Type.String(), Type.Unknown()), evidence: Type.Optional(Type.Array(Type.Union([T.span(), T.extent()]))),
        support: Type.Optional(Type.Array(Type.Object({ path: Type.String(), citations: Type.Array(Type.Union([T.span(), T.extent()])), relation: Type.Optional(Type.String()), strength: Type.Optional(Type.String()), interpretation: Type.Optional(Type.String()) }, { additionalProperties: false }))) }, { additionalProperties: false })) }, { additionalProperties: false }),
      input: artifactInput,
      async execute(input) {
        const { view, scopeText } = await text();
        const submit = scopeSubmitter(ctx, scope.id, view.bundle);
        const result = await applyEach(input.items, async (item) => {
          const payload = bindEvidence(item.payload, scopeText, item.evidence, item.support);
          if (item.kind === "entity") checkCharacterNames(view, entitySchema.parse(payload));
          return submit(item.kind, payload, `pipeline-${item.kind}`, buildAssertions(ctx, scope.id, scopeText, item.kind, payload, item.evidence, item.support));
        });
        const issues = result.applied.length ? await convergeCanonical(ctx) : [];
        return { proposed: result.applied.length, failed: result.failed, convergenceIssues: issues };
      },
    }),
    pipelineTool({
      name: "record_dispositions", label: "Record reviewed dispositions",
      description: `Record an explicit reviewed conclusion instead of an artifact, with its reason: ${Object.entries(DISPOSABLE).map(([measure, verdicts]) => `${measure} → ${verdicts.join("/")}`).join("; ")}. Subjects: event:<id>, pair:<a>|<b> (sorted ids), term:<surface>, location:<id>, actor:<id>, missing:<name>, speech:<start byte>, segment:<id>. Never use one to hide something the text states.`,
      parameters: Type.Object({ items: Type.Array(Type.Object({ measure: Type.String(), subject: Type.String(), verdict: Type.String(), rationale: T.rationale() }, { additionalProperties: false })) }, { additionalProperties: false }),
      input: dispositionInput,
      async execute(input) {
        const records: PipelineDisposition[] = [];
        const view = await loadPipelineView(ctx.root, ctx.sourceId);
        const result = await applyEach(input.items, async (item) => {
          if (item.measure === "entry.opening" && !scope.items.includes("entry@" + item.subject.slice("actor:".length))) {
            throw new Error("Opening review must refer to the specific player whose entry probe failed.");
          }
          const allowed = DISPOSABLE[item.measure];
          if (!allowed?.includes(item.verdict)) throw new Error(`${item.measure} does not accept "${item.verdict}"; allowed: ${allowed?.join(", ") ?? "none"}.`);
          checkSubject(view, item.measure, item.subject);
          const subject = item.subject.startsWith("pair:") ? `pair:${item.subject.slice(5).split("|").sort().join("|")}` : item.subject;
          records.push({ measureId: item.measure, subject, verdict: item.verdict, rationale: item.rationale, scopeId: scope.id });
          return `${item.measure} ${subject}`;
        });
        if (records.length) await ctx.store.recordDispositions(records);
        return { recorded: result.applied, failed: result.failed };
      },
    }),
  ];
}
