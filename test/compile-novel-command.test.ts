import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PiAgentSession } from "../src/agent/pi-session.js";
import { nextCompilationPhase } from "../src/application/preparation-service.js";
import { compileNovelCommand, inspectNovelCompilation } from "../src/commands/compile-novel.js";
import * as certification from "../src/compiler/certification.js";
import { PreparedNovelCache } from "../src/compiler/prepared-cache.js";
import { newNovelCompilationRun, NovelCompilationRunStore } from "../src/workflow/novel-compilation.js";
import { worldStorageRoot } from "../src/world/paths.js";
import { BranchStore } from "../src/world/store.js";
import { createAdmittedWorkspace } from "./helpers/admitted-workspace.js";
import { createEvidenceFixture } from "./helpers/evidence.js";
import { pipelineWorkspace } from "./pipeline/fixture.js";

const roots: string[] = [];
const quiet = () => {};
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

it("resumes explicit selections by source, including the model and config used by the next scope", async () => {
  const { root, source } = await pipelineWorkspace();
  roots.push(root);
  const novelPath = path.join(root, "novel.txt"), configPath = path.join(root, "custom.yaml");
  await fs.copyFile(novelPath, path.join(root, "guidance.txt"));
  await fs.writeFile(configPath, JSON.stringify({
    version: 1, project: { name: "custom", instructions: ["guidance.txt"] },
    llm: { defaultProfile: "compile", profiles: { compile: { provider: "fixture", model: "profile-model" } } },
  }));
  const chosen = { configPath, model: "fixture/selected", branchId: "my-branch", cacheRoot: path.join(root, "cache"),
    evaluationPlanFile: "gold.json", throughByte: source.bytes, concurrency: 3 };
  const controller = new AbortController();
  await expect(compileNovelCommand({ root, novelPath, ...chosen, signal: controller.signal,
    onProgress: message => { if (message === "Novel compilation: census") controller.abort(new Error("pause")); },
  })).rejects.toThrow("pause");
  const store = new NovelCompilationRunStore(root);
  const saved = (await store.read(source.id))!;
  expect(saved.selections).toEqual({ ...chosen, evaluationPlanFile: path.join(root, "gold.json") });
  expect(saved.history.at(-1)).toMatchObject({ phase: "census", status: "blocked" });

  await fs.writeFile(path.join(root, "novel-harness.yaml"), "invalid-default-config");
  const resumed = new AbortController();
  const create = vi.spyOn(PiAgentSession, "create").mockImplementation(async () => {
    resumed.abort(new Error("observed model selection"));
    return { dispose: async () => {} } as PiAgentSession;
  });
  await expect(compileNovelCommand({ root, sourceId: source.id, model: undefined, configPath: undefined,
    signal: resumed.signal, onProgress: quiet })).rejects.toThrow("observed model selection");
  expect(create).toHaveBeenCalledOnce();
  expect(create.mock.calls[0]![0]).toMatchObject({ model: chosen.model, profile: { provider: "fixture", model: "profile-model" } });
  expect((await store.read(source.id))?.selections).toEqual(saved.selections);

  const planHash = "a".repeat(64);
  const override = await compileNovelCommand({ root, novelPath, phase: "source", throughChapter: 1,
    evaluationPlanHash: planHash, model: "replacement", onProgress: quiet });
  const { throughByte: _byte, evaluationPlanFile: _file, ...retained } = chosen;
  expect(override?.selections).toEqual({ ...retained, throughChapter: 1, evaluationPlanHash: planHash, model: "replacement" });
  expect(override?.id).toBe(saved.id);
  const switchedBack = await compileNovelCommand({ root, sourceId: source.id, phase: "source", throughByte: 12,
    evaluationPlanFile: "other-gold.json", onProgress: quiet });
  expect(switchedBack?.selections).toEqual({ ...retained, model: "replacement", throughByte: 12, evaluationPlanFile: path.join(root, "other-gold.json") });
  expect(switchedBack?.limit).toBe(12);
  await expect(compileNovelCommand({ root, sourceId: source.id, phase: "source", throughByte: source.bytes + 1, onProgress: quiet })).rejects.toThrow("--through-byte");
  await expect(compileNovelCommand({ root, novelPath: path.join(root, "guidance.txt"), phase: "source", onProgress: quiet })).rejects.toThrow("trusted project guidance");
  expect((await store.read(source.id))?.selections).toEqual(switchedBack?.selections);
});

