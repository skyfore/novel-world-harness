import { Type } from "typebox";
import { z } from "zod";
import { contentHash } from "../../world/canonical.js";
import { observationWindows } from "./observation.js";
import { gateOf, type ScopePlan, type StageContext, type StageDefinition } from "./runner.js";
import { dependencyKinds } from "../life-dependencies.js";
import { dependencyAspect, dependencyKind, type LifeReview } from "./store.js";
import { ScopeText, spanSelectorSchema, windowUnits } from "./text.js";
import { pipelineTool, T } from "./tooling.js";
import type { PipelineView } from "./view.js";

const input = z.object({
  review: z.string().trim().min(1).max(1_000),
  findings: z.array(z.object({
    kind: dependencyKind, aspect: dependencyAspect.optional(), summary: z.string().trim().min(1).max(500), at: spanSelectorSchema,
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
      "Set aspect when the words specifically describe stock, requirement, capacity, commitment, a negated journey, intention, trigger or attempt. Use separate citations for a condition and its outcome. Omit aspect for an ordinary realized dependency.",
      "Use these aspect-to-kind pairs: " + JSON.stringify(dependencyKinds) + ". Use report/trigger for direct observation, report/intention for a planned warning, opportunity/requirement for conditional priority and duty/requirement for reassessment.",
      "A stated journey or transfer requires actual movement or a change of custody. Preserve denials, attempts and plans in the review and record any stated consequences separately. Do not demand a completed transition for them. Cite only the words for this dependency.",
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
        kind: Type.Union(dependencyKind.options.map(kind => Type.Literal(kind))), aspect: Type.Optional(Type.Union(dependencyAspect.options.map(item => Type.Literal(item)))),
        summary: Type.String(), at: T.span(), basis: Type.Union(input.shape.findings.element.shape.basis.options.map(basis => Type.Literal(basis))),
        revisit: Type.String(),
      }, { additionalProperties: false }), { maxItems: 128 }) }, { additionalProperties: false }),
      input,
      async execute(args) {
        const view = ctx.sourceView!;
        const text = new ScopeText(ctx.sourceId, view.bytes, windowUnits(view.structure, view.bytes, scope.range));
        const findings = args.findings.map(({ at, ...finding }) => {
          if (finding.aspect && !dependencyKinds[finding.aspect].includes(finding.kind)) {
            throw new Error(`Unsupported ${finding.aspect} reading. Choose kind ${dependencyKinds[finding.aspect].join(" or ")} or correct the aspect.`);
          }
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

export { reconcileLife } from "../life-dependencies.js";
