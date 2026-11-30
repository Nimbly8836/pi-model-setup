import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { ensureLocalKey, loadLocalKey } from "./local-key.ts";
import { t } from "./i18n.ts";

function invalidVault() {
  return new Error(t("Invalid vault format", "凭据保险库格式不正确"));
}

export interface Sealed {
  nonce: string;
  tag: string;
  ciphertext: string;
}

export interface PasswordVaultHeader {
  mode: "password";
  salt: string;
  verifier: Sealed;
}

export interface LocalVaultHeader {
  mode: "local";
  verifier: Sealed;
}

export type VaultHeader = PasswordVaultHeader | LocalVaultHeader;

const VERIFIER = "pi-model-workbench vault v1";
const VERIFY_AAD = "pi-model-workbench/verifier/v1";
const LOCAL_VERIFY_AAD = "pi-model-workbench/verifier/local/v1";
const MAX_SECRET_BYTES = 8192;

export function validApiKey(value: string): boolean {
  return /^[\x21-\x7e]+$/.test(value) && value.length <= MAX_SECRET_BYTES;
}

function decode(raw: unknown, min: number, max = min): Buffer {
  if (typeof raw !== "string" || raw.length > Math.ceil(max * 4 / 3) || !/^[\w-]+$/.test(raw)) {
    throw invalidVault();
  }
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length < min || bytes.length > max || bytes.toString("base64url") !== raw) {
    throw invalidVault();
  }
  return bytes;
}

export function parseSealed(raw: unknown, min = 1, max = MAX_SECRET_BYTES): Sealed {
  if (!raw || typeof raw !== "object" || !("nonce" in raw) || !("tag" in raw) || !("ciphertext" in raw)) {
    throw new Error(t("Invalid encrypted key format", "加密凭据格式不正确"));
  }
  return {
    nonce: decode(raw.nonce, 12).toString("base64url"),
    tag: decode(raw.tag, 16).toString("base64url"),
    ciphertext: decode(raw.ciphertext, min, max).toString("base64url"),
  };
}

export function parseVault(raw: unknown): VaultHeader {
  if (!raw || typeof raw !== "object" || !("verifier" in raw)) throw invalidVault();
  const verifier = parseSealed(raw.verifier, VERIFIER.length, VERIFIER.length);
  const mode = "mode" in raw ? raw.mode : "password";
  if (mode === "local") return { mode, verifier };
  if (mode !== "password" || !("salt" in raw)) throw invalidVault();
  return { mode, salt: decode(raw.salt, 16).toString("base64url"), verifier };
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 1 << 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function seal(value: string, key: Buffer, aad: string): Sealed {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return { nonce: nonce.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ciphertext: ciphertext.toString("base64url") };
}

function unseal(value: Sealed, key: Buffer, aad: string): string {
  const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(value.nonce, "base64url"), { authTagLength: 16 });
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(Buffer.from(value.tag, "base64url"));
  const plaintext = cipher.update(Buffer.from(value.ciphertext, "base64url"));
  try {
    cipher.final(); // GCM is trusted only after the tag has been verified.
    return plaintext.toString("utf8");
  } finally {
    plaintext.fill(0);
  }
}

interface KeyScope {
  id: string;
  baseUrl: string;
  api: string;
}

function scopeAad({ id, baseUrl, api }: KeyScope): string {
  return JSON.stringify(["pi-model-workbench/key/v1", id, baseUrl, api]);
}

export class VaultSession {
  #key?: Buffer;
  #header?: string;

  isUnlocked(header: VaultHeader | null): boolean {
    return header !== null && this.#key !== undefined && this.#header === JSON.stringify(header);
  }

  lock() {
    this.#key?.fill(0);
    this.#key = undefined;
    this.#header = undefined;
  }

  initializeLocal(path: string): LocalVaultHeader {
    const key = ensureLocalKey(path);
    try {
      const header: LocalVaultHeader = { mode: "local", verifier: seal(VERIFIER, key, LOCAL_VERIFY_AAD) };
      this.#use(header, key);
      return header;
    } catch (error) {
      key.fill(0);
      throw error;
    }
  }

  unlockLocal(header: LocalVaultHeader, path: string): void {
    if (this.isUnlocked(header)) return;
    if (!this.#verify(header, loadLocalKey(path), LOCAL_VERIFY_AAD)) {
      throw new Error(t("vault.key does not match the vault. Restore the original key file.", "vault.key 与凭据不匹配，请恢复原来的密钥文件"));
    }
  }

  async unlockPassword(header: PasswordVaultHeader, password: string): Promise<boolean> {
    if (!password || Buffer.byteLength(password) > 1024) return false;
    const key = await derive(password, Buffer.from(header.salt, "base64url"));
    return this.#verify(header, key, VERIFY_AAD);
  }

  #verify(header: VaultHeader, key: Buffer, aad: string): boolean {
    try {
      if (unseal(header.verifier, key, aad) !== VERIFIER) throw new Error("Vault verification failed");
    } catch {
      key.fill(0);
      return false;
    }
    this.#use(header, key);
    return true;
  }

  #use(header: VaultHeader, key: Buffer) {
    this.lock();
    this.#header = JSON.stringify(header);
    this.#key = key;
  }

  encrypt(header: VaultHeader, scope: KeyScope, value: string): Sealed {
    if (!this.isUnlocked(header) || !this.#key) throw new Error(t("Unlock the vault first", "请先解锁凭据保险库"));
    if (!validApiKey(value)) throw new Error(t("API key must be non-empty printable ASCII with no whitespace", "API Key 必须是非空、无空白字符的可打印 ASCII 文本"));
    return seal(value, this.#key, scopeAad(scope));
  }

  decrypt(header: VaultHeader, scope: KeyScope, value: Sealed): string | undefined {
    if (!this.isUnlocked(header) || !this.#key) return;
    try {
      const key = unseal(value, this.#key, scopeAad(scope));
      return validApiKey(key) ? key : undefined;
    } catch {
      return undefined;
    }
  }
}
