import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { PiAgentSession } from "../../src/agent/pi-session.js";
import { compileNovelCommand } from "../../src/commands/compile-novel.js";
import { PiStageAgent, ScriptedStageAgent } from "../../src/compiler/pipeline/agent.js";
import { PipelineStore } from "../../src/compiler/pipeline/store.js";
import { pipelineTool, withHostLock } from "../../src/compiler/pipeline/tooling.js";
import { TraceStore } from "../../src/trace/store.js";
import { WorkspaceOperationLock } from "../../src/util/workspace-lock.js";
import { censusScript, pipelineWorkspace } from "./fixture.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function agentWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-scope-session-"));
  roots.push(root);
  return { root, agent: new PiStageAgent({ root }) };
}

const scope = { sourceId: "novel", stage: "census", scopeId: "one", systemPrompt: "system", prompt: "scope", tools: [] };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it.each(["succeeded", "failed"] as const)("disposes a %s Pi scope and detaches cancellation", async status => {
  const { root, agent } = await agentWorkspace();
  const controller = new AbortController();
  const session = { promptWithReport: vi.fn(async () => {
    if (status === "failed") throw new Error("model failed");
    return { text: "done" };
  }), abort: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
  vi.spyOn(PiAgentSession, "create").mockResolvedValue(session as unknown as PiAgentSession);
  const result = agent.run({ ...scope, signal: controller.signal });
  if (status === "failed") await expect(result).rejects.toThrow("model failed");
  else await expect(result).resolves.toMatchObject({ text: "done" });
  controller.abort();
  expect(session.abort).not.toHaveBeenCalled();
  expect(session.dispose).toHaveBeenCalledOnce();
  expect(await new TraceStore(root).peekRuns()).toMatchObject([{ status }]);
});

it("disposes a session created after cancellation without sending its prompt", async () => {
  const { root, agent } = await agentWorkspace();
  const controller = new AbortController();
  const session = { promptWithReport: vi.fn(), dispose: vi.fn(async () => {}) };
  vi.spyOn(PiAgentSession, "create").mockImplementation(async () => {
    controller.abort(new Error("cancel during setup"));
    return session as unknown as PiAgentSession;
  });
  await expect(agent.run({ ...scope, signal: controller.signal })).rejects.toThrow("cancel during setup");
  expect(session.promptWithReport).not.toHaveBeenCalled();
  expect(session.dispose).toHaveBeenCalledOnce();
  expect(await new TraceStore(root).peekRuns()).toMatchObject([{ status: "cancelled" }]);
});

it("cancels both running Pi sessions and waits for disposal before settling their traces", async () => {
  const { root, agent } = await agentWorkspace();
  const controller = new AbortController();
  const finishPrompt = deferred(), finishDispose = deferred();
  const sessions = Array.from({ length: 2 }, () => ({
    promptWithReport: vi.fn(async () => { await finishPrompt.promise; return { text: "partial" }; }),
    abort: vi.fn(async () => {}),
    dispose: vi.fn(() => finishDispose.promise),
  }));
  vi.spyOn(PiAgentSession, "create")
    .mockResolvedValueOnce(sessions[0]! as unknown as PiAgentSession)
    .mockResolvedValueOnce(sessions[1]! as unknown as PiAgentSession);
  const run = (scopeId: string) => agent.run({ ...scope, scopeId, signal: controller.signal }).catch((error: Error) => error);
  const first = run("one");
  await vi.waitFor(() => expect(sessions[0]!.promptWithReport).toHaveBeenCalledOnce());
  const second = run("two");
  try {
    await vi.waitFor(() => expect(sessions[1]!.promptWithReport).toHaveBeenCalledOnce());
    controller.abort(new Error("cancel both"));
    for (const session of sessions) expect(session.abort).toHaveBeenCalledOnce();
    finishPrompt.resolve();
    await vi.waitFor(() => { for (const session of sessions) expect(session.dispose).toHaveBeenCalledOnce(); });
    expect(await new TraceStore(root).peekRuns()).toMatchObject([{ status: "running" }, { status: "running" }]);
  } finally {
    finishPrompt.resolve();
    finishDispose.resolve();
    await Promise.all([first, second]);
  }
  expect(await Promise.all([first, second])).toEqual([controller.signal.reason, controller.signal.reason]);
  expect(await new TraceStore(root).peekRuns()).toMatchObject([{ status: "cancelled" }, { status: "cancelled" }]);
});

it("drops a cancelled tool call waiting for the host write lock", async () => {
  const release = deferred(), controller = new AbortController();
  const blocking = withHostLock(() => release.promise);
  const execute = vi.fn(async () => ({}));
  const tool = pipelineTool({ name: "write", label: "write", description: "write",
    parameters: Type.Object({}), input: z.object({}), execute });
  const result = tool.execute("queued", {}, controller.signal, undefined, undefined as never);
  controller.abort(new Error("cancel queued write"));
  release.resolve();
  await expect(result).rejects.toThrow("cancel queued write");
  await blocking;
  expect(execute).not.toHaveBeenCalled();
});

it("keeps the compiler lock until running scopes drain and resumes the interrupted scope", async () => {
  const { root, source } = await pipelineWorkspace([
    "第一章 钟楼\n\n" + "“早。”林岐说。\n".repeat(5),
    "第二章 长街\n\n" + "“好。”墨砚说。\n".repeat(5),
    "第三章 山路\n\n" + "“去。”江白说。\n".repeat(5),
  ].join("\n"));
  roots.push(root);
  const controller = new AbortController();
  const enteredSecond = deferred(), releaseSecond = deferred();
  const classify = censusScript();
  const agent = new ScriptedStageAgent(async (input, call) => {
    if (input.scopeId.includes("-c002-")) {
      enteredSecond.resolve();
      await releaseSecond.promise;
    } else {
      await enteredSecond.promise;
      await classify(input, call);
    }
  });
  const write = PipelineStore.prototype.writeReceipt;
  const receiptWrites = vi.spyOn(PipelineStore.prototype, "writeReceipt").mockImplementation(async function (this: PipelineStore, receipt) {
    await write.call(this, receipt);
    if (receipt.id.includes("-c001-") && receipt.status === "completed") controller.abort(new Error("cancel census"));
  });
  const command = { root, sourceId: source.id, phase: "census" as const, onProgress: () => {} };
  const result = compileNovelCommand({ ...command, agent, concurrency: 2, signal: controller.signal }).catch((error: Error) => error);
  try {
    await vi.waitFor(() => expect(controller.signal.aborted).toBe(true));
    expect(await Promise.race([result.then(() => "settled"), delay(40, "draining")])).toBe("draining");
    expect((await WorkspaceOperationLock.inspect(root)).owner?.pid).toBe(process.pid);
  } finally {
    enteredSecond.resolve();
    releaseSecond.resolve();
    await result;
  }
  expect(await result).toMatchObject({ message: expect.stringContaining("cancel census") });
  expect((await WorkspaceOperationLock.inspect(root)).owner).toBeUndefined();
  expect(agent.runs).toHaveLength(2);
  expect(await new PipelineStore(root, source.id).receipts()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: expect.stringContaining("-c001-"), status: "completed", attempts: 1 }),
    expect.objectContaining({ id: expect.stringContaining("-c002-"), status: "running", attempts: 0 }),
  ]));
  receiptWrites.mockRestore();
  const resumed = new ScriptedStageAgent(classify);
  await compileNovelCommand({ ...command, agent: resumed });
  expect(resumed.runs.map(item => item.scopeId).sort()).toEqual([expect.stringContaining("-c002-"), expect.stringContaining("-c003-")]);
  expect((await new PipelineStore(root, source.id).receipts()).map(item => item.status)).toEqual(["completed", "completed", "completed"]);
});
