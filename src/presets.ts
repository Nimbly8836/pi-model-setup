import { validLimits, type Config, type Preset } from "./config.ts";

export interface CatalogEntry extends Preset {
  id: string;
  provider: string;
}

interface Option {
  source: string;
  preset: Preset;
}

export type PresetMatch =
  | { kind: "missing"; reference?: string }
  | { kind: "one"; option: Option }
  | { kind: "ambiguous"; options: Option[] };

function normalizeName(name: string): string {
  return name.trim().replace(/\s+/gu, " ").toLowerCase();
}

function add(map: Map<string, CatalogEntry[]>, key: string, entry: CatalogEntry) {
  const existing = map.get(key);
  if (existing) existing.push(entry);
  else map.set(key, [entry]);
}

function officialProvider(id: string): string | undefined {
  if (id.startsWith("claude-")) return "anthropic";
  if (id.startsWith("gemini-")) return "google";
  if (/^(gpt-(?!oss-)|chatgpt-|o[1-9](?:-|$))/.test(id)) return "openai";
}

function canonicalAlias(id: string): string | undefined {
  const base = id.startsWith("agy/") ? id.slice(4) : id;
  if (base.includes("/")) return;
  if (/^(?:claude-|gemini-|gpt-oss-)/.test(base)) {
    // These gateway variants select a thinking effort, not a different model generation.
    const target = base.replace(/-(?:none|minimal|low|medium|high|xhigh)$/, "");
    if (target !== id) return target;
  }
}

function optionFor(entry: CatalogEntry, note = ""): Option {
  return {
    source: `${note}${entry.provider}/${entry.id}`,
    preset: {
      name: entry.name, contextWindow: entry.contextWindow, maxTokens: entry.maxTokens,
      reasoning: entry.reasoning, input: entry.input.includes("image") ? ["text", "image"] : ["text"],
    },
  };
}

function agreement(entries: readonly CatalogEntry[], note = ""): PresetMatch {
  const options = entries.map((entry) => optionFor(entry, note));
  if (!options.length) return { kind: "missing" };
  const capabilities = ({ preset: { contextWindow, maxTokens, reasoning, input } }: Option) =>
    JSON.stringify([contextWindow, maxTokens, reasoning, input]);
  return options.every((option) => capabilities(option) === capabilities(options[0]))
    ? { kind: "one", option: options[0] }
    : { kind: "ambiguous", options };
}

export function createPresetResolver(endpoint: string | undefined, presets: Config["presets"], catalog: readonly CatalogEntry[], managed: readonly string[] = []) {
  const excluded = new Set(managed);
  const byId = new Map<string, CatalogEntry[]>();
  const byReference = new Map<string, CatalogEntry[]>();
  const byName = new Map<string, CatalogEntry[]>();
  for (const entry of catalog) {
    if (entry.provider === endpoint || excluded.has(entry.provider) || !entry.input.includes("text")
      || !validLimits(entry.contextWindow, entry.maxTokens)) continue;
    add(byId, entry.id, entry);
    add(byReference, `${entry.provider}/${entry.id}`, entry);
    if (entry.name) add(byName, normalizeName(entry.name), entry);
  }

  function modelId(id: string, alias = false): PresetMatch {
    const entries = byId.get(id) ?? [];
    const note = alias ? "别名参考 " : "";
    const matching = agreement(entries, note);
    if (matching.kind !== "ambiguous") return matching;
    const official = officialProvider(id);
    if (!official) return matching;
    const canonical = agreement(entries.filter(({ provider }) => provider === official), alias ? note : "原厂目录参考 ");
    return canonical.kind === "one" ? canonical : matching;
  }

  return function resolve(id: string, displayName?: string): PresetMatch {
    const scoped = `${endpoint}/${id}`;
    const key = endpoint && Object.hasOwn(presets, scoped) ? scoped : id;
    const local = Object.hasOwn(presets, key) ? presets[key] : undefined;
    if (typeof local === "string") {
      const referenced = agreement(byReference.get(local) ?? []);
      return referenced.kind === "missing" ? { kind: "missing", reference: local } : referenced;
    }
    if (local) return { kind: "one", option: { source: `本地预设 ${key}`, preset: local } };

    const qualified = agreement(byReference.get(id) ?? []);
    if (qualified.kind !== "missing") return qualified;
    const exact = modelId(id);
    if (exact.kind !== "missing") return exact;
    const alias = canonicalAlias(id);
    if (alias) {
      const inferred = modelId(alias, true);
      if (inferred.kind !== "missing") return inferred;
    }
    const name = normalizeName(displayName ?? id);
    return agreement(byName.get(name) ?? [], "名称参考 ");
  };
}

export function matchPreset(
  id: string, endpoint: string | undefined, presets: Config["presets"], catalog: readonly CatalogEntry[], managed?: readonly string[],
): PresetMatch {
  return createPresetResolver(endpoint, presets, catalog, managed)(id);
}
