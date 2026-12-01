import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import modelSetup from "../src/index.ts";
import { VaultSession } from "../src/vault.ts";

test("a parent can send another authenticated request after a child sharing its runtime shuts down", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-model-setup-sdk-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const data = join(dir, "model-workbench");
  mkdirSync(data);
  const keyPath = join(data, "vault.key");
  const path = join(data, "config.json");
  const vault = new VaultSession();
  const header = vault.initializeLocal(keyPath);
  const endpoint = { id: "gateway", api: "openai-responses", baseUrl: "http://127.0.0.1:9/v1",
    models: [{ id: "fixture", name: "Fixture", contextWindow: 32768, maxTokens: 1000, input: ["text"], reasoning: false }] };
  const fakeKey = "fixture-only";
  const sealed = vault.encrypt(header, endpoint, fakeKey);
  const config = { version: 3, vault: header, presets: {}, providers: [{ ...endpoint, auth: sealed }] };
  writeFileSync(path, JSON.stringify(config));
  vault.lock();

  const runtime = await ModelRuntime.create({ modelsPath: null, authPath: join(dir, "auth.json"), refreshOnCreate: false });
  async function open() {
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [modelSetup] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, resourceLoader,
      sessionManager: SessionManager.inMemory(dir), modelRuntime: runtime, noTools: "all" });
    await session.bindExtensions({});
    return session;
  }
  const parent = await open();
  t.after(() => parent.dispose());
  const model = runtime.getModel(endpoint.id, "fixture");
  assert.ok(model);
  async function request() {
    const response = await parent.modelRuntime.completeSimple(model!, { messages: [] }, { maxRetries: 0,
      fetch: async (_url, init) => {
        const authorized = new Headers(init?.headers).get("authorization") === `Bearer ${fakeKey}`;
        return Response.json({ error: { message: authorized ? "fixture-auth-confirmed" : "wrong-auth" } }, { status: 401 });
      } });
    return response.errorMessage ?? "";
  }
  assert.match(await request(), /fixture-auth-confirmed/);
  const original = runtime.getRegisteredNativeProvider(endpoint.id);
  const child = await open();
  try {
    assert.notEqual(runtime.getRegisteredNativeProvider(endpoint.id), original);
    assert.match(await request(), /fixture-auth-confirmed/);
    await child.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    child.dispose();
  }
  assert.ok(runtime.getProvider(endpoint.id));
  assert.match(await request(), /fixture-auth-confirmed/);
  writeFileSync(path, JSON.stringify({ ...config, providers: [] }));
  assert.equal(await runtime.getAuth(endpoint.id), undefined, "do not revive a removed endpoint");
  writeFileSync(path, JSON.stringify(config));
  rmSync(keyPath);
  assert.equal(await runtime.getAuth(endpoint.id), undefined, "no cached shutdown key or fallback credential");
  assert.equal(existsSync(keyPath), false, "never replace a missing key");
});
