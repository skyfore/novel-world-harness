import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctorCommand } from "../src/commands/doctor.js";

const roots: string[] = [];
const originalExitCode = process.exitCode;

afterEach(async () => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe("doctor command", () => {
  it("reports the local Sol while offline and refuses a network refresh without changing the pinned default", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-doctor-sol-"));
    roots.push(root);
    const dir = path.join(root, "pi-agent"), provider = "openai-codex";
    await fs.mkdir(dir);
    const settings = JSON.stringify({ defaultProvider: provider, defaultModel: "gpt-6.1-sol" });
    await fs.writeFile(path.join(dir, "settings.json"), settings);
    await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify({ [provider]: {
      type: "oauth", access: "doctor-test-secret", refresh: "fixture", accountId: "fixture", expires: Date.now() + 3_600_000,
    } }), { mode: 0o600 });
    vi.stubEnv("NWH_HOME", path.join(root, "runtime"));
    vi.stubEnv("PI_OFFLINE", "1");
    const messages: string[] = [];
    vi.spyOn(console, "log").mockImplementation(value => messages.push(String(value)));
    vi.spyOn(console, "error").mockImplementation(value => messages.push(String(value)));
    const config = path.join(root, "novel-harness.yaml");
    process.exitCode = undefined;
    await doctorCommand(config, dir);
    expect(process.exitCode).toBeUndefined();
    expect(messages.join("\n")).toContain("local catalog: openai-codex/gpt-6.2-sol");
    await doctorCommand(config, dir, true);
    expect(process.exitCode).toBe(1);
    expect(messages.join("\n")).toContain("PI_OFFLINE");
    expect(messages.join("\n")).not.toContain("doctor-test-secret");
    expect(await fs.readFile(path.join(dir, "settings.json"), "utf8")).toBe(settings);
  });

  it("recognizes Pi's default auth store without exposing the credential", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-doctor-"));
    roots.push(root);
    const piAgentDir = path.join(root, "pi-agent");
    await fs.mkdir(piAgentDir, { recursive: true });
    await fs.writeFile(
      path.join(piAgentDir, "auth.json"),
      `${JSON.stringify({ anthropic: { type: "api_key", key: "doctor-test-secret" } })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    const messages: string[] = [];
    vi.spyOn(console, "log").mockImplementation((value?: unknown) => messages.push(String(value)));
    vi.spyOn(console, "error").mockImplementation((value?: unknown) => messages.push(String(value)));
    process.exitCode = undefined;

    await doctorCommand(path.join(root, "novel-harness.yaml"), piAgentDir);

    const output = messages.join("\n");
    expect(output).toContain("Pi-managed authentication available for anthropic");
    expect(output).not.toContain("doctor-test-secret");
    expect(process.exitCode).toBeUndefined();
  });
});
