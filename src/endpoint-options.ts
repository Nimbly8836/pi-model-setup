import { validateHeaderName, validateHeaderValue } from "node:http";
import { t } from "./i18n.ts";

export interface EndpointOptions {
  headers?: Record<string, string>;
  anthropicAuth?: "bearer" | "x-api-key";
  modelsPath?: string;
  compat?: {
    supportsStore?: boolean;
    supportsDeveloperRole?: boolean;
    maxTokensField?: "max_completion_tokens" | "max_tokens";
  };
}

export function requestBaseUrl(api: string, baseUrl: string): string {
  // Pi's Anthropic transport appends /v1/messages itself.
  if (api === "anthropic-messages" && new URL(baseUrl).pathname.endsWith("/v1")) return baseUrl.slice(0, -3);
  return baseUrl;
}

export function parseEndpointOptions(raw: Record<string, unknown>, api: string): EndpointOptions {
  const { headers, anthropicAuth, modelsPath, compat } = raw;
  const result: EndpointOptions = {};
  if (anthropicAuth !== undefined) {
    if (api !== "anthropic-messages" || (anthropicAuth !== "bearer" && anthropicAuth !== "x-api-key")) {
      throw new Error(t("anthropicAuth must be bearer or x-api-key for an Anthropic endpoint", "Anthropic 接入的 anthropicAuth 必须是 bearer 或 x-api-key"));
    }
    result.anthropicAuth = anthropicAuth;
  }
  if (modelsPath !== undefined) {
    if (typeof modelsPath !== "string" || !/^\/(?!\/)[a-z\d/_\-.~]+$/i.test(modelsPath)) {
      throw new Error(t("modelsPath must be an absolute path without a query or host, e.g. /api/tags", "modelsPath 必须是不含查询参数和主机的绝对路径，例如 /api/tags"));
    }
    result.modelsPath = modelsPath;
  }
  if (headers !== undefined) result.headers = parseHeaders(headers);
  if (compat !== undefined) result.compat = parseCompat(compat, api);
  return result;
}

function parseCompat(raw: unknown, api: string): NonNullable<EndpointOptions["compat"]> {
  const error = () => new Error(t("Invalid Chat Completions compat options", "Chat Completions 兼容选项无效"));
  if (api !== "openai-completions" || !raw || typeof raw !== "object" || Array.isArray(raw)) throw error();
  const result: NonNullable<EndpointOptions["compat"]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((key === "supportsStore" || key === "supportsDeveloperRole") && typeof value === "boolean") result[key] = value;
    else if (key === "maxTokensField" && (value === "max_completion_tokens" || value === "max_tokens")) result[key] = value;
    else throw error();
  }
  return result;
}

function parseHeaders(raw: unknown): Record<string, string> {
  const error = () => new Error(t("Use valid non-secret custom headers; authentication and routing headers cannot be overridden", "请填写合法的非机密请求头；不允许覆盖鉴权或路由请求头"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw error();
  const entries = Object.entries(raw);
  if (entries.length > 32) throw error();
  const names = new Set<string>();
  for (const [name, value] of entries) {
    const lower = name.toLowerCase();
    if (/^(?:__proto__|constructor|prototype|host|origin|cookie2?|connection|content-.*|transfer-encoding|upgrade|forwarded|te|trailer|anthropic-version|.*(?:auth|token|secret|credential|api[-_]?key).*|proxy-.*|x-forwarded-.*|sec-.*)$/i.test(name)
      || names.has(lower) || typeof value !== "string" || value.length > 1024 || /[^\x20-\x7e]/.test(value)) throw error();
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
    } catch {
      throw error();
    }
    names.add(lower);
  }
  return Object.fromEntries(entries);
}
