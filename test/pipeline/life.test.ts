import { expect, it } from "vitest";
import { ScriptedStageAgent } from "../../src/compiler/pipeline/agent.js";
import { runPipeline } from "../../src/compiler/pipeline/compile.js";
import { reconcileLife } from "../../src/compiler/pipeline/life.js";
import { PreparedNovelCache } from "../../src/compiler/prepared-cache.js";
import { bellTowerAgent, must, pipelineWorkspace, unitsOf } from "./fixture.js";

it("finds the uncatalogued handover separately from a reported deadline and preserves both in the revision", async () => {
  const { root, source, cleanup } = await pipelineWorkspace();
  try {
    const blind = new ScriptedStageAgent(async (input, call) => {
      expect(input.prompt).not.toContain("char-lin-qi");
      expect(input.tools.map(tool => tool.name)).toEqual(["record_life_review", "finish_scope"]);
      const at = (text: string) => ({ text, unit: unitsOf(input.prompt).find(line => line.text.includes(text))!.unit });
      await must(call, "record_life_review", { review: "核查银钥的交接与钟声的消息。", findings: [
        { at: at("接过银钥"), kind: "transfer", basis: "stated", summary: "墨砚接过银钥", revisit: "谁能使用这把钥匙？" },
        { at: at("第七声钟就要响了"), kind: "expectation", basis: "reported", summary: "林岐说钟将响", revisit: "钟真的响了吗？" },
      ] });
      await call("finish_scope", {});
    });
    const agent = bellTowerAgent();
    const result = await runPipeline({ root, source, agent: {
      label: "independent", run: input => (input.stage === "life" ? blind : agent).run(input),
    } });
    expect(result.closure.independentReading).toMatchObject({ reviewed: 1, missing: 1, unresolved: 1, linked: 0 });
    expect(result.closure.contentReady).toBe(false);
    expect(agent.runs.some(run => run.stage === "gaps" && run.prompt.includes("谁能使用这把钥匙"))).toBe(true);
    const { bundle } = await new PreparedNovelCache(root).repairCandidateSnapshot(source);
    const roster = bundle.compilerSnapshot.roleRoster!;
    const review = roster.reviews[0]!;
    expect(review.reviewedUnitIds.length).toBeLessThan(roster.unitIds.length);
    expect(review.entries.every(entry => entry.developmentExpectation?.kind === "unknown")).toBe(true);
    expect(review.entries.every(entry => !entry.basisUnitIds.includes(roster.unitIds[0]!))).toBe(true);
    const reviews = bundle.compilerSnapshot.lifeReviews!;
    const handover = reviews[0]!.findings.find(finding => finding.kind === "transfer")!;
    const event = structuredClone(bundle.canonical.events[0]!);
    event.evidence = [handover.evidence];
    event.observedOutcome.operations = [{ op: "set", entityId: "silver-key", field: "artifact.owner", value: "char-mo-yan" }];
    const checked = reconcileLife(reviews, { ...bundle.canonical, events: [event] });
    expect(checked.map(entry => entry.status)).toEqual(["unresolved", "linked"]);
    const expectation = { ...reviews[0]!.findings.find(finding => finding.kind === "expectation")!, basis: "stated" as const };
    const evidence = expectation.evidence;
    const goals = [
      { ...bundle.canonical.goals[0]!, id: "broad", evidence: [{ ...evidence, span: { ...evidence.span, endByte: handover.evidence.span.endByte } }] },
      { ...bundle.canonical.goals[0]!, id: "specific", evidence: [evidence] },
    ];
    const directReview = { ...reviews[0]!, findings: [expectation] };
    expect(reconcileLife([directReview], { ...bundle.canonical, goals: goals.slice(0, 1) })[0]).toMatchObject({ status: "missing", matches: [] });
    expect(reconcileLife([directReview], { ...bundle.canonical, goals })[0]).toMatchObject({ status: "linked", matches: ["specific"] });
  } finally { await cleanup(); }
}, 60_000);
