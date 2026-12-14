// pnpm exec tsx test/manual/long-serial-source.ts
// Measures source intake, evidence retrieval and a synthetic dependency chain, without model calls.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ingestWorkspaceContent } from "../../src/commands/ingest.js";
import { sourceChapters, prefixLimit } from "../../src/compiler/pipeline/source-stage.js";
import { ScopeText, windowUnits } from "../../src/compiler/pipeline/text.js";
import { AdmissionDependencies } from "../../src/compiler/admission-dependencies.js";

const home = await fs.mkdtemp(path.join(os.tmpdir(), "nwh-serial-"));
process.env.NWH_HOME = home;
try {
  const root = path.join(home, "book");
  await fs.mkdir(root);
  const chapters = Array.from({ length: 1500 }, (_, i) =>
    `第${i + 1}章 交班\n` + Array.from({ length: 50 }, (_, j) =>
      `第${i + 1}年，渡口第${j + 1}班船照常抵达白汀，掌柜把当天收到的货票逐一摊在柜上，请接班的伙计仔细认过签名才收起来。\n`).join(""));
  const text = chapters.join("");
  const han = text.match(/\p{Script=Han}/gu)!.length;
  assert.ok(han > 3_000_000);
  const start = performance.now();
  const { document, structure } = await ingestWorkspaceContent(root, "交班", text);
  const ranges = await sourceChapters(root, document.id);
  const bytes = Buffer.from(text);
  assert.equal(ranges.length, chapters.length);
  let cursor = 0;
  for (const chapter of ranges) {
    const scope = new ScopeText(document.id, bytes, windowUnits(structure, bytes, chapter));
    assert.equal(scope.units.map(u => u.text).join(""), chapters[chapter.ordinal - 1]);
    assert.equal(scope.range.startByte, cursor);
    assert.equal(scope.anchor(scope.range).startLine, 1 + (chapter.ordinal - 1) * 51);
    cursor = scope.range.endByte;
  }
  assert.equal(cursor, document.bytes);
  assert.equal(prefixLimit(ranges, cursor, { throughChapter: 300 }), Buffer.byteLength(chapters.slice(0, 300).join("")));
  const indexed = performance.now();
  const events = Array.from({ length: 75_000 }, (_, i) => ({ eventId: "e" + i }));
  const dependencies = new AdmissionDependencies({
    issues: [], nodes: events.map(({ eventId }, i) => ({ kind: "event", id: eventId, revisionHash: document.contentSha256,
      dependsOn: i ? [{ kind: "event", id: events[i - 1]!.eventId, uses: [] }] : [] })),
  }, document.id, events, [{ node: "event/e300" }]);
  assert.equal(dependencies.order.length, events.length);
  for (let position = 0; position < events.length; position += 50) {
    const cut = dependencies.at(position, ["event/e" + position]);
    assert.equal(cut.dependencyPrefix, position);
    assert.deepEqual(cut.dependsOn, ["event/e" + position]);
    assert.equal(cut.unreviewed, position >= 300 ? 1 : 0);
  }
  console.log({ han, bytes: cursor, chapters: ranges.length, units: structure.baseUnitIds.length,
    intakeSeconds: (indexed - start) / 1000, dependencyNodes: dependencies.order.length, cuts: events.length / 50,
    dependencySeconds: (performance.now() - indexed) / 1000, maxRSSKiB: process.resourceUsage().maxRSS });
} finally {
  await fs.rm(home, { force: true, recursive: true });
}
