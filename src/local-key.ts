import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { t } from "./i18n.ts";
import { windowsKey } from "./windows-key.ts";

const KEY_BYTES = 32;
const WINDOWS = process.platform === "win32";
const WINDOWS_MAGIC = Buffer.from("PI-MODEL-SETUP-DPAPI-1\n");

function invalidKey() {
  return new Error(t("vault.key is not a valid local key file", "vault.key 不是有效的本地密钥文件"));
}

function readKey(path: string): Buffer | undefined {
  let fd: number;
  let before: ReturnType<typeof lstatSync> | undefined;
  try {
    if (WINDOWS) {
      before = lstatSync(path);
      if (!before.isFile()) throw invalidKey();
    }
    fd = openSync(path, WINDOWS ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(t("Cannot read vault.key: check permissions and do not use symbolic links", "无法读取 vault.key：请检查文件权限，不要使用符号链接"));
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || (process.getuid && stats.uid !== process.getuid())) throw invalidKey();
    if (before && (before.dev !== stats.dev || before.ino !== stats.ino)) throw invalidKey();
    if (!WINDOWS && (stats.mode & 0o7177) !== 0) throw new Error(t("vault.key permissions are too broad; set them to 0600", "vault.key 权限过宽，请设为 0600"));
    if (WINDOWS ? stats.size <= WINDOWS_MAGIC.length || stats.size > 4096 : stats.size !== KEY_BYTES) throw invalidKey();
    const data = Buffer.alloc(stats.size);
    try {
      if (readSync(fd, data, 0, data.length, 0) !== data.length) throw invalidKey();
      if (!WINDOWS) return Buffer.from(data);
      if (!data.subarray(0, WINDOWS_MAGIC.length).equals(WINDOWS_MAGIC)) throw invalidKey();
      const key = windowsKey("Unprotect", data.subarray(WINDOWS_MAGIC.length));
      if (key.length === KEY_BYTES) return key;
      key.fill(0);
      throw invalidKey();
    } finally {
      data.fill(0);
    }
  } finally {
    closeSync(fd);
  }
}

export function loadLocalKey(path: string): Buffer {
  const key = readKey(path);
  if (!key) throw new Error(t("Missing vault.key. Restore it from backup; existing keys will not be overwritten.", "缺少 vault.key，请从备份恢复；不会自动覆盖已有凭据"));
  return key;
}

export function ensureLocalKey(path: string): Buffer {
  const existing = readKey(path);
  if (existing) return existing;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const key = randomBytes(KEY_BYTES);
  try {
    const data = WINDOWS ? Buffer.concat([WINDOWS_MAGIC, windowsKey("Protect", key)]) : key;
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      // Publish only a complete file; a concurrent initializer never overwrites it.
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    key.fill(0);
    rmSync(temporary, { force: true });
  }
  return loadLocalKey(path);
}
