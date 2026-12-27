// Diagnostic only. The normal full compile command owns all repairs and releases.
// No model, rewritten reviews, trace replay, injected proposals or fixture-only gates.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compileNovelCommand } from "../../src/commands/compile-novel.ts";
import { workspaceStateDir } from "../../src/agent/runtime-paths.ts";
import { inspectCanonicalReplay, admittedEntries } from "../../src/compiler/cut-admission.ts";
import { reconcileLife } from "../../src/compiler/life-dependencies.ts";
import { PreparedNovelCache } from "../../src/compiler/prepared-cache.ts";
import { boundContestMentions } from "../../src/compiler/contest-references.ts";
import { contestRepairs } from "../../src/compiler/pipeline/contest-repair.ts";
import { sharedRouteChoices } from "../../src/compiler/pipeline/shared-plans.ts";
import { pipelineContext } from "../../src/compiler/pipeline/compile.ts";
import { repairExecution } from "../../src/compiler/pipeline/execution-repair.ts";
import { previewGapChange, scopeSubmitter } from "../../src/compiler/pipeline/repair-guard.ts";
import { ProposalStore } from "../../src/world/canonical-model.ts";
import { PipelineStore } from "../../src/compiler/pipeline/store.ts";
import { loadPipelineView } from "../../src/compiler/pipeline/view.ts";
import { FULL_COMPILATION_PHASES, NovelCompilationRunStore } from "../../src/workflow/novel-compilation.ts";
import { contentHash } from "../../src/world/canonical.ts";
import { verifyTideBranches } from "./verify-tide-branches.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
assert.ok(process.argv[2], "Supply the original blocked Sol 6.2 run directory containing book/ and home/.");
const src = path.resolve(process.argv[2]), filename = "tide-alliance.zh-CN.txt";
const bytes = fs.readFileSync(path.join(src, "book", filename));
assert.deepEqual(bytes, fs.readFileSync(path.join(repo, "fixtures/corpus/representative", filename)));
const sourceHash = createHash("sha256").update(bytes).digest("hex"), id = sourceHash.slice(0, 20);
const workspaces = fs.globSync(src + "/home/workspaces/v1/book-*");
assert.equal(workspaces.length, 1);
const snapshotHash = () => {
  const digest = createHash("sha256");
  for (const area of [src + "/book", src + "/home/sources", workspaces[0] + "/sources", workspaces[0] + "/world"]) {
    for (const file of fs.globSync(area + "/**/*").sort()) if (fs.statSync(file).isFile()) {
      digest.update(path.relative(src, file)).update(fs.readFileSync(file));
    }
  }
  return digest.digest("hex");
};
const original = snapshotHash();
const home = fs.mkdtempSync(path.join(repo, "run-records/p2-tide-"));
console.log(home);
process.env.NWH_HOME = home;
process.env.PI_OFFLINE = "1";
const root = home + "/book", ws = workspaceStateDir(root), cacheRoot = home + "/cache";
assert.ok(ws.startsWith(home + "/"));
const copy = (from, to) => fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
copy(src + "/home/sources", home + "/sources");
for (const name of ["sources", "world"]) copy(workspaces[0] + "/" + name, ws + "/" + name);
copy(src + "/book", root);
const before = await loadPipelineView(root, id), prior = await new NovelCompilationRunStore(root).read(id);
assert.equal(before.source.contentSha256, sourceHash);
assert.equal(prior.selections.model, "openai-codex/gpt-6.2-sol");
const held = before.receipts.filter(r => r.status === "held");
const store = new PipelineStore(root, id), reviews = await store.lifeReviews(bytes.length);
assert.equal(prior.closure.passed, false);
assert.equal(prior.closure.independentReading.missing, 11);
assert.equal(prior.closure.admission.enterable, 0);
assert.equal(held.length, 7);
const initialReplay = inspectCanonicalReplay(before.bundle);
assert.equal(initialReplay.limitIndex, 2);
assert.equal(initialReplay.failedEventId, "beat-shelter-last-cell");
assert.deepEqual(contestRepairs(before, bytes, []).prerequisites, []);
const stale = reviews.map(r => ({ ...r, sourceHash: "0".repeat(64) }));
assert.deepEqual(contestRepairs(before, bytes, stale).prerequisites, []);
const noConsent = structuredClone(before.bundle.canonical);
noConsent.events.find(e => e.id === "beat-bai-chuan-accepts").causalParents = [];
assert.deepEqual(sharedRouteChoices(noConsent, bytes), { goals: [], events: [] });
let calls = 0;
const reports = [];
const agent = { label: "offline", run(input) { calls++; throw Error("Unexpected provider request for " + input.scopeId); } };
const run = await compileNovelCommand({
  root, sourceId: id, cacheRoot, agent,
  onProgress(message) { reports.push(message); console.log(message); },
});
assert.equal(calls, 0);
assert.equal(run.completed, true);
assert.ok(run.branchId);
assert.deepEqual(run.history.slice(prior.history.length).map(h => [h.phase, h.status]), FULL_COMPILATION_PHASES.map(p => [p, "completed"]));
const closure = run.closure;
assert.equal(closure.limit, bytes.length);
assert.ok(closure.passed && closure.contentReady);
assert.deepEqual(closure.issues, []);
assert.deepEqual(closure.structural.heldScopes, []);
assert.deepEqual(closure.completeness.gaps, []);
assert.deepEqual(closure.independentReading, { windows: 4, reviewed: 4, findings: 21, linked: 21, missing: 0, unresolved: 0 });
assert.equal(closure.admission.enterable, 6);
assert.equal(closure.admission.admittedCuts, 3);
assert.deepEqual(await store.lifeReviews(bytes.length), reviews);
const view = await loadPipelineView(root, id);
assert.equal(view.receipts.length, before.receipts.length);
const rechecked = [];
for (const r of before.receipts) {
  const current = view.receipts.find(row => row.id === r.id);
  assert.equal(current.status, "completed");
  assert.deepEqual(current.traceRunIds, r.traceRunIds);
  assert.deepEqual(current.usage, r.usage);
  if (r.status !== "held") continue;
  const release = current.releases.at(-1);
  assert.deepEqual(release.priorGate, r.gate);
  assert.equal(release.attempts, r.attempts);
  assert.equal(release.priorError, r.error);
  assert.ok(current.gate.passed);
  rechecked.push({ id: r.id, prior: r.gate, gate: current.gate });
}
const cache = new PreparedNovelCache(root, cacheRoot), { bundle, bundleHash } = await cache.loadActive(before.source);
assert.equal(bundleHash, run.bundleHash);
const { baselineIssues } = await cache.repairCandidateSnapshot(before.source);
assert.deepEqual(baselineIssues, []);
const { admission, canonical } = bundle;
assert.deepEqual(admission.replay, { limitIndex: 18 });
assert.equal(canonical.events.length, 18);
assert.deepEqual(canonical.semanticEffects.map(e => e.id).sort(), before.bundle.canonical.semanticEffects.map(e => e.id).sort());
assert.deepEqual(canonical.semanticEffects.map(e => e.lowering.status).sort(), ["mapped", "mapped", "mapped", "observed-stock"]);
const decision = canonical.events.find(e => e.resourceContest);
const contest = decision.resourceContest, cell = contest.resourceId, players = contest.contenderIds;
assert.deepEqual([...players].sort(), ["char-ai-he", "char-bai-chuan"]);
const attempt = canonical.events.find(e => e.id === contest.attemptEventId);
const roleKeys = Object.fromEntries(Object.entries(contest.relativeMentions).map(([k, v]) => [k, v.mentionId]));
assert.equal(roleKeys.higher, "em-752-776");
assert.equal(roleKeys.other, "em-791-800");
assert.deepEqual(boundContestMentions(bundle, bytes), [roleKeys.higher, roleKeys.other]);
const changed = structuredClone(bundle);
const uncertain = changed.compilerSnapshot.entityResolutions.find(r => r.mentionId === roleKeys.other && r.status === "ambiguous");
uncertain.candidates[1].entityId = contest.adjudicatorId;
assert.deepEqual(boundContestMentions(changed, bytes), []);
const cuts = admittedEntries(bundle).map(({ cut, actor }) => [cut.index, actor.actorId]);
assert.deepEqual(cuts, [0, 7, 15].flatMap(n => [...players].sort().map(actor => [n, actor])));
const { branches, contests } = await verifyTideBranches({ root, id, cacheRoot, bundleHash, bundle, admission, players, cell, decision, attempt,
  destinations: ["loc-lowland", "loc-dong-jing"], roleKeys });

