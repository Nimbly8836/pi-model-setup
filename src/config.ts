import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseEndpointOptions, type EndpointOptions } from "./endpoint-options.ts";
import { DEFAULT_LANGUAGE, t, type Language } from "./i18n.ts";
import { parseSealed, parseVault, type Sealed, type VaultHeader } from "./vault.ts";

export const APIS = ["openai-completions", "openai-responses", "anthropic-messages"] as const;
export const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const MODEL_ID = /^[^\s\p{Cc}]+$/u;

type Input = "text" | "image";
export interface Preset {
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: Input[];
  name?: string;
}

export interface SavedModel extends Preset {
  id: string;
  name: string;
  presetSource?: string;
  cost?: ModelCost;
}

export interface ModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Endpoint extends EndpointOptions {
  id: string;
  api: (typeof APIS)[number];
  baseUrl: string;
  auth: Sealed | "missing" | null;
  models: SavedModel[];
}

export interface Config {
  version: 3;
  language: Language;
  vault: VaultHeader | null;
  providers: Endpoint[];
  presets: Record<string, Preset | string>;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(t(`${label} must be an object`, `${label} 必须是对象`));
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, pattern = /^[^\p{Cc}]+$/u): string {
  if (typeof value !== "string" || !value.trim() || !pattern.test(value)) {
    throw new Error(t(`Invalid ${label}`, `${label} 格式不正确`));
  }
  return value;
}

export function validLimits(contextWindow: unknown, maxTokens: unknown): boolean {
  return typeof contextWindow === "number" && typeof maxTokens === "number"
    && Number.isSafeInteger(contextWindow) && Number.isSafeInteger(maxTokens)
    && maxTokens > 0 && contextWindow >= maxTokens;
}

export function parseTokenCount(value: string): number | undefined {
  const match = /^(\d+)(\.\d+)?\s*([km])?$/i.exec(value.trim());
  if (!match || (match[2] && !match[3])) return undefined;
  const unit = match[3]?.toLowerCase() ?? "";
  const places = ({ m: 6, k: 3 } as Record<string, number>)[unit] ?? 0;
  const fraction = (match[2]?.slice(1) ?? "").replace(/0+$/, "");
  if (fraction.length > places) return undefined;
  const count = Number(match[1] + fraction.padEnd(places, "0"));
  return Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

export function parseBaseUrl(raw: unknown): string {
  const value = text(raw, "Base URL", MODEL_ID);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(t("Base URL must be a full HTTP(S) URL", "Base URL 必须是完整的 HTTP(S) 地址"));
  }
  if (!/^https?:\/\//i.test(value) || url.username || url.password || /[?#]/.test(value)) {
    throw new Error(t("Base URL must use HTTP(S) without credentials, query parameters, or a fragment", "Base URL 只支持 HTTP(S)，不能包含账号、密码、查询参数或片段"));
  }
  return url.href.replace(/\/+$/, "");
}

export function parseCost(raw: unknown): ModelCost {
  const { input, output, cacheRead = 0, cacheWrite = 0 } = record(raw, "cost");
  function price(value: unknown): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(t("Prices must be finite non-negative numbers (USD per million tokens)", "价格必须是非负有限数值（美元 / 百万 token）"));
    }
    return value;
  }
  return { input: price(input), output: price(output), cacheRead: price(cacheRead), cacheWrite: price(cacheWrite) };
}

function parsePreset(raw: unknown, label: string): Preset {
  const { contextWindow, maxTokens, reasoning, input, name } = record(raw, label);
  if (typeof contextWindow !== "number" || typeof maxTokens !== "number" || !validLimits(contextWindow, maxTokens)) {
    throw new Error(t(`${label}: limits must be positive integers; output cannot exceed context`, `${label} 的上下文和最大输出必须是正整数，且输出不能超过上下文`));
  }
  if (typeof reasoning !== "boolean") throw new Error(t(`${label}.reasoning must be a boolean`, `${label}.reasoning 必须是布尔值`));
  const validInput = Array.isArray(input) && input.includes("text")
    && input.every((item) => item === "text" || item === "image");
  if (!validInput) throw new Error(t(`${label}.input must be ["text"] or ["text", "image"]`, `${label}.input 必须是 ["text"] 或 ["text", "image"]`));
  return {
    contextWindow, maxTokens, reasoning,
    input: input.includes("image") ? ["text", "image"] : ["text"],
    ...(name === undefined ? {} : { name: text(name, `${label}.name`) }),
  };
}

