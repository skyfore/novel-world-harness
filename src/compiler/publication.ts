import { z } from "zod";

const offset = z.number().int().nonnegative();
const range = z.object({ startByte: offset, endByte: offset.positive() }).strict();
export const publicationSchema = z.object({
  version: z.literal(1),
  chapters: z.array(range.extend({ title: z.string(), ordinal: offset })),
  repeats: z.array(range.extend({ original: range })),
  findings: z.array(range.extend({
    kind: z.enum(["inline-heading", "variant", "number-gap", "repeated-passage"]),
    related: range.optional(),
  })),
}).strict();
export type Publication = z.infer<typeof publicationSchema>;
type Range = z.infer<typeof range>;

const numbered = /^(?:#{1,6}[ \t]*)?(第([零〇一二三四五六七八九十百千万两兩\d]+)([章节回幕]))(?=[\s：:]|$)/u;
const other = /^(?:#{1,6}\s+\S|第[零〇一二三四五六七八九十百千万两\d]+[卷部篇](?:\s|$|[：:])|(?:prologue|preface|序章|序幕|序言|前言|楔子|引子)(?:\s|$|[：:])|(?:chapter|book|part|volume)\s+[\divxlcdm]+\b)/iu;
const inline = /(?<=[。！？.!?」”])#{1,6}[ \t]*第[零〇一二三四五六七八九十百千万两兩\d]+[章节回幕](?=[\s：:]|$)/gu;

function numeral(value: string): number | undefined {
  if (/^\d+$/u.test(value)) return Number(value);
  if (value.includes("万")) return undefined;
  let sum = 0, digit = 0;
  for (const char of value.replace(/[两兩]/gu, "二").replace(/〇/gu, "零")) {
    const magnitude = ({ 十: 10, 百: 100, 千: 1000 } as Record<string, number>)[char];
    if (magnitude) { sum += (digit || 1) * magnitude; digit = 0; }
    else digit = "零一二三四五六七八九".indexOf(char);
  }
  return sum + digit;
}

type Heading = { byte: number; title: string; key?: string; number?: number; kind?: string; embedded: boolean };
function headings(bytes: Buffer) {
  const result: Heading[] = [];
  let byte = 0;
  for (const match of bytes.toString("utf8").matchAll(/([^\r\n]*)(\r\n|[\r\n]|$)/gu)) {
    const line = match[1]!;
    const add = (start: number) => {
      const title = line.slice(start).trim();
      const mark = numbered.exec(title);
      if (!mark && !other.test(title)) return;
      result.push({ byte: byte + Buffer.byteLength(line.slice(0, start)), title: title.slice(0, 200), embedded: start > 0,
        ...(mark ? { key: mark[1], number: numeral(mark[2]!), kind: mark[3] } : {}) });
    };
    add(0);
    for (const hit of line.matchAll(inline)) add(hit.index);
    byte += Buffer.byteLength(match[0]);
  }
  return result;
}

// A wrapped heading can share a line with its first sentence. Match the
// independent title character for character, preserving spaces inside prose.
function body(text: string, title: string): string | null {
  const joined = text.replace(/[\r\n]/gu, "").trimStart().replace(/^#{1,6}/u, "");
  let pos = 0;
  for (const ch of title.replace(/^#{1,6}/u, "").replace(/\s/gu, "")) {
    while (pos < joined.length && /\s/u.test(joined[pos]!)) pos++;
    if (!joined.startsWith(ch, pos)) return null;
    pos += ch.length;
  }
  return joined.slice(pos).trim() || null;
}

/** Keep the immutable positions of every publication. Only an identical
 * complete reprint under the same heading can lose its second narrative use. */
export function inspectPublication(bytes: Buffer): Publication {
  const publication: Publication = { version: 1, chapters: [], repeats: [], findings: [] };
  const { chapters, findings, repeats } = publication;
  const marks = headings(bytes);
  // Repeated long passages can also be two accounts of the same experience.
  // Report them without suppressing any words or equating the speakers.
  const passages = new Map<string, Range>();
  let offset = 0;
  for (const line of bytes.toString("utf8").matchAll(/([^\r\n]*)(?:\r\n|[\r\n]|$)/gu)) {
    const prose = line[1]!;
    const startByte = offset;
    offset += Buffer.byteLength(line[0]);
    if (prose.trim().length < 120) continue;
    const place = { startByte, endByte: startByte + Buffer.byteLength(prose) };
    const prior = passages.get(prose);
    if (prior) findings.push({ ...place, kind: "repeated-passage", related: prior });
    else passages.set(prose, place);
  }
  if (!marks.some(mark => mark.key)) return publication;
  const span = (index: number) => ({ startByte: marks[index]!.byte, endByte: marks[index + 1]?.byte ?? bytes.length });
  const text = (r: Range) => bytes.toString("utf8", r.startByte, r.endByte);
  const seen = new Map<string, number>();
  let previous: Heading | undefined;
  if (marks[0]!.byte > 0) chapters.push({ ordinal: 0, title: "卷首", startByte: 0, endByte: marks[0]!.byte });
  let ordinal = 0;
  for (const [index, mark] of marks.entries()) {
    const current = span(index);
    if (mark.embedded) findings.push({ ...current, kind: "inline-heading" });
    const earlier = mark.key ? seen.get(mark.key) : undefined;
    if (earlier !== undefined) {
      const original = span(earlier);
      const title = marks[earlier]!.embedded ? mark.title : marks[earlier]!.title;
      const first = body(text(original), title);
      if (first && first === body(text(current), title)) {
        repeats.push({ ...current, original });
        chapters.at(-1)!.endByte = current.endByte;
        continue;
      }
      findings.push({ ...current, kind: "variant", related: original });
    }
    if (mark.key) {
      if (previous?.kind === mark.kind && previous?.number !== undefined && mark.number !== undefined && mark.number > previous.number + 1) {
        findings.push({ ...current, kind: "number-gap" });
      }
      seen.set(mark.key, index);
      previous = mark;
    } else {
      previous = undefined;
      seen.clear();
    }
    chapters.push({ ...current, ordinal: ++ordinal, title: mark.title });
  }
  return publication;
}

/** Blank a reprint in derived inventories only. Never move the byte offsets
 * used by quotes or hash an excerpt of this copy as source evidence. */
export function readingBytes(bytes: Uint8Array, publication?: Publication): Uint8Array {
  if (!publication?.repeats.length) return bytes;
  const copy = Buffer.from(bytes);
  for (const range of publication.repeats) {
    if (range.startByte < copy.length) copy.fill(32, range.startByte, Math.min(range.endByte, copy.length));
  }
  return copy;
}
