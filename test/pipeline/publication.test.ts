import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { inspectPublication, readingBytes } from "../../src/compiler/publication.js";
import { prefixLimit, sourceChapters } from "../../src/compiler/pipeline/source-stage.js";
import { renderUnits, windowUnits } from "../../src/compiler/pipeline/text.js";
import { SourceStructureStore } from "../../src/compiler/structure.js";
import { pipelineWorkspace } from "./fixture.js";

it("cuts the real serialized corpus inside a line and preserves both physical witnesses of a reprint", async () => {
  const bytes = await readFile("fixtures/corpus/三国演义.txt");
  const book = await pipelineWorkspace(bytes.toString());
  try {
    const chapters = await sourceChapters(book.root, book.source.id);
    expect(chapters.filter(c => c.ordinal > 0)).toHaveLength(120);
    const end = prefixLimit(chapters, bytes.length, { throughChapter: 40 });
    expect(end).toBe(bytes.indexOf("#第四十一回"));
    const structure = (await new SourceStructureStore(book.root).read(book.source.id))!;
    const layout = structure.publication!;
    expect(layout.repeats).toHaveLength(1);
    expect(layout.repeats[0]!.original.startByte).toBe(end);
    const early = windowUnits(structure, bytes, { startByte: 0, endByte: end });
    expect(early.at(-1)!.endByte).toBe(end);
    const next = chapters.find(c => c.ordinal === 41)!;
    const rendered = renderUnits(windowUnits(structure, bytes, next));
    expect(rendered.match(/徐庶受命而行/gu)).toHaveLength(1);
    const reading = readingBytes(bytes, layout);
    expect(reading.byteLength).toBe(bytes.length);
    expect(bytes.subarray(layout.repeats[0]!.startByte, next.endByte).toString()).toContain("徐庶受命而行");
    expect(Buffer.from(reading).subarray(layout.repeats[0]!.startByte, next.endByte).toString().trim()).toBe("");
  } finally { await book.cleanup(); }
}, 30_000);

it("keeps differing testimony, flags gaps and never collapses the same words in another chapter", () => {
  const prose = "我仍旧在此等候，不知信是否已到。".repeat(10);
  const bytes = Buffer.from("第一章 归来\r\n" + prose + "\r\n第一章 归来\r\n" + prose + "改口了。\n第三章 他说\n" + prose);
  const layout = inspectPublication(bytes);
  expect(layout.chapters).toHaveLength(3);
  expect(layout.repeats).toEqual([]);
  expect(layout.findings.map(f => f.kind)).toEqual(expect.arrayContaining(["number-gap", "variant", "repeated-passage"]));
  expect(readingBytes(bytes, layout)).toBe(bytes);
});

it("folds complete repeated chapters but not headings in reported speech or other volumes", () => {
  const text = "第一卷\n第一章 出发\n“#第二章 是题目。”\n第一章 出发\n“#第二章 是题目。”\n第二卷\n第一章 出发\n“#第二章 是题目。”\n";
  const layout = inspectPublication(Buffer.from(text));
  expect(layout.repeats).toHaveLength(1);
  expect(layout.chapters.filter(c => c.title === "第一章 出发")).toHaveLength(2);
});
