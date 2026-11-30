import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
import modelSetup from "../src/index.ts";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-model-setup-test-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const configDir = join(dir, "model-workbench");
  mkdirSync(configDir);
  const path = join(configDir, "config.json");
  const config = { version: 3, vault: null, presets: {}, providers: [] as unknown[] };
  const registered = new Map<string, Provider>();
  const removed: string[] = [];
  const notices: string[] = [];
  type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
  let command: Command | undefined;
  const pi = {
    on() {},
    registerCommand(_name: string, value: Command) { command = value; },
    registerProvider(provider: Provider) { registered.set(provider.id, provider); },
    unregisterProvider(id: string) { registered.delete(id); removed.push(id); },
  } as unknown as ExtensionAPI;
  function context(select: () => Promise<undefined> = async () => undefined) {
    return { hasUI: true, mode: "rpc", ui: { select, notify: (message: string) => notices.push(message) },
      modelRegistry: { getProvider: (id: string) => registered.get(id), async refresh() {} },
    } as unknown as ExtensionCommandContext;
  }
  return { dir, path, config, pi, registered, removed, notices, context,
    start() { modelSetup(pi); assert(command); return command.handler; } };
}

const model = { id: "fixture", name: "Fixture", contextWindow: 12000, maxTokens: 1000, input: ["text"], reasoning: false };
const endpoint = { id: "gateway", api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [model], auth: null };

test("startup skips empty and conflicting endpoints; reload unregisters deleted providers", async (t) => {
  const state = setup(t);
  t.mock.method(console, "error", () => {});
  writeFileSync(join(state.dir, "models.json"), JSON.stringify({ providers: { "other-gateway": {} } }));
  const config = { ...state.config, providers: [endpoint, { ...endpoint, id: "openai" },
    { ...endpoint, id: "other-gateway" }, { ...endpoint, id: "empty", models: [] }] };
  writeFileSync(state.path, JSON.stringify(config));
  const handler = state.start();
  assert.deepEqual([...state.registered.keys()], ["gateway"]);
  writeFileSync(state.path, JSON.stringify(state.config));
  await handler("", state.context());
  assert.deepEqual(state.removed, ["gateway"]);
  assert.equal(state.registered.size, 0);
});

test("malformed config is not overwritten, and the command reports the error", async (t) => {
  const state = setup(t);
  const error = t.mock.method(console, "error", () => {});
  writeFileSync(state.path, "{!");
  const handler = state.start();
  assert.equal(error.mock.callCount(), 1);
  await handler("", state.context());
  assert.match(state.notices[0], /Invalid JSON/);
  assert.equal(state.registered.size, 0);
});

test("opening the command twice warns without replacing the first menu", async (t) => {
  const state = setup(t);
  const handler = state.start();
  let release!: () => void;
  let show!: () => void;
  const shown = new Promise<void>((resolve) => { show = resolve; });
  const first = handler("", state.context(() => new Promise<undefined>((resolve) => {
    release = () => resolve(undefined);
    show();
  })));
  await shown;
  await handler("", state.context());
  assert.match(state.notices[0], /already open/);
  release();
  await first;
});
