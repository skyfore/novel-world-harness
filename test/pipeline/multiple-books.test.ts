import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { ingestWorkspaceSource } from "../../src/commands/ingest.js";
import { runPipeline } from "../../src/compiler/pipeline/compile.js";
import { loadPipelineView } from "../../src/compiler/pipeline/view.js";
import { PreparedNovelCache } from "../../src/compiler/prepared-cache.js";
import { InitialWorldStore } from "../../src/world/initial.js";
import { bellTowerAgent, heuristicAgent, pipelineWorkspace } from "./fixture.js";

it("can still freeze the first book with its own opening and exact assertions after compiling another book", async () => {
  const { root, source, cleanup } = await pipelineWorkspace();
  try {
    const cache = new PreparedNovelCache(root);
    const openings = new InitialWorldStore(root);
    await runPipeline({ root, source, agent: bellTowerAgent() });
    const first = (await cache.repairCandidateSnapshot(source)).bundle;
    const file = path.join(root, "second.txt");
    await fs.copyFile("fixtures/corpus/representative/tide-alliance.zh-CN.txt", file);
    const { document: second } = await ingestWorkspaceSource(root, file);
    const agent = heuristicAgent({ 艾禾: "person", 柏川: "person", 岑岚: "person", 储藏室: "location", 电芯: "object" });
    await runPipeline({ root, source: second, agent });
    const secondOpening = await openings.get(second.id);
    expect(secondOpening?.evidence[0]?.span.sourceId).toBe(second.id);
    expect((await loadPipelineView(root, source.id)).bundle.canonical.initialWorld).toEqual(first.canonical.initialWorld);
    const after = (await cache.repairCandidateSnapshot(source)).bundle;
    expect(after.canonical.initialWorld).toEqual(first.canonical.initialWorld);
    expect(after.compilerSnapshot.evidenceBindings).toEqual(first.compilerSnapshot.evidenceBindings);
    await openings.clear(source.id);
    expect(await openings.get(source.id)).toBeNull();
    expect(await openings.get(second.id)).toEqual(secondOpening);
  } finally { await cleanup(); }
}, 60_000);
