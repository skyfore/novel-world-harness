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

export function usesSolOverride(model: string, defaultProvider?: string): boolean {
  const separator = model.indexOf("/");
  return separator < 0 ? usesSolDefault(defaultProvider, model)
    : usesSolDefault(model.slice(0, separator), model.slice(separator + 1));
}

/** Pi skips its persisted catalog when refreshOnCreate is false. Restore only
 * the selected provider. The doctor command can explicitly fetch a new copy. */
export async function loadSolCatalog(runtime: Pick<ModelRuntime, "refresh">, mode: "local" | "online" = "local"): Promise<void> {
  const online = mode === "online";
  if (online && process.env.PI_OFFLINE !== undefined) throw new Error("PI_OFFLINE prevents a Sol catalog refresh.");
  const { errors, aborted } = await runtime.refresh({
    providers: [provider], allowNetwork: online,
    ...(online ? { force: true, signal: AbortSignal.timeout(20_000) } : {}),
  });
  if (aborted || errors.size) throw new Error(`Could not load the ${mode} Pi catalog for ${provider}.`);
}

/** Resolve once per compilation, so resumed scopes use the exact same version and provenance. */
export async function compilerSolDefault(root: string): Promise<string | undefined> {
  const settings = SettingsManager.create(root, getAgentDir(), { projectTrusted: false });
  if (!usesSolDefault(settings.getDefaultProvider(), settings.getDefaultModel())) return undefined;
  const runtime = await ModelRuntime.create({ refreshOnCreate: false });
  try {
    await loadSolCatalog(runtime);
    return `${provider}/${latestSolId(await runtime.getAvailable(provider))}`;
  } finally {
    await runtime.dispose();
  }
}
