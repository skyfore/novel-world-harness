import { expect, it } from "vitest";
import { runPipeline } from "../../src/compiler/pipeline/compile.js";
import { assertPreparedBundleSourceScope, PreparedNovelCache } from "../../src/compiler/prepared-cache.js";
import { deriveReadHorizon } from "../../src/world/read-horizon.js";
import { selectVoiceReferences } from "../../src/world/voice-references.js";
import { BELL_TOWER, bellTowerAgent, pipelineWorkspace } from "./fixture.js";

it("never quotes a later chapter as the actor's voice after the compiled prefix is exhausted", async () => {
  const text = BELL_TOWER + "第二章 未来\n林岐说：“明天的暗号是海燕。”\n";
  const { root, source, cleanup } = await pipelineWorkspace(text);
  try {
    const agent = bellTowerAgent();
    const { limit } = await runPipeline({ root, source, agent, throughChapter: 1 });
    expect(limit).toBe(Buffer.byteLength(BELL_TOWER));
    expect(JSON.stringify(agent.runs)).not.toContain("海燕");
    const { bundle } = await new PreparedNovelCache(root).repairCandidateSnapshot(source);
    const { timeline, voiceIndex } = bundle.canonical;
    const horizon = deriveReadHorizon(timeline!, new Set(timeline!.entries.map(e => e.eventId)));
    expect(bundle.source.compiledThroughByte).toBe(limit);
    expect(horizon.horizonByte).toBe(limit);
    expect(voiceIndex!.entries.length).toBeGreaterThan(0);
    expect(voiceIndex!.entries.every(q => q.endByte <= limit)).toBe(true);
    const voice = selectVoiceReferences({ index: voiceIndex!, actorId: "char-lin-qi", source: Buffer.from(text), horizon });
    expect(voice.length).toBeGreaterThan(0);
    expect(JSON.stringify(voice)).not.toContain("海燕");
    const changed = structuredClone(bundle);
    // Legacy unbound artifacts must still be kept within the selected reading boundary.
    changed.compilerSnapshot.evidenceBindings = [];
    const reference = changed.canonical.entities[0]!.evidence[0]!;
    reference.span.endByte = limit + 1;
    expect(() => assertPreparedBundleSourceScope(changed)).toThrow(/selected source prefix/);
  } finally { await cleanup(); }
}, 60_000);
