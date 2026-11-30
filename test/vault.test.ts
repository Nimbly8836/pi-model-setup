import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureLocalKey, loadLocalKey } from "../src/local-key.ts";
import { parseVault, parseSealed, validApiKey, VaultSession } from "../src/vault.ts";

const apiKey = "$!example-test-key";
const scope = { id: "wb-test", baseUrl: "https://proxy.example/v1", api: "openai-responses" };

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "workbench-vault-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("local vault can reopen without user input and rejects tampering or use under a different endpoint", (t) => {
  const path = join(tempDir(t), "vault.key");
  const writer = new VaultSession();
  const header = writer.initializeLocal(path);
  const sealed = parseSealed(writer.encrypt(header, scope, apiKey));
  assert(!JSON.stringify({ header, sealed }).includes(apiKey));
  assert.notEqual(writer.encrypt(header, scope, apiKey).nonce, sealed.nonce);
  writer.lock();
  assert.equal(writer.decrypt(header, scope, sealed), undefined);
  const reader = new VaultSession();
  reader.unlockLocal(header, path);
  assert.equal(reader.decrypt(header, scope, sealed), apiKey);

  const bytes = Buffer.from(sealed.ciphertext, "base64url");
  bytes[0] ^= 1;
  assert.equal(reader.decrypt(header, scope, { ...sealed, ciphertext: bytes.toString("base64url") }), undefined);
  assert.equal(reader.decrypt(header, { ...scope, baseUrl: "https://other.example/v1" }, sealed), undefined);
  assert.equal(reader.decrypt(header, { ...scope, api: "openai-completions" }, sealed), undefined);
  assert.equal(reader.decrypt(header, { ...scope, id: "wb-other" }, sealed), undefined);
  reader.lock();
  const wrongPath = join(tempDir(t), "vault.key");
  ensureLocalKey(wrongPath).fill(0);
  assert.throws(() => reader.unlockLocal(header, wrongPath), /does not match/);
  rmSync(path);
  assert.throws(() => reader.unlockLocal(header, path), /Missing vault.key/);
  assert.equal(existsSync(path), false);
});

test("local key is stable, owner-only, and is not read from symbolic links", (t) => {
  const directory = tempDir(t);
  const path = join(directory, "vault.key");
  const first = ensureLocalKey(path);
  assert.equal(first.length, 32);
  assert.deepEqual(ensureLocalKey(path), first);
  if (process.platform === "win32") {
    const blob = readFileSync(path);
    const magic = Buffer.from("PI-MODEL-SETUP-DPAPI-1\n");
    assert.deepEqual(blob.subarray(0, magic.length), magic);
    assert(!blob.includes(first));
  } else {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const link = join(directory, "link.key");
    symlinkSync(path, link);
    assert.throws(() => loadLocalKey(link), /symbolic links/);
    chmodSync(path, 0o644);
    assert.throws(() => ensureLocalKey(path), /permissions are too broad/);
    chmodSync(path, 0o600);
  }
  writeFileSync(path, "truncated");
  assert.throws(() => loadLocalKey(path), /not a valid/);
});

test("credential validation rejects whitespace and malformed ciphertext", () => {
  assert.equal(validApiKey("secret\n"), false);
  assert.equal(validApiKey("a b"), false);
  assert.equal(validApiKey("$!secret"), true);
  assert.throws(() => parseSealed({ nonce: "not a nonce", tag: "x", ciphertext: "x" }));
  assert.throws(() => parseVault({ mode: "bogus" }), /Invalid vault format/);
});
