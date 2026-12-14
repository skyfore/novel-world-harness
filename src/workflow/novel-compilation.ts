import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { worldStorageRoot } from "../world/paths.js";

/**
 * A normal run proves individual entry cuts and pins a branch. Independent
 * evaluation and full-novel certification remain explicitly selectable phases.
 */
export const NOVEL_COMPILATION_PHASES = [
  "source", "life", "census", "observation", "identity", "scenes", "world", "roster", "opening", "gaps", "closure",
  "archive", "admit", "evaluation-plan", "evaluate", "certify", "activate", "branch",
] as const;
export type NovelCompilationPhase = typeof NOVEL_COMPILATION_PHASES[number];
export const FULL_COMPILATION_PHASES = NOVEL_COMPILATION_PHASES.filter(phase => !["archive", "evaluation-plan", "evaluate", "certify"].includes(phase));
export const PIPELINE_PHASES = ["life", "census", "observation", "identity", "scenes", "world", "roster", "opening", "gaps"] as const;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const safeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const selectionsSchema = z.object({
  configPath: z.string().min(1), model: z.string().min(1), branchId: safeId, cacheRoot: z.string().min(1),
  evaluationPlanFile: z.string().min(1), evaluationPlanHash: digest,
  throughChapter: z.number().int().positive(), throughByte: z.number().int().positive(), concurrency: z.number().int().positive(),
}).partial();
export type NovelCompilationSelections = z.infer<typeof selectionsSchema>;

export function resolveCompilationSelections(saved: NovelCompilationSelections | undefined, input: NovelCompilationSelections & { root: string }): NovelCompilationSelections {
  const explicit = selectionsSchema.parse(input);
  if (explicit.throughByte !== undefined && explicit.throughChapter !== undefined) throw new Error("Choose only one of --through-chapter and --through-byte.");
  if (explicit.evaluationPlanFile && explicit.evaluationPlanHash) throw new Error("Choose only one of --evaluation-plan and --plan-hash.");
  if (explicit.configPath) explicit.configPath = path.resolve(explicit.configPath);
  if (explicit.cacheRoot) explicit.cacheRoot = path.resolve(explicit.cacheRoot);
  if (explicit.evaluationPlanFile) explicit.evaluationPlanFile = path.resolve(input.root, explicit.evaluationPlanFile);
  const retained = { ...saved };
  if (explicit.throughByte !== undefined) delete retained.throughChapter;
  if (explicit.throughChapter !== undefined) delete retained.throughByte;
  if (explicit.evaluationPlanHash) delete retained.evaluationPlanFile;
  if (explicit.evaluationPlanFile) delete retained.evaluationPlanHash;
  return { ...retained, ...Object.fromEntries(Object.entries(explicit).filter(([, value]) => value !== undefined)) };
}

const receiptSchema = z.object({
  phase: z.enum(NOVEL_COMPILATION_PHASES), startedAt: z.string(), finishedAt: z.string().optional(),
  status: z.enum(["running", "completed", "blocked"]), error: z.string().optional(),
  // Earlier version 2 writers attached supervisor diagnostics to blocked receipts.
  recovery: z.unknown().optional(),
}).strict().transform(({ recovery: _recovery, ...receipt }) => receipt);
const runSchema = z.object({
  version: z.literal(2), id: safeId, sourceId: safeId, sourceSha256: digest,
  selections: selectionsSchema.strict().optional(),
  /** Prefix compile: the byte limit this run compiles through. */
  limit: z.number().int().positive().optional(),
  subjectHash: digest.optional(), planHash: digest.optional(), bundleHash: digest.optional(),
  activatedBundleHash: digest.optional(),
  /** Last pipeline closure (structural, completeness, admission). */
  closure: z.object({ passed: z.boolean(), checkedAt: z.string(), issues: z.array(z.string()) }).passthrough().optional(),
  branchId: safeId.optional(), completed: z.boolean(),
  history: z.array(receiptSchema),
}).strict();
export type NovelCompilationRun = z.infer<typeof runSchema>;

/** Scheduling receipts only. Semantic truth, failures and certification remain in their existing stores. */
export class NovelCompilationRunStore {
  constructor(readonly root: string) {}
  private file(sourceId: string) {
    return path.join(worldStorageRoot(this.root), "compiler", "novel-compilation", `${safeId.parse(sourceId)}.json`);
  }
  async read(sourceId: string): Promise<NovelCompilationRun | null> {
    try {
      const value = JSON.parse(await fs.readFile(this.file(sourceId), "utf8")) as { version?: unknown };
      // A run record from the retired chain is not resumed or migrated (decision D5).
      return value.version === 2 ? runSchema.parse(value) : null;
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
  async write(run: NovelCompilationRun): Promise<void> {
    const parsed = runSchema.parse(run), file = this.file(run.sourceId);
    await fs.mkdir(path.dirname(file), { recursive: true });
    // Retain previous orchestration generations too; never use them as completion certificates.
    const historyFile = path.join(path.dirname(file), `${parsed.id}.json`);
    await atomicWrite(historyFile, parsed);
    await atomicWrite(file, parsed);
  }
}

async function atomicWrite(file: string, value: unknown) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

export function newNovelCompilationRun(source: { id: string; contentSha256: string }): NovelCompilationRun {
  return { version: 2, id: `novel-${crypto.randomUUID()}`, sourceId: source.id, sourceSha256: source.contentSha256, completed: false, history: [] };
}

export async function runNovelCompilation(input: {
  run: NovelCompilationRun;
  phase?: NovelCompilationPhase;
  save: (run: NovelCompilationRun) => Promise<void>;
  execute: (phase: NovelCompilationPhase, run: NovelCompilationRun) => Promise<void>;
  signal?: AbortSignal;
  report?: (message: string) => void;
}): Promise<NovelCompilationRun> {
  const { run } = input;
  run.completed = false;
  // Re-enter idempotent phases to validate their current evidence. A saved "completed"
  // receipt alone must never skip a changed roster, requirement set or stale certificate.
  for (const phase of input.phase ? [input.phase] : FULL_COMPILATION_PHASES) {
    input.signal?.throwIfAborted();
    const receipt: z.infer<typeof receiptSchema> = { phase, status: "running", startedAt: new Date().toISOString() };
    run.history.push(receipt);
    await input.save(run);
    input.report?.(`Novel compilation: ${phase}`);
    try {
      await input.execute(phase, run);
      input.signal?.throwIfAborted();
      receipt.status = "completed";
      receipt.finishedAt = new Date().toISOString();
      await input.save(run);
    } catch (error) {
      receipt.status = "blocked";
      receipt.error = error instanceof Error ? error.message : String(error);
      receipt.finishedAt = new Date().toISOString();
      await input.save(run);
      input.signal?.throwIfAborted();
      throw new Error(`NOVEL_COMPILATION_BLOCKED [${phase}]: ${receipt.error}\n`
        + `Progress retained. Inspect nwh compile-novel status --source ${run.sourceId} and compile-novel completeness; `
        + `held scopes need host review (or the gap loop) before phase ${phase} can pass; then resume nwh compile-novel --source ${run.sourceId}.`, { cause: error });
    }
  }
  run.completed = !input.phase;
  await input.save(run);
  return run;
}