export function parsePresets(raw: unknown): Config["presets"] {
  return Object.fromEntries(Object.entries(record(raw, "presets")).map(([id, value]) => {
    text(id, t("preset ID", "预设 ID"), MODEL_ID);
    if (typeof value === "string") {
      const ref = text(value, t("catalog reference", "目录模型引用"), MODEL_ID);
      if (!/^[^/]+\/.+$/u.test(ref)) throw new Error(t("Catalog reference must be provider/modelId", "目录模型引用必须是 provider/modelId"));
      return [id, ref];
    }
    return [id, parsePreset(value, t(`Preset ${id}`, `预设 ${id}`))];
  }));
}

function unique<T extends { id: string }>(items: T[], label: string): T[] {
  if (new Set(items.map(({ id }) => id)).size !== items.length) throw new Error(t(`${label} IDs must be unique`, `${label} ID 不能重复`));
  return items;
}

export function parseConfig(raw: unknown): Config {
  const { version, providers, presets, vault: rawVault, language } = record(raw, t("config", "配置"));
  if (version !== 1 && version !== 2 && version !== 3) throw new Error(t("Unsupported config version", "不支持的配置版本"));
  if (language !== undefined && language !== "en" && language !== "zh-CN") throw new Error(t("Language must be en or zh-CN", "语言必须是 en 或 zh-CN"));
  if (!Array.isArray(providers)) throw new Error(t("providers must be an array", "providers 必须是数组"));
  const vault = version === 1 || rawVault === null ? null : parseVault(rawVault);
  return {
    version: 3,
    language: language ?? DEFAULT_LANGUAGE,
    vault,
    presets: parsePresets(presets),
    providers: unique(providers.map((item, index): Endpoint => {
      const rawEndpoint = record(item, `providers[${index}]`);
      const { id: rawId, api, baseUrl, keyEnv, auth: rawAuth, models } = rawEndpoint;
      const id = text(rawId, t("endpoint ID", "接入 ID"), PROVIDER_ID);
      const protocol = APIS.find((value) => value === api);
      if (!protocol) throw new Error(t(`${id} uses an unsupported API protocol`, `${id} 的 API 协议不受支持`));
      if (!Array.isArray(models)) throw new Error(t(`${id}.models must be an array`, `${id}.models 必须是数组`));
      const legacyAuth = keyEnv === null ? null : "missing";
      const value = version === 1 ? legacyAuth : rawAuth;
      const auth = value === null || value === "missing" ? value : parseSealed(value);
      if (auth && auth !== "missing" && !vault) throw new Error(t(`${id} has credentials but no vault`, `${id} 的凭据缺少保险库`));
      return {
        id, api: protocol, baseUrl: parseBaseUrl(baseUrl), auth,
        ...parseEndpointOptions(rawEndpoint, protocol),
        models: unique(models.map((item, index): SavedModel => {
          const label = `${id}.models[${index}]`;
          const entry = record(item, label);
          const modelId = text(entry.id, `${label}.id`, MODEL_ID);
          const preset = parsePreset(entry, label);
          const presetSource = entry.presetSource === undefined ? undefined : text(entry.presetSource, `${label}.presetSource`);
          return { ...preset, id: modelId, name: preset.name ?? modelId, presetSource,
            ...(entry.cost === undefined ? {} : { cost: parseCost(entry.cost) }) };
        }), t(`${id} model`, `${id} 模型`)),
      };
    }), t("Endpoint", "接入")),
  };
}

function readSource(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function loadConfig(path: string) {
  const source = readSource(path);
  const config: Config = source === null ? { version: 3, language: DEFAULT_LANGUAGE, vault: null, providers: [], presets: {} } : decodeJson(source, parseConfig);
  return { source, config };
}

export function decodeJson<T>(source: string, decode: (raw: unknown) => T): T {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    throw new Error(t("Invalid JSON. Check the quotes, commas and brackets.", "JSON 无法解析，请检查引号、逗号和括号"));
  }
  return decode(raw);
}

export function saveConfig(path: string, config: Config, expectedSource: string | null): string {
  const source = `${JSON.stringify(parseConfig(config), null, 2)}\n`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, source, { flag: "wx", mode: 0o600 });
    if (readSource(path) !== expectedSource) throw new Error(t("Another session changed the config. Reopen Model Setup and try again.", "配置已被另一个会话修改，请退出菜单重试"));
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return source;
}