const life = reconcileLife(reviews, canonical).map(({ finding, matches, status }) => ({
  at: finding.evidence.span.startByte, kind: finding.kind, aspect: finding.aspect, matches, status,
}));
assert.ok(life.every(l => l.status === "linked" && l.matches.length));
// Remove one independent witness at a time. These checks use copies of the
// compiled canon, never edited reviews or hand-created positive examples.
const controls = [];
for (const at of [52, 175, 399, 435, 465, 571, 598, 662, 689, 752, 791]) {
  const copy = structuredClone(canonical);
  const event = copy.events.find(e => e.id === life.find(l => l.at === at).matches[0]);
  switch (at) {
    case 52: case 571: event.observedOutcome.operations = []; break;
    case 175:
      event.observedOutcome.operations = [];
      copy.initialWorld.delta.operations = copy.initialWorld.delta.operations.filter(o => o.field !== "artifact.deviceLimit");
      break;
    case 399: case 435:
      copy.semanticEffects = copy.semanticEffects.filter(e => e.canonicalEventId !== event.id);
      break;
    case 465: case 662: copy.eventRelations = copy.eventRelations.filter(r => r.fromEventId !== event.id); break;
    case 598: case 791: copy.normTemplates = copy.normTemplates.filter(n => !n.evidence.some(e => e.span.startByte === at)); break;
    case 689: event.observedOutcome.operations.pop(); break;
    case 752: delete event.resourceContest.relativeMentions; break;
  }
  const check = reconcileLife(reviews, copy).find(l => l.finding.evidence.span.startByte === at);
  assert.equal(check.status, "missing", String(at));
  controls.push(at);
}
const ctx = await pipelineContext({ root, source: view.source, agent });
assert.deepEqual(await repairExecution(ctx, view), []);
const again = await loadPipelineView(root, id);
assert.equal(contentHash(again.bundle.canonical), contentHash(view.bundle.canonical));
assert.deepEqual(again.receipts, view.receipts);