it("pins delivery to the activated revision while another workspace changes the shared cache", async () => {
  const { root, source, admitted, cache, cacheRoot } = await createAdmittedWorkspace();
  roots.push(root);
  const original = admitted.bundleHash!;
  const accounting = vi.spyOn(certification, "validateFrozenAccounting").mockReturnValue([]);
  const next = await cache.admitCandidate(source, { lineage: { operation: "repair", parentBundleHash: original, runId: "other-revision" } });
  accounting.mockRestore();
  expect(next.bundleHash).not.toBe(original);
  const otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-shared-cache-"));
  roots.push(otherRoot);
  const other = await createEvidenceFixture(otherRoot, await fs.readFile(path.join(root, "novel.txt"), "utf8"));
  const otherCache = new PreparedNovelCache(otherRoot, cacheRoot);
  const store = new NovelCompilationRunStore(root), branches = new BranchStore(root);
  await store.write({ ...newNovelCompilationRun(source), bundleHash: original, activatedBundleHash: original });
  const load = PreparedNovelCache.prototype.loadFreshActive;
  vi.spyOn(PreparedNovelCache.prototype, "loadFreshActive").mockImplementationOnce(async function (this: PreparedNovelCache, sourceArg, options) {
    const active = await load.call(this, sourceArg, options);
    await otherCache.activate(other.source, next.bundleHash!);
    return active;
  });
  const command = { root, sourceId: source.id, phase: "branch" as const, onProgress: quiet };
  await expect(compileNovelCommand({ ...command, cacheRoot, branchId: "my-branch" })).rejects.toThrow("Active prepared revision changed");
  await expect(compileNovelCommand(command)).rejects.toThrow("ACTIVE_REVISION_CHANGED");
  expect(await branches.listIds()).not.toContain("my-branch");
  expect((await store.read(source.id))?.history.at(-1)).toMatchObject({ phase: "branch", status: "blocked" });
  await cache.activate(source, original);
  await compileNovelCommand(command);
  const reused = await compileNovelCommand(command);
  expect(reused?.history.at(-1)).toMatchObject({ phase: "branch", status: "completed" });
  expect(await branches.listIds()).toEqual(["my-branch"]);
  expect(await branches.read("my-branch")).toMatchObject({ sourceId: source.id, preparedRevisionHash: original });
});

it("inspects and continues version 2 blocked receipts containing retired recovery metadata", async () => {
  const { root, source } = await pipelineWorkspace();
  roots.push(root);
  const store = new NovelCompilationRunStore(root);
  const receipt = { phase: "source", status: "blocked", startedAt: new Date().toISOString(), error: "original diagnostic" } as const;
  const run = { ...newNovelCompilationRun(source), history: [receipt] };
  await store.write(run);
  const file = path.join(worldStorageRoot(root), "compiler", "novel-compilation", source.id + ".json");
  const recovery = { kind: "host-state", sourceId: source.id, phase: "census", taskIds: ["task-1"], action: "inspect-compilation-plan" };
  const legacy = { ...run, history: [{ ...receipt, recovery }] };
  await fs.writeFile(file, JSON.stringify(legacy));
  expect((await inspectNovelCompilation(root, source.id)).compilation[0]?.run?.history).toEqual([receipt]);
  expect(await nextCompilationPhase(root, source.id)).toBe("source");
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual(legacy);
  await compileNovelCommand({ root, sourceId: source.id, phase: "source", onProgress: quiet });
  expect(JSON.parse(await fs.readFile(file, "utf8")).history).toEqual([receipt, expect.objectContaining({ phase: "source", status: "completed" })]);
  expect(await nextCompilationPhase(root, source.id)).toBe("census");
  await fs.writeFile(file, JSON.stringify({ ...run, history: [{ ...receipt, unrelated: true }] }));
  await expect(store.read(source.id)).rejects.toThrow("unrelated");
});
