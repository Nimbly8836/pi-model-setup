import assert from "node:assert/strict";
import test from "node:test";
import { createPresetResolver, matchPreset, type CatalogEntry } from "../src/presets.ts";

const catalog: CatalogEntry[] = [
  { id: "model-v2", provider: "original", name: "Model V2", contextWindow: 1_048_576, maxTokens: 65_536, reasoning: true, input: ["text", "image"] },
  { id: "model-v2", provider: "reseller", contextWindow: 262_144, maxTokens: 16_384, reasoning: false, input: ["text"] },
  { id: "model-v2", provider: "wb-other", contextWindow: 500_000, maxTokens: 32_000, reasoning: false, input: ["text"] },
  { id: "vendor/name", provider: "reseller", contextWindow: 131_072, maxTokens: 8_192, reasoning: false, input: ["text"] },
];

test("unrecognized aliases are not guessed from prefixes or similar spellings", () => {
  assert.equal(matchPreset("model", "wb-test", {}, catalog).kind, "missing");
  assert.equal(matchPreset("model-v2-fast", "wb-test", {}, catalog).kind, "missing");
  assert.equal(matchPreset("vendor/name", "wb-test", {}, catalog).kind, "one");
  assert.equal(matchPreset("reseller/vendor/name", "wb-test", {}, catalog).kind, "one");
});

test("same ID with different capabilities requires a source choice; saved workbench models are excluded", () => {
  const match = matchPreset("model-v2", "my-gateway", {}, catalog, ["wb-other"]);
  assert.equal(match.kind, "ambiguous");
  if (match.kind !== "ambiguous") return;
  assert.deepEqual(match.options.map(({ source }) => source), ["original/model-v2", "reseller/model-v2"]);
  assert.equal(matchPreset("model-v2", "wb-test", {}, [catalog[0], { ...catalog[0], provider: "mirror" }]).kind, "one");
});

test("recognized channel and thinking aliases use verified base IDs and prefer the original catalog", () => {
  const models: CatalogEntry[] = [
    { ...catalog[0], provider: "google", id: "gemini-4-argon", name: "Gemini 4 Argon" },
    { ...catalog[1], provider: "middleman", id: "gemini-4-argon", name: "Gemini 4 Argon" },
    { ...catalog[0], provider: "anthropic", id: "claude-sonnet-5-5" },
    { ...catalog[1], provider: "openai", id: "gpt-6.1-terra" },
    { ...catalog[0], provider: "openai-codex", id: "gpt-6.1-terra" },
  ];
  const resolve = createPresetResolver("wb-test", {}, models);
  const gemini = resolve("agy/gemini-4-argon-high");
  assert.equal(gemini.kind === "one" && gemini.option.source, "别名参考 google/gemini-4-argon");
  const claude = resolve("agy/claude-sonnet-5-5-low");
  assert.equal(claude.kind === "one" && claude.option.source, "别名参考 anthropic/claude-sonnet-5-5");
  const gpt = resolve("gpt-6.1-terra");
  assert.equal(gpt.kind === "one" && gpt.option.preset.contextWindow, catalog[1].contextWindow);
  assert.equal(resolve("openai-codex/gpt-6.1-terra").kind, "one");
  assert.equal(resolve("agy/default").kind, "missing");
  assert.equal(resolve("agy/gemini-4-argon-experimental").kind, "missing");
  assert.equal(resolve("gemini-4-carbon").kind, "missing");
  assert.equal(resolve("custom-alias", "Gemini 4 Argon").kind, "ambiguous");
  const display = createPresetResolver("wb-test", {}, [models[0]])("custom-alias", "  Gemini  4 Argon  ");
  assert.equal(display.kind === "one" && display.option.source, "名称参考 google/gemini-4-argon");
});

test("provider-scoped presets beat global aliases; an unresolved reference does not guess", () => {
  const presets = {
    fast: "original/model-v2",
    "wb-test/fast": { contextWindow: 100_000, maxTokens: 10_000, input: ["text" as const], reasoning: false },
  };
  const local = matchPreset("fast", "wb-test", presets, catalog);
  assert.equal(local.kind === "one" && local.option.preset.contextWindow, 100_000);
  const global = matchPreset("fast", "wb-any", presets, catalog);
  assert.equal(global.kind === "one" && global.option.preset.contextWindow, 1_048_576);
  assert.deepEqual(matchPreset("model-v2", "wb-any", { "model-v2": "oops/missing" }, catalog), {
    kind: "missing", reference: "oops/missing",
  });
});
