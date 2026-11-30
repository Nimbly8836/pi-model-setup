import { validLimits, type Config, type Endpoint, type SavedModel } from "./config.ts";
import type { DiscoveredModel } from "./discovery.ts";
import { t, UPSTREAM_SOURCE } from "./i18n.ts";
import { createPresetResolver, type CatalogEntry } from "./presets.ts";

export type ModelDraft = Omit<SavedModel, "contextWindow" | "maxTokens"> & Partial<Pick<SavedModel, "contextWindow" | "maxTokens">>;
export type ImportCandidate =
  | { kind: "ready"; id: string; model: SavedModel }
  | { kind: "review"; id: string; draft: ModelDraft; reason: string };

export function prepareImports(
  endpoint: Endpoint, presets: Config["presets"], discovered: readonly DiscoveredModel[], catalog: readonly CatalogEntry[], managed?: readonly string[],
): ImportCandidate[] {
  const existing = new Set(endpoint.models.map(({ id }) => id));
  const resolve = createPresetResolver(endpoint.id, presets, catalog, managed);
  const candidates: ImportCandidate[] = [];
  for (const row of discovered) {
    if (existing.has(row.id)) continue;
    existing.add(row.id);
    const scoped = `${endpoint.id}/${row.id}`;
    const key = Object.hasOwn(presets, scoped) ? scoped : row.id;
    const explicit = Object.hasOwn(presets, key);
    const match = resolve(row.id, row.name);
    const option = match.kind === "one" ? match.option : undefined;
    const fallback = option?.preset;
    const local = explicit && fallback;
    const fields = local ? fallback : row;
    const contextWindow = fields.contextWindow ?? fallback?.contextWindow;
    const maxTokens = fields.maxTokens ?? fallback?.maxTokens;
    const fromUpstream = !local && (row.contextWindow !== undefined || row.maxTokens !== undefined);
    const fromCatalog = option && (local || row.contextWindow === undefined || row.maxTokens === undefined
      || row.reasoning === undefined || row.input === undefined);
    const sources = [fromUpstream ? UPSTREAM_SOURCE : undefined, fromCatalog ? option?.source : undefined].filter(Boolean);
    const draft: ModelDraft = {
      id: row.id, name: fields.name ?? fallback?.name ?? row.id, contextWindow, maxTokens,
      reasoning: fields.reasoning ?? fallback?.reasoning ?? false,
      input: fields.input ?? fallback?.input ?? ["text"],
      ...(sources.length ? { presetSource: sources.join(" + ") } : {}),
    };
    if ((!explicit || option) && contextWindow !== undefined && maxTokens !== undefined && validLimits(contextWindow, maxTokens)) {
      candidates.push({ kind: "ready", id: row.id, model: { ...draft, contextWindow, maxTokens } });
    } else {
      let reason = t("Missing context or output limit", "缺少上下文或输出上限");
      if (match.kind === "ambiguous") reason = t("Pi catalog entries disagree", "Pi 目录有多个不同参数");
      else if (explicit && !option) reason = t("Preset target missing from the catalog", "本地预设没有找到目录模型");
      else if (contextWindow !== undefined && maxTokens !== undefined) reason = t("Context and output limits conflict", "上下文与输出上限冲突");
      candidates.push({ kind: "review", id: row.id, draft, reason });
    }
  }
  return candidates.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}
