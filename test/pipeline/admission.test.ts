import { expect, it } from "vitest";
import { PipelineStore } from "../../src/compiler/pipeline/store.js";
import { runPipeline } from "../../src/compiler/pipeline/compile.js";
import { PreparedNovelCache } from "../../src/compiler/prepared-cache.js";
import { createWorldBranch } from "../../src/world/instance.js";
import { openWorkspaceWorld } from "../../src/world/workspace-runtime.js";
import { BELL_TOWER, bellTowerAgent, pipelineWorkspace } from "./fixture.js";

it("freezes a playable entry when a text-backed deadline continues without the player", async () => {
  const { root, source, cleanup } = await pipelineWorkspace(BELL_TOWER.replace("就要响了。", "就要响了，钟响北门就关。"));
  try {
    const run = await runPipeline({ root, source, agent: bellTowerAgent(true) });
    expect((await new PipelineStore(root, source.id).receipts()).filter(x => x.status === "held").map(x => [x.error, x.gate])).toEqual([]);
    expect(run.closure.issues, JSON.stringify(run.closure.admission?.failures)).toEqual([]);
    expect(run.closure.admission!.enterable).toBeGreaterThan(0);
    const cache = new PreparedNovelCache(root);
    const result = await cache.admitCandidate(source);
    await cache.activate(source, result.bundleHash!);
    await createWorldBranch(root, "gate", undefined, source.id);
    const { engine, runtime } = await openWorkspaceWorld(root);
    const branch = await engine.branches.read("gate");
    expect(branch.entryCutId).toBe(result.admission.cuts[0]!.cutId);
    const after = await runtime.move({ branchId: "gate", maxActorCandidates: 0, maxBackgroundCandidates: 1, backgroundKinds: ["environmental"] });
    expect((await engine.projector.project(after.newHead)).values["loc-north-gate"]?.["location.open"]).toBe(false);
  } finally { await cleanup(); }
}, 60_000);
