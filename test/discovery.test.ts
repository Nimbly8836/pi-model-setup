import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import test, { type TestContext } from "node:test";
import { fetchModelList } from "../src/discovery.ts";

async function serve(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

test("Responses discovery uses /models and Bearer auth, sanitizes metadata and deduplicates IDs", async (t) => {
  const baseUrl = await serve(t, (req, res) => {
    assert.equal(req.url, "/gateway/v1/models");
    assert.equal(req.headers.authorization, "Bearer fixture-key");
    res.end(JSON.stringify({ data: [
      { id: "bare" },
      { id: "vendor/vision", context_length: 256000, top_provider: { max_completion_tokens: 12000 },
        architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] }, reasoning: true },
      { id: "bare", context_window: 3 }, { id: "bad\u001b[1m" }, { id: "not chat", type: "embedding" },
      { id: "embed", type: "embedding" }, { id: "image-only", output_modalities: ["image"] },
    ] }));
  });
  const models = await fetchModelList({ baseUrl: `${baseUrl}/gateway/v1`, api: "openai-responses" }, "fixture-key");
  assert.deepEqual(models.map(({ id }) => id), ["bare", "vendor/vision"]);
  assert.equal(models[0].contextWindow, undefined);
  assert.deepEqual(models[1], { id: "vendor/vision", name: undefined, contextWindow: 256000, maxTokens: 12000,
    reasoning: true, input: ["text", "image"] });
});

test("Anthropic /v1/models pagination and metadata; refuses redirects without sending keys to a new endpoint", async (t) => {
  const paths: (string | undefined)[] = [];
  const origin = await serve(t, (req, res) => {
    paths.push(req.url);
    assert.equal(req.headers["x-api-key"], "fixture-key");
    assert.equal(req.headers["anthropic-version"], "2023-06-01");
    if (req.url === "/redirect/v1/models") {
      res.writeHead(302, { Location: "/must-not-follow" }).end();
    } else if (req.url === "/v1/models") {
      res.end(JSON.stringify({ has_more: true, last_id: "first", data: [{ id: "first", max_input_tokens: 100000, max_tokens: 8000,
        capabilities: { image_input: { supported: true }, thinking: { supported: false } } }] }));
    } else if (req.url === "/v1/models?after_id=first") {
      res.end(JSON.stringify({ has_more: false, data: [{ id: "second" }] }));
    } else {
      res.writeHead(500).end();
    }
  });
  const items = await fetchModelList({ baseUrl: origin, api: "anthropic-messages" }, "fixture-key");
  assert.deepEqual(items.map(({ id }) => id), ["first", "second"]);
  assert.equal(items[0].contextWindow, 100000);
  assert.equal(items[0].maxTokens, 8000);
  assert.equal(items[0].reasoning, false);
  assert.deepEqual(items[0].input, ["text", "image"]);
  await assert.rejects(fetchModelList({ baseUrl: `${origin}/redirect/v1`, api: "anthropic-messages" }, "fixture-key"), /API key was not forwarded/);
  assert.deepEqual(paths, ["/v1/models", "/v1/models?after_id=first", "/redirect/v1/models"]);
});

test("aborting discovery releases the pending fetch", async (t) => {
  const origin = await serve(t, (_req, res) => { res.writeHead(200).flushHeaders(); });
  const controller = new AbortController();
  const request = fetchModelList({ baseUrl: `${origin}/v1`, api: "openai-completions" }, undefined, controller.signal);
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
});

test("discovery errors report status and reject malformed, oversized, or empty responses", async (t) => {
  const baseUrl = await serve(t, (req, res) => {
    const segment = req.url?.split("/")[1] ?? "";
    if (/^\d+$/.test(segment)) {
      res.writeHead(Number(segment)).end();
      return;
    }
    res.end(({ malformed: "{", missing: "{}", oversized: " ".repeat(4 * 1024 * 1024 + 1) } as Record<string, string>)[segment]);
  });
  const cases: [string, RegExp][] = [
    ["401", /401.*check the API key/], ["403", /403.*permissions/], ["404", /404.*\/v1/], ["500", /HTTP 500/],
    ["malformed", /not valid JSON/], ["missing", /missing a data or models array/], ["oversized", /too large/], ["204", /empty/],
  ];
  for (const [segment, message] of cases) {
    await assert.rejects(fetchModelList({ baseUrl: `${baseUrl}/${segment}`, api: "openai-completions" }, undefined), message);
  }
});

test("discovery bounds pagination and rejects missing or repeated cursors", async (t) => {
  let pages = 0;
  const baseUrl = await serve(t, (req, res) => {
    if (req.url?.startsWith("/missing/")) res.end(JSON.stringify({ data: [], has_more: true }));
    else if (req.url?.startsWith("/repeat/")) res.end(JSON.stringify({ data: [{ id: "first" }], has_more: true }));
    else if (req.url?.startsWith("/many/")) res.end(JSON.stringify({ data: Array.from({ length: 10001 }, (_, i) => ({ id: `m${i}` })) }));
    else res.end(JSON.stringify({ data: [{ id: `model-${++pages}` }], has_more: true }));
  });
  for (const suffix of ["missing", "repeat"]) {
    await assert.rejects(fetchModelList({ baseUrl: `${baseUrl}/${suffix}`, api: "openai-completions" }, undefined), /invalid pagination cursor/);
  }
  await assert.rejects(fetchModelList({ baseUrl: `${baseUrl}/many`, api: "openai-completions" }, undefined), /too many models/);
  await assert.rejects(fetchModelList({ baseUrl, api: "openai-completions" }, undefined), /too many pages/);
  assert.equal(pages, 25);
});

test("alternative listing shapes and same-host paths support explicit Anthropic Bearer auth", async (t) => {
  const baseUrl = await serve(t, (req, res) => {
    if (req.url === "/api/tags") {
      assert.equal(req.headers.authorization, "Bearer fixture-key");
      assert.equal(req.headers["x-api-key"], undefined);
      assert.equal(req.headers["x-title"], "Example");
      res.end(JSON.stringify({ models: [{ model: "m:latest" }, { name: "embedding", type: "embedding" }] }));
      return;
    }
    assert.equal(req.url, "/proxy/v1/models");
    res.end(JSON.stringify([{ id: "plain", contextWindow: 2, maxTokens: 10 }, { id: "sound", input: ["audio"] }]));
  });
  const endpoint = { baseUrl: `${baseUrl}/proxy/v1`, api: "anthropic-messages" as const };
  const [model] = await fetchModelList({ ...endpoint, anthropicAuth: "bearer", modelsPath: "/api/tags", headers: { "X-Title": "Example" } }, "fixture-key");
  assert.equal(model.id, "m:latest");
  const plain = await fetchModelList(endpoint, undefined);
  assert.deepEqual(plain.map(({ id, contextWindow, maxTokens }) => [id, contextWindow, maxTokens]), [["plain", undefined, undefined]]);
});

test("discovery reports timeouts in the active language", async () => {
  const controller = new AbortController();
  controller.abort(new DOMException("native message", "TimeoutError"));
  await assert.rejects(fetchModelList({ baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions" }, undefined, controller.signal), /Model list request timed out/);
});
