import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, parseBaseUrl, parseConfig, parsePresets, parseTokenCount, saveConfig, validLimits } from "../src/config.ts";

test("token counts accept decimal units and preserve plain integer meaning", () => {
  for (const [input, expected] of [[" 1.05m ", 1_050_000], ["1.5K", 1_500], ["1.001k", 1_001], ["256", 256], ["1048576", 1_048_576]] as const) {
    assert.equal(parseTokenCount(input), expected);
  }
  for (const invalid of ["0", "-100", "1e6", "2.5", "2.0001k", "9007199254740992"]) {
    assert.equal(parseTokenCount(invalid), undefined, invalid);
  }
  assert.equal(validLimits(100, 101), false);
  assert.equal(validLimits(100, 100), true);
});

test("base URL validation rejects credential-bearing URLs and query/fragment components", () => {
  assert.equal(parseBaseUrl("http://localhost:11434/v1/"), "http://localhost:11434/v1");
  for (const url of ["ftp://example.net/v1", "https://example.net/v1?key=secret", "https://user@host/v1", "https://example.net/#abc"]) {
    assert.throws(() => parseBaseUrl(url));
  }
});

test("invalid presets fail fast instead of using guessed limits", () => {
  assert.throws(() => parsePresets({ model: "not-qualified" }), /provider\/modelId/);
  assert.throws(() => parsePresets({ model: { contextWindow: 100, maxTokens: 101 } }), /output cannot exceed context/);
});

test("old env-based providers retain their models but require explicitly entering a key", () => {
  const model = { id: "model", contextWindow: 1000, maxTokens: 100, reasoning: false, input: ["text"] };
  const base = { baseUrl: "https://example.net/v1", api: "openai-completions", models: [model] };
  const config = parseConfig({ version: 1, presets: {}, providers: [
    { ...base, id: "wb-env", keyEnv: "OLD_KEY" },
    { ...base, id: "wb-local", keyEnv: null },
  ] });
  assert.equal(config.version, 3);
  assert.equal(config.language, "en");
  assert.equal(config.vault, null);
  assert.equal(config.providers[0].auth, "missing");
  assert.equal(config.providers[1].auth, null);
  assert.equal(config.providers[0].models[0].id, model.id);
  assert(!JSON.stringify(config).includes("OLD_KEY"));
});

test("save atomically replaces the config and rejects stale or malformed configuration", () => {
  const dir = mkdtempSync(join(tmpdir(), "workbench-test-"));
  const path = join(dir, "config.json");
  try {
    const { source, config } = loadConfig(path);
    assert.equal(source, null);
    config.presets = { fast: "original/model-v2" };
    const saved = saveConfig(path, config, source);
    assert.deepEqual(loadConfig(path).config, config);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.throws(() => saveConfig(path, config, source), /Another session changed/);
    assert.equal(readFileSync(path, "utf8"), saved);
    writeFileSync(path, "{bad");
    assert.throws(() => loadConfig(path), /Invalid JSON/);
    assert.deepEqual(readdirSync(dir), ["config.json"]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("validates unprefixed endpoints, advanced options, and duplicate IDs", () => {
  const model = { id: "m", contextWindow: 1000, maxTokens: 100, input: ["text"], reasoning: false, cost: { input: 1, output: 2 } };
  const endpoint = { id: "gateway", api: "openai-completions", baseUrl: "https://example.net/v1", auth: null, models: [model],
    headers: { "X-Title": "Example" }, modelsPath: "/api/tags", compat: { supportsStore: false, maxTokensField: "max_tokens" } };
  const config = { version: 3, vault: null, presets: {}, providers: [endpoint] };
  const parsed = parseConfig(config).providers[0];
  assert.equal(parsed.id, "gateway");
  assert.deepEqual(parsed.models[0].cost, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(parsed.headers, endpoint.headers);
  assert.deepEqual(parsed.compat, endpoint.compat);
  assert.throws(() => parseConfig({ ...config, providers: [endpoint, endpoint] }), /Endpoint IDs must be unique/);
  assert.throws(() => parseConfig({ ...config, providers: [{ ...endpoint, models: [model, model] }] }), /model IDs must be unique/);
  assert.throws(() => parseConfig({ ...config, language: "nope" }), /Language must be/);
  assert.throws(() => parseConfig({ ...config, version: 4 }), /Unsupported config version/);
  for (const invalid of [
    { modelsPath: "//unrelated.example/models" }, { modelsPath: "/models?key=no" },
    { anthropicAuth: "bearer" }, { compat: { supportsStore: "no" } },
    { headers: { Authorization: "sensitive" } }, { headers: { Host: "elsewhere.example" } },
    { headers: { "X-Title": "bad\r\nheader" } }, { headers: { "X-Title": "one", "x-title": "two" } },
    { models: [{ ...model, cost: { input: -1, output: 2 } }] },
  ]) assert.throws(() => parseConfig({ ...config, providers: [{ ...endpoint, ...invalid }] }));
});
