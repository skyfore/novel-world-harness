import { Type } from "typebox";
import { z } from "zod";
import { contentHash } from "../../world/canonical.js";
import type { EvidenceRef } from "../../world/model.js";
import type { PreparedNovelBundle } from "../prepared-cache.js";
import { observationWindows } from "./observation.js";
import { gateOf, type ScopePlan, type StageContext, type StageDefinition } from "./runner.js";
import { dependencyKind, type LifeReview } from "./store.js";
import { ScopeText, spanSelectorSchema, windowUnits } from "./text.js";
import { pipelineTool, T } from "./tooling.js";
import type { PipelineView } from "./view.js";

const input = z.object({
  review: z.string().trim().min(1).max(1_000),
  findings: z.array(z.object({
    kind: dependencyKind, summary: z.string().trim().min(1).max(500), at: spanSelectorSchema,
    basis: z.enum(["stated", "reported", "inferred", "uncertain"]),
    revisit: z.string().trim().min(1).max(500),
  }).strict()).max(128),
}).strict();

export async function lifeWindows(ctx: Pick<StageContext, "root" | "sourceId" | "limit">, view: PipelineView) {
  return (await observationWindows(ctx, view)).map(scope => ({
    ...scope, id: "life-" + contentHash([ctx.sourceId, scope.range.startByte]).slice(0, 24),
  }));
}

export function coversLifeWindow(review: LifeReview | null, scope: ScopePlan, view: PipelineView) {
  return Boolean(review && review.scopeId === scope.id && review.sourceId === view.source.id
    && review.sourceHash === view.source.contentSha256 && review.startByte === scope.range.startByte && review.endByte === scope.range.endByte);
}

export const lifeStage: StageDefinition = {
  stage: "life",
  plan: lifeWindows,
  prompt(ctx, view, scope) {
    return [
      "Read this passage independently. You have no cast, scene list, plot outline or proposed world facts.",
      "Follow daily work, changes of custody, unpaid costs, absent providers, return journeys, information delays, promises, repeated chances, instruction and inherited practices. Include unnamed people.",
      "For each dependency record the exact words at its origin and who must next act, pay, wait or notice a failure. Preserve different hearers and uncertain explanations separately. Never infer recurrence from one draw or a negative fact from a missing record.",
      "Review in both directions. For each result ask what work made it possible. For each departure or commitment look for an arrival, receipt or unresolved obligation. Give a reason if none are present.",
      "Submit one record_life_review then finish_scope. These observations are audit leads and do not establish world truth.",
      new ScopeText(ctx.sourceId, view.bytes, windowUnits(view.structure, view.bytes, scope.range)).render(),
    ].join("\n");
  },
  tools(ctx, scope) {
    return [pipelineTool({
      name: "record_life_review", label: "Read everyday dependencies",
      description: "Record exact source anchors and the unresolved consequence of each finding in this passage.",
      parameters: Type.Object({ review: T.rationale(), findings: Type.Array(Type.Object({
        kind: Type.Union(dependencyKind.options.map(kind => Type.Literal(kind))),
        summary: Type.String(), at: T.span(), basis: Type.Union(input.shape.findings.element.shape.basis.options.map(basis => Type.Literal(basis))),
        revisit: Type.String(),
      }, { additionalProperties: false }), { maxItems: 128 }) }, { additionalProperties: false }),
      input,
      async execute(args) {
        const view = ctx.sourceView!;
        const text = new ScopeText(ctx.sourceId, view.bytes, windowUnits(view.structure, view.bytes, scope.range));
        const findings = args.findings.map(({ at, ...finding }) => {
          if (!text.unit(at.unit).narrative) throw new Error("A heading or a reprint cannot establish a separate occurrence.");
          return { ...finding, evidence: text.evidence(text.span(at)) };
        });
        await ctx.store.writeLifeReview({ scopeId: scope.id, sourceId: ctx.sourceId, sourceHash: view.source.contentSha256,
          ...scope.range, review: args.review, findings });
        return { recorded: findings.length };
      },
    })];
  },
  async gate(ctx, view, scope) {
    const review = await ctx.store.lifeReview(scope.id);
    return gateOf([{ id: "life.review", passed: coversLifeWindow(review, scope, view),
      detail: review ? String(review.findings.length) + " findings" : "unread passage" }]);
  },
};

type Finding = LifeReview["findings"][number];
type Link = { kind: Finding["kind"]; id: string; startByte: number; endByte: number };

/** Cross-check the blind reading against typed effects at the same passage, never by character name. */
export function reconcileLife(reviews: readonly LifeReview[], canonical: PreparedNovelBundle["canonical"]) {
  const links: Link[] = [];
  function link(kind: Link["kind"], id: string, refs: readonly EvidenceRef[]) {
    for (const { span } of refs) if (span.startByte !== undefined && span.endByte !== undefined) {
      links.push({ kind, id, startByte: span.startByte, endByte: span.endByte });
    }
  }
  for (const event of canonical.events) {
    for (const op of event.observedOutcome.operations) {
      if (!("field" in op)) continue;
      if (op.field === "artifact.owner") link("transfer", event.id, event.evidence);
      if (op.field === "character.location") link("journey", event.id, event.evidence);
      if (op.field === "artifact.quantity" || op.op === "adjust-number") link("livelihood", event.id, event.evidence);
    }
    if (event.observedKnowledge?.operations.length) link("report", event.id, event.evidence);
  }
  for (const item of canonical.acquisitions) link("report", item.id, item.evidence);
  for (const item of canonical.entities) link("identity", item.id, item.evidence);
  for (const item of canonical.goals) link("expectation", item.id, item.evidence);
  for (const item of canonical.normTemplates) if (item.status === "supported") link("duty", item.id, item.evidence);
  for (const item of canonical.actionSchemas) link("practice", item.id, item.evidence);
  for (const item of canonical.processTemplates) {
    link("duty", item.id, item.evidence);
    link("livelihood", item.id, item.evidence);
  }
  for (const item of canonical.possibilities) {
    if (item.proposedDelta?.operations.length || item.proposedProcesses?.operations.length) link("opportunity", item.id, item.evidence);
    if (item.proposedNorms?.operations.length) link("duty", item.id, item.evidence);
  }
  links.sort((a, b) => a.startByte - b.startByte);
  const ordered = reviews.flatMap(review => review.findings.map(finding => ({ scopeId: review.scopeId, finding })))
    .sort((a, b) => a.finding.evidence.span.startByte! - b.finding.evidence.span.startByte!);
  let cursor = 0, active: Link[] = [];
  return ordered.map(({ scopeId, finding }) => {
    const { startByte, endByte } = finding.evidence.span;
    active = active.filter(item => item.endByte > startByte!);
    while (cursor < links.length && links[cursor]!.startByte < endByte!) active.push(links[cursor++]!);
    const matches = active.filter(item => item.kind === finding.kind && item.startByte < endByte! && item.endByte > startByte!).map(item => item.id);
    // Reported and inferred consequences stay open to later evidence even when a nearby event is certain.
    const status = finding.basis !== "stated" ? "unresolved" : matches.length ? "linked" : "missing";
    return { scopeId, finding, status, matches };
  });
}
