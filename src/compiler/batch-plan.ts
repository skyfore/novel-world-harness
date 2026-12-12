import type { SourceSegment } from "./segments.js";

export const COMPILER_SEMANTIC_STAGES = ["observation", "semantic", "executable"] as const;
export type CompilerSemanticStage = typeof COMPILER_SEMANTIC_STAGES[number];
export type CompilerPlanStage = CompilerSemanticStage | "structure" | "boundary";
export type CompilerBatchScope = { id: string; ordinal: number; stage: CompilerPlanStage; segmentIds: string[] };

export function chapterMetadataForSegments(segments: readonly SourceSegment[]): Map<string, { ordinal: number; title?: string }> {
  const result = new Map<string, { ordinal: number; title?: string }>();
  let ordinal = 0;
  for (const segment of segments) {
    const continuation = segment.kind === "section" && / \[\d+\]$/.test(segment.title ?? "");
    if (!continuation || ordinal === 0) ordinal += 1;
    const title = segment.title?.replace(/ \[\d+\]$/, "");
    result.set(segment.id, { ordinal, ...(title ? { title } : {}) });
  }
  return result;
}
