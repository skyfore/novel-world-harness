import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  evidenceAssertionSchema,
  idSchema,
  type EvidenceAssertion,
  type ValidationIssue,
} from "../world/model.js";
import { canonicalJson, contentHash } from "../world/canonical.js";
import { worldStorageRoot } from "../world/paths.js";
import { jsonPointerExists } from "./text-anchors.js";

const bindingSchema = z.object({
  version: z.literal(1),
  artifactKind: idSchema,
  artifactId: idSchema,
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
  assertions: z.array(z.object({
    id: idSchema,
    hash: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()),
}).strict();
type EvidenceAssertionBinding = z.infer<typeof bindingSchema>;

export const evidenceAssertionBindingSnapshotSchema = z.object({
  artifactKind: idSchema,
  artifactId: idSchema,
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
  assertions: z.array(evidenceAssertionSchema),
}).strict();
export type EvidenceAssertionBindingSnapshot = z.infer<typeof evidenceAssertionBindingSnapshotSchema>;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Exact evidence is versioned independently from semantic artifact content so
 * a compiler run/provenance change does not manufacture a new world revision.
 * The binding is replaced only after all immutable assertion revisions exist.
 */
export class EvidenceAssertionStore {
  readonly root: string;

  constructor(workspaceRoot: string) {
    this.root = path.join(worldStorageRoot(workspaceRoot), "compiler", "evidence", "v1");
  }

  async replaceForArtifact(
    artifactKindInput: string,
    artifactIdInput: string,
    artifactHash: string,
    assertionsInput: readonly EvidenceAssertion[],
  ): Promise<void> {
    const artifactKind = safeId(artifactKindInput, "artifact kind");
    const artifactId = safeId(artifactIdInput, "artifact id");
    if (!/^[a-f0-9]{64}$/.test(artifactHash)) throw new Error(`Invalid artifact hash: ${artifactHash}`);
    const assertions = assertionsInput.map((assertion) => evidenceAssertionSchema.parse(assertion));
    if (new Set(assertions.map((assertion) => assertion.id)).size !== assertions.length) {
      throw new Error(`Exact evidence binding for ${artifactKind}/${artifactId} contains duplicate assertion IDs.`);
    }
    const sourceIds = evidenceAssertionSourceIds(assertions);
    if (sourceIds.length > 1) {
      throw new Error(
        `Exact evidence binding for ${artifactKind}/${artifactId} mixes novel sources: ${sourceIds.join(", ")}.`,
      );
    }
    for (const assertion of assertions) {
      if (assertion.target.artifactKind !== artifactKind || assertion.target.artifactId !== artifactId) {
        throw new Error(
          `Evidence assertion ${assertion.id} targets ${assertion.target.artifactKind}/${assertion.target.artifactId}, expected ${artifactKind}/${artifactId}.`,
        );
      }
    }
    const refs: EvidenceAssertionBinding["assertions"] = [];
    for (const assertion of assertions) {
      const hash = contentHash(assertion);
      await writeImmutable(this.revisionPath(assertion.id, hash), assertion);
      refs.push({ id: assertion.id, hash });
    }
    const binding: EvidenceAssertionBinding = { version: 1, artifactKind, artifactId, artifactHash, assertions: refs };
    if (artifactKind === "initial-world") {
      // Save the old singleton as well when upgrading a workspace with only the latest pointer.
      const previous = await this.readBinding(artifactKind, artifactId);
      if (previous) await atomicJson(this.bindingPath(artifactKind, artifactId, previous.artifactHash), previous);
      await atomicJson(this.bindingPath(artifactKind, artifactId, artifactHash), binding);
    }
    await atomicJson(this.bindingPath(artifactKind, artifactId), binding);
  }

  private async readBinding(kind: string, id: string, hash?: string): Promise<EvidenceAssertionBinding | null> {
    try {
      const binding = bindingSchema.parse(JSON.parse(await fs.readFile(this.bindingPath(kind, id, hash), "utf8")));
      if (binding.artifactKind !== kind || binding.artifactId !== id || (hash && hash !== binding.artifactHash)) {
        throw new Error("Evidence binding does not match its reference.");
      }
      return binding;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async listForArtifact(kind: string, id: string, openingHash?: string): Promise<EvidenceAssertion[]> {
    return (await this.bindingForArtifact(kind, id, openingHash))?.assertions ?? [];
  }

  async bindingForArtifact(
    artifactKindInput: string,
    artifactIdInput: string,
    openingHash?: string,
  ): Promise<{ artifactHash: string; assertions: EvidenceAssertion[] } | null> {
    const kind = safeId(artifactKindInput, "artifact kind");
    const id = safeId(artifactIdInput, "artifact id");
    const scoped = kind === "initial-world" && openingHash;
    const binding = (scoped ? await this.readBinding(kind, id, scoped) : null) ?? await this.readBinding(kind, id);
    if (!binding || (scoped && binding.artifactHash !== scoped)) return null;
    const assertions: EvidenceAssertion[] = [];
    for (const ref of binding.assertions) {
      const value = evidenceAssertionSchema.parse(JSON.parse(await fs.readFile(this.revisionPath(ref.id, ref.hash), "utf8")));
      if (contentHash(value) !== ref.hash) throw new Error(`Corrupt evidence assertion revision ${ref.id}@${ref.hash}.`);
      assertions.push(value);
    }
    return { artifactHash: binding.artifactHash, assertions };
  }

  async removeForArtifact(artifactKindInput: string, artifactIdInput: string, openingHash?: string): Promise<void> {
    const kind = safeId(artifactKindInput, "artifact kind");
    const id = safeId(artifactIdInput, "artifact id");
    if (kind === "initial-world") {
      const current = await this.readBinding(kind, id);
      const hash = openingHash ?? current?.artifactHash;
      if (hash) await fs.rm(this.bindingPath(kind, id, hash), { force: true });
      if (hash !== current?.artifactHash) return;
    }
    await fs.rm(this.bindingPath(kind, id), { force: true });
  }

  async restoreBindings(snapshotInput: readonly EvidenceAssertionBindingSnapshot[]): Promise<void> {
    const snapshots = snapshotInput.map((snapshot) => evidenceAssertionBindingSnapshotSchema.parse(snapshot));
    const keys = new Set<string>();
    for (const snapshot of snapshots) {
      const key = `${snapshot.artifactKind}/${snapshot.artifactId}`;
      if (keys.has(key)) throw new Error(`Duplicate exact-evidence binding snapshot ${key}.`);
      keys.add(key);
      await this.replaceForArtifact(
        snapshot.artifactKind,
        snapshot.artifactId,
        snapshot.artifactHash,
        snapshot.assertions,
      );
    }
  }

  private revisionPath(idInput: string, hash: string): string {
    return path.join(this.root, "revisions", safeId(idInput, "assertion id"), `${hash}.json`);
  }

  private bindingPath(artifactKind: string, artifactId: string, hash?: string): string {
    if (hash) {
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid opening hash.");
      return path.join(this.root, "bindings", artifactKind, artifactId, hash + ".json");
    }
    return path.join(this.root, "bindings", artifactKind, `${artifactId}.json`);
  }
}

export function validateEvidenceAssertionTargets(
  artifactKind: string,
  artifactId: string,
  payload: unknown,
  assertions: readonly EvidenceAssertion[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < assertions.length; index += 1) {
    const assertion = assertions[index]!;
    const pathPrefix = `evidenceAssertions.${index}`;
    if (ids.has(assertion.id)) {
      issues.push(issue("DUPLICATE_EVIDENCE_ASSERTION", `Duplicate evidence assertion id ${assertion.id}.`, `${pathPrefix}.id`));
    }
    ids.add(assertion.id);
    if (assertion.target.artifactKind !== artifactKind || assertion.target.artifactId !== artifactId) {
      issues.push(issue(
        "EVIDENCE_TARGET_MISMATCH",
        `Evidence assertion targets ${assertion.target.artifactKind}/${assertion.target.artifactId}, expected ${artifactKind}/${artifactId}.`,
        `${pathPrefix}.target`,
      ));
    }
    if (!jsonPointerExists(payload, assertion.target.jsonPointer)) {
      issues.push(issue(
        "UNKNOWN_EVIDENCE_TARGET_PATH",
        `Evidence assertion target path '${assertion.target.jsonPointer}' does not exist in the proposal payload.`,
        `${pathPrefix}.target.jsonPointer`,
      ));
    }
  }
  return issues;
}

export function evidenceAssertionSourceIds(assertions: readonly EvidenceAssertion[]): string[] {
  return [...new Set(assertions.flatMap((assertion) => assertion.anchors.map((anchor) => anchor.sourceId)))].sort();
}

async function writeImmutable(filePath: string, value: unknown): Promise<void> {
  const serialized = `${canonicalJson(value)}\n`;
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(filePath, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if ((await fs.readFile(filePath, "utf8")) !== serialized) {
      throw new Error(`Evidence assertion revision already exists with different content: ${filePath}`);
    }
  }
}

async function atomicJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${canonicalJson(value)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(temporary, filePath);
}

function safeId(value: string, label: string): string {
  if (!SAFE_ID.test(value) || value.length > 200) throw new Error(`Unsafe ${label}: ${value}`);
  return value;
}

function issue(code: string, message: string, path: string): ValidationIssue {
  return { code, message, path };
}
