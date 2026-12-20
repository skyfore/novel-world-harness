import { getAgentDir, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";

const provider = "openai-codex";
const version = /^gpt-(\d+(?:\.\d+)*)-sol$/u;

/** Follow the Sol family only within the selected Pi provider. Explicit model IDs stay pinned. */
export function latestSolId(models: readonly { provider: string; id: string }[]): string {
  const candidates = models.flatMap(model => {
    const match = model.provider === provider && version.exec(model.id);
    return match ? [{ id: model.id, parts: match[1]!.split(".").map(Number) }] : [];
  });
  candidates.sort((a, b) => {
    for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
      const diff = (b.parts[i] ?? 0) - (a.parts[i] ?? 0);
      if (diff) return diff;
    }
    return b.parts.length - a.parts.length;
  });
  if (!candidates.length) throw new Error("No versioned Sol model is available from openai-codex in Pi.");
  return candidates[0]!.id;
}

export function usesSolDefault(savedProvider?: string, savedModel?: string): boolean {
  return savedProvider === provider && !!savedModel && version.test(savedModel);
}

/** Resolve once per compilation, so resumed scopes use the exact same version and provenance. */
export async function compilerSolDefault(root: string): Promise<string | undefined> {
  const settings = SettingsManager.create(root, getAgentDir(), { projectTrusted: false });
  if (!usesSolDefault(settings.getDefaultProvider(), settings.getDefaultModel())) return undefined;
  const runtime = await ModelRuntime.create({ refreshOnCreate: false });
  return `${provider}/${latestSolId(await runtime.getAvailable(provider))}`;
}
