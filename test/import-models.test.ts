import assert from "node:assert/strict";
import test from "node:test";
import type { Endpoint, SavedModel } from "../src/config.ts";
import { sourceLabel, withLanguage } from "../src/i18n.ts";
import { prepareImports } from "../src/import-models.ts";
import type { CatalogEntry } from "../src/presets.ts";

const limits = { contextWindow: 262144, maxTokens: 8192, input: ["text", "image"] as ("text" | "image")[], reasoning: true };
const stored: SavedModel = { ...limits, id: "already", name: "Custom" };
const endpoint: Endpoint = { id: "wb-gateway", api: "openai-responses", baseUrl: "https://example.test/v1", auth: null, models: [stored] };
const upstream = [
  { id: "already", contextWindow: 99, maxTokens: 8 },
  { id: "official", contextWindow: 131072 },
  { id: "private", contextWindow: 1048576, maxTokens: 32768, name: "Private" },
  { id: "incomplete" },
  { id: "alias", maxTokens: 24576 },
];
const catalog: CatalogEntry[] = [
  { provider: "public", id: "official", ...limits },
];

test("bulk configuration preserves existing models and combines upstream limits with explicit or exact presets", () => {
  const entries = prepareImports(endpoint, {
    alias: "public/official",
    "wb-gateway/alias": { ...limits, contextWindow: 100000, maxTokens: 4000 },
  }, [...upstream, upstream[1]], catalog);
  assert.deepEqual(entries.map(({ id, kind }) => [id, kind]), [
    ["alias", "ready"], ["incomplete", "review"], ["official", "ready"], ["private", "ready"],
  ]);
  const [alias, , official, privateModel] = entries;
  assert(alias.kind === "ready" && official.kind === "ready" && privateModel.kind === "ready");
  assert.equal(alias.model.maxTokens, 4000);
  assert.equal(official.model.contextWindow, 131072);
  assert.equal(official.model.maxTokens, 8192);
  assert.equal(official.model.reasoning, true);
  assert.equal(privateModel.model.contextWindow, 1048576);
  assert.deepEqual(privateModel.model.input, ["text"]);
  assert.equal(endpoint.models[0], stored);
  assert.equal(official.model.presetSource, "upstream-model-list + public/official");
  assert.equal(withLanguage("en", () => sourceLabel(official.model.presetSource!)), "Upstream model list + public/official");
  assert.equal(withLanguage("zh-CN", () => sourceLabel(official.model.presetSource!)), "上游模型列表 + public/official");
  assert.equal(sourceLabel("上游模型列表"), "Upstream model list");
});

test("ambiguous and incompatible limits need review instead of silently inventing values", () => {
  const results = prepareImports(endpoint, { broken: "elsewhere/no" },
    [{ id: "official" }, { id: "broken", ...limits }],
    [...catalog, { ...catalog[0], provider: "different", contextWindow: 65536 }]);
  assert.deepEqual(results.map((row) => row.kind), ["review", "review"]);
  const conflict = prepareImports(endpoint, {}, [{ id: "official", contextWindow: 4096 }], catalog)[0];
  assert(conflict.kind === "review");
  assert.equal(conflict.draft.contextWindow, 4096);
});
