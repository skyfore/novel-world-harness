import { createHash } from "node:crypto";
import { z } from "zod";
import type { EvidenceRef, TextAnchor } from "../../world/model.js";
import { baseStructuralUnits, type SourceStructureManifest } from "../structure.js";
import { sourceAnchorReader } from "../text-anchors.js";
import type { ByteRange } from "../world-completeness.js";

/**
 * Model-facing source text for one scope. The model sees base units labelled
 * `u<ordinal>` and cites them with copied text; the host resolves every
 * citation to exact bytes, lines and hashes. The model never supplies offsets.
 */
export type WindowUnit = { label: string; unitId: string; startByte: number; endByte: number; text: string; narrative: boolean };

const decoder = new TextDecoder("utf-8", { fatal: false });
const slice = (bytes: Uint8Array, range: ByteRange) => decoder.decode(bytes.subarray(range.startByte, range.endByte));
/** Read an explicit frozen citation only when it still matches the supplied prefix. */
export function verifiedPassage(bytes: Uint8Array, ref: EvidenceRef) {
  const { startByte, endByte, quoteHash } = ref.span;
  if (ref.strength !== "explicit" || startByte === undefined || endByte === undefined
    || startByte < 0 || endByte <= startByte || endByte > bytes.length) return;
  const selected = bytes.subarray(startByte, endByte);
  if (createHash("sha256").update(selected).digest("hex") !== quoteHash) return;
  return decoder.decode(selected).trim() || undefined;
}

export const unitLabel = (ordinal: number) => `u${String(ordinal).padStart(4, "0")}`;

// Pipeline views are immutable snapshots. Reuse the ordered leaves for each
// chapter, without retaining old books once the view has been released.
const leaves = new WeakMap<SourceStructureManifest, ReturnType<typeof baseStructuralUnits>>();
const anchors = new WeakMap<Uint8Array, { sourceId: string; read: ReturnType<typeof sourceAnchorReader> }>();

export function windowUnits(structure: SourceStructureManifest, bytes: Uint8Array, range: ByteRange): WindowUnit[] {
  let units = leaves.get(structure);
  if (!units) {
    units = baseStructuralUnits(structure);
    leaves.set(structure, units);
  }
  let lo = 0, hi = units.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (units[mid]!.anchor.startByte < range.startByte) lo = mid + 1;
    else hi = mid;
  }
  const result: WindowUnit[] = [];
  for (let ordinal = lo; ordinal < units.length; ordinal++) {
    const unit = units[ordinal]!;
    if (unit.anchor.endByte > range.endByte) break;
    result.push({ label: unitLabel(ordinal), unitId: unit.id, startByte: unit.anchor.startByte, endByte: unit.anchor.endByte,
      text: unit.kind === "non-scene" && structure.publication?.repeats.some(r => r.startByte <= unit.anchor.startByte && unit.anchor.endByte <= r.endByte) ? "" : slice(bytes, unit.anchor), narrative: unit.kind !== "non-scene" });
  }
  return result;
}

/** One line per unit; blank units are omitted. */
export function renderUnits(units: readonly WindowUnit[]): string {
  return units.filter((unit) => unit.text.trim()).map((unit) => `[${unit.label}] ${unit.text.replace(/\s+$/u, "").replace(/\n/gu, " ")}`).join("\n");
}

export const spanSelectorSchema = z.object({
  unit: z.string().regex(/^u\d{4,}$/u).describe("Unit label from the scope text, e.g. u0012"),
  text: z.string().min(1).max(2_000).describe("Exact text copied from that unit"),
  nth: z.number().int().positive().optional().describe("Which occurrence inside the unit (default 1)"),
}).strict();
export type SpanSelector = z.infer<typeof spanSelectorSchema>;
export const extentSelectorSchema = z.object({
  from: z.string().regex(/^u\d{4,}$/u),
  to: z.string().regex(/^u\d{4,}$/u),
}).strict();
export type ExtentSelector = z.infer<typeof extentSelectorSchema>;

export class ScopeText {
  private readonly byLabel: Map<string, WindowUnit>;
  constructor(readonly sourceId: string, readonly bytes: Uint8Array, readonly units: readonly WindowUnit[]) {
    this.byLabel = new Map(units.map((unit) => [unit.label, unit]));
  }
  get range(): ByteRange { return { startByte: this.units[0]?.startByte ?? 0, endByte: this.units.at(-1)?.endByte ?? 0 }; }
  render(): string { return renderUnits(this.units); }
  unit(label: string): WindowUnit {
    const unit = this.byLabel.get(label);
    if (!unit) throw new Error(`Unknown unit ${label}: cite a [uNNNN] label shown in this scope's text.`);
    return unit;
  }
  /** Exact bytes of copied text inside one unit. */
  span(selector: SpanSelector): ByteRange {
    const unit = this.unit(selector.unit);
    let from = 0, index = -1;
    for (let count = 0; count < (selector.nth ?? 1); count += 1) {
      index = unit.text.indexOf(selector.text, from);
      if (index < 0) throw new Error(`Text "${selector.text.slice(0, 40)}" occurs ${count} time(s) in ${selector.unit}; copy it exactly from that unit (nth ${selector.nth ?? 1}).`);
      from = index + selector.text.length;
    }
    const startByte = unit.startByte + Buffer.byteLength(unit.text.slice(0, index), "utf8");
    return { startByte, endByte: startByte + Buffer.byteLength(selector.text, "utf8") };
  }
  extent(selector: ExtentSelector): ByteRange {
    const from = this.unit(selector.from), to = this.unit(selector.to);
    if (to.startByte < from.startByte) throw new Error(`Extent ${selector.from}..${selector.to} runs backwards.`);
    return { startByte: from.startByte, endByte: to.endByte };
  }
  anchor(range: ByteRange): TextAnchor {
    let index = anchors.get(this.bytes);
    if (!index || index.sourceId !== this.sourceId) {
      index = { sourceId: this.sourceId, read: sourceAnchorReader(this.sourceId, this.bytes) };
      anchors.set(this.bytes, index);
    }
    return index.read(range.startByte, range.endByte);
  }
  evidence(range: ByteRange, strength: EvidenceRef["strength"] = "explicit"): EvidenceRef {
    const anchor = this.anchor(range);
    return { span: { sourceId: this.sourceId, startByte: anchor.startByte, endByte: anchor.endByte, startLine: anchor.startLine, endLine: anchor.endLine, quoteHash: anchor.exactHash }, strength };
  }
  text(range: ByteRange): string { return slice(this.bytes, range); }
  /** The unit containing a byte offset, if it is in this scope. */
  unitAt(byte: number): WindowUnit | undefined { return this.units.find((unit) => unit.startByte <= byte && byte < unit.endByte); }
}
