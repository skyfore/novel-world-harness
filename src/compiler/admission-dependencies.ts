import { contentHash } from "../world/canonical.js";
import type { ClosureGraph } from "./closure.js";

const isOccurrence = (key: string) => key.startsWith("event/") || key.startsWith("scene/");

/**
 * The prefix is monotone. Walk each graph edge once as its origin first becomes reachable.
 * Scene-only neighbours are evaluated at the requested cut and never enter a later prefix by accident.
 */
export class AdmissionDependencies {
  readonly first = new Map<string, number>();
  readonly order: string[] = [];
  private readonly nodes = new Map<string, ClosureGraph["nodes"][number]>();
  private readonly support = new Map<string, number>();
  private readonly prefixes: { length: number; hash: string; unreviewed: number }[] = [];

  constructor(graph: ClosureGraph, sourceId: string, timeline: readonly { eventId: string }[], reviews: readonly { node: string }[]) {
    for (const node of graph.nodes) this.nodes.set(node.kind + "/" + node.id, node);
    for (const { node } of reviews) this.support.set(node, (this.support.get(node) ?? 0) + 1);
    let hash = contentHash("admission-prefix-v1"), unreviewed = 0;
    for (let position = 0; position <= timeline.length; position++) {
      const root = position === 0 ? "initial/" + sourceId : "event/" + timeline[position - 1]!.eventId;
      const added = this.unseen([root], position);
      for (const node of added) {
        this.first.set(node, position);
        unreviewed += this.support.get(node) ?? 0;
        if (isOccurrence(node)) this.order.push(node);
      }
      if (added.length) hash = this.extend(hash, added);
      this.prefixes.push({ length: this.order.length, hash, unreviewed });
    }
  }

  at(position: number, sceneNodes: string[]) {
    const prefix = this.prefixes[position]!;
    const extra = this.unseen(sceneNodes, position);
    return {
      dependencyPrefix: prefix.length, dependsOn: extra.filter(isOccurrence),
      closureHash: extra.length ? this.extend(prefix.hash, extra) : prefix.hash,
      unreviewed: extra.reduce((count, key) => count + (this.support.get(key) ?? 0), prefix.unreviewed),
    };
  }

  private extend(hash: string, keys: readonly string[]) {
    return contentHash([hash, keys.map(key => [key, this.nodes.get(key)?.revisionHash ?? null])]);
  }

  private unseen(roots: readonly string[], position: number) {
    const seen = new Set<string>();
    const stack = [...roots];
    while (stack.length) {
      const node = stack.pop()!;
      if ((this.first.get(node) ?? Infinity) <= position || seen.has(node)) continue;
      seen.add(node);
      for (const target of this.nodes.get(node)?.dependsOn ?? []) stack.push(target.kind + "/" + target.id);
    }
    return [...seen].sort();
  }
}