// Replay an unsafe edit through the same proposal path used by gap tools.
// No trace, replacement, or pending proposal may escape into the world.
const submit = scopeSubmitter(ctx, "gaps-" + id + "-negative", again.bundle);
const proposals = new ProposalStore(root);
const rejected = await proposals.list("rejected", id);
const empty = { ...attempt, observedOutcome: { version: 1, operations: [] } };
await assert.rejects(submit("canonical-event", empty), /GAP_REPAIR_REGRESSION.*recorded state effects/);
assert.equal((await proposals.list("rejected", id)).length, rejected.length + 1);
assert.deepEqual(await proposals.list("pending", id), []);
assert.equal(contentHash((await loadPipelineView(root, id)).bundle.canonical), contentHash(view.bundle.canonical));
const late = { ...attempt, storyTime: { ...attempt.storyTime, relation: "after" } };
assert.throws(() => previewGapChange(root, view.bundle, "canonical-event", late), /INVALID_RESOURCE_CONTEST/);
const stock = canonical.semanticEffects.find(e => e.lowering.status === "observed-stock");
assert.throws(() => previewGapChange(root, view.bundle, "semantic-effect", { ...stock, id: "negative-stock",
  lowering: { status: "unmapped", reason: "missing-execution" } }), /break canonical replay/);
const replayed = previewGapChange(root, view.bundle, "canonical-event", { ...attempt, title: attempt.title + " " });
assert.deepEqual(inspectCanonicalReplay(replayed), { limitIndex: 18 });
assert.equal(snapshotHash(), original);
assert.equal(calls, 0);
const tiers = admission.cuts.map(cut => ({ index: cut.index, tier: cut.tier, actors: cut.actors.map(actor => ({
  id: actor.actorId, tier: actor.tier, probes: actor.probes.map(p => [p.kind, p.passed]), issues: actor.issues.map(i => i.code),
})) }));
const result = { sourceHash, original, model: prior.selections.model, bundleHash, branch: run.branchId, providerCalls: calls,
  before: { held: held.length, replay: initialReplay, life: prior.closure.independentReading, enterable: prior.closure.admission.enterable },
  closure, rechecked, cuts, tiers, branches, contests, life, controls, replay: admission.replay, reports, canonicalHash: contentHash(canonical) };
const output = path.join(home, "regression.json");
fs.writeFileSync(output, JSON.stringify(result, null, 2) + "\n");
console.log("PASS", branches.length, "branches,", contests.length, "contest cases,", calls, "provider calls", output);
