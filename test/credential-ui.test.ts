import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Endpoint } from "../src/config.ts";
import { editCredential } from "../src/credential-ui.ts";
import { VaultSession } from "../src/vault.ts";

const target = { id: "gateway", api: "openai-completions", baseUrl: "https://gateway.example/v1" } as const;
const auth = { nonce: "unused", tag: "unused", ciphertext: "unused" };
const current: Endpoint = { ...target, models: [], auth };
const vault = () => ({ session: new VaultSession(), keyPath: "unused" });

function mockUi(choice: string, confirmed: boolean) {
  const options: string[] = [];
  const confirmations: string[] = [];
  const notices: string[] = [];
  const ctx = {
    mode: "rpc",
    ui: {
      select(_title: string, entries: string[]) { options.push(...entries); return entries.find((entry) => entry.startsWith(choice)); },
      confirm(title: string) { confirmations.push(title); return confirmed; },
      notify(message: string) { notices.push(message); },
    },
  } as unknown as ExtensionCommandContext;
  return { ctx, options, confirmations, notices };
}

test("changing the URL or protocol cannot reuse the existing API key", async () => {
  for (const changed of [{ ...target, baseUrl: "https://other.example/v1" }, { ...target, api: "openai-responses" as const }]) {
    const ui = mockUi("Keep", false);
    assert.equal(await editCredential(ui.ctx, vault(), null, changed, current), undefined);
    assert(!ui.options.some((option) => option.includes("Keep saved API key")));
  }
  const ui = mockUi("Keep", false);
  assert.equal((await editCredential(ui.ctx, vault(), null, target, current))?.auth, auth);
});

test("removing a saved key requires confirmation, unlike a missing legacy key", async () => {
  const cancel = mockUi("No authentication", false);
  assert.equal(await editCredential(cancel.ctx, vault(), null, target, current), undefined);
  assert.deepEqual(cancel.confirmations, ["Remove API key?"]);
  const remove = mockUi("No authentication", true);
  assert.equal((await editCredential(remove.ctx, vault(), null, target, current))?.auth, null);
  const missing = mockUi("No authentication", false);
  assert.equal((await editCredential(missing.ctx, vault(), null, target, { ...current, auth: "missing" }))?.auth, null);
  assert.deepEqual(missing.confirmations, []);
});

test("remote HTTP warns and accepting does not allow RPC to capture secrets", async () => {
  const remote = { ...target, baseUrl: "http://gateway.example/v1" };
  const decline = mockUi("Enter API key", false);
  assert.equal(await editCredential(decline.ctx, vault(), null, remote), undefined);
  assert.deepEqual(decline.confirmations, ["Use unencrypted HTTP?"]);
  assert.deepEqual(decline.notices, []);
  const accept = mockUi("Enter API key", true);
  assert.equal(await editCredential(accept.ctx, vault(), null, remote), undefined);
  assert.match(accept.notices[0], /not through RPC or chat/);
  const loopback = mockUi("Enter API key", false);
  await editCredential(loopback.ctx, vault(), null, { ...target, baseUrl: "http://127.0.0.2/v1" });
  assert.deepEqual(loopback.confirmations, []);
});
