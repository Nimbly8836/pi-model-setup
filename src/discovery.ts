import { MODEL_ID, validLimits, type Endpoint, type Preset } from "./config.ts";
import { requestBaseUrl } from "./endpoint-options.ts";
import { t } from "./i18n.ts";

export interface DiscoveredModel extends Partial<Preset> {
  id: string;
}

type DiscoveryEndpoint = Pick<Endpoint, "api" | "baseUrl" | "headers" | "modelsPath" | "anthropicAuth">;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 25;
const MAX_MODELS = 10_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function token(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function safeText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length <= max && value.trim() && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) ? value : undefined;
}

function supported(value: unknown): boolean | undefined {
  const flag = record(value)?.supported;
  return typeof flag === "boolean" ? flag : undefined;
}

function readModel(value: unknown, anthropic: boolean): DiscoveredModel | undefined {
  const row = record(value);
  if (!row) return;
  const id = safeText(row.id, 512);
  if (!id || !MODEL_ID.test(id)) return;
  const type = row.type;
  if (typeof type === "string" && ["embedding", "embeddings", "image", "audio", "rerank", "classifier", "moderation", "transcription", "speech"].includes(type)) return;
  const architecture = record(row.architecture);
  const output = architecture?.output_modalities ?? row.output_modalities;
  if (Array.isArray(output) && output.length && !output.includes("text")) return;
  const modalities = architecture?.input_modalities ?? row.input_modalities ?? row.input;
  if (Array.isArray(modalities) && modalities.length && !modalities.includes("text")) return;
  const capabilities = anthropic ? record(row.capabilities) : undefined;
  const vision = Array.isArray(modalities) && modalities.includes("text")
    ? modalities.includes("image") : supported(capabilities?.image_input);
  const upper = record(row.top_provider);
  const contextWindow = token(row.contextWindow) ?? token(row.context_window) ?? token(row.context_length)
    ?? token(upper?.context_length) ?? (anthropic ? token(row.max_input_tokens) : undefined);
  const maxTokens = token(row.maxTokens) ?? token(row.max_output_tokens) ?? token(row.max_completion_tokens)
    ?? token(upper?.max_completion_tokens) ?? (anthropic ? token(row.max_tokens) : undefined);
  const canUseLimits = contextWindow === undefined || maxTokens === undefined || validLimits(contextWindow, maxTokens);
  return {
    id, name: safeText(row.display_name ?? row.name, 256),
    contextWindow: canUseLimits ? contextWindow : undefined, maxTokens: canUseLimits ? maxTokens : undefined,
    reasoning: typeof row.reasoning === "boolean" ? row.reasoning : supported(capabilities?.thinking),
    input: vision === undefined ? undefined : ["text", ...(vision ? ["image" as const] : [])],
  };
}

async function readPage(response: Response, anthropic: boolean) {
  if (!response.ok) {
    await response.body?.cancel();
    let hint = "";
    if (response.status === 401 || response.status === 403) hint = t("; check the API key and permissions", "，请检查 API Key 和权限");
    else if (response.status === 404) hint = anthropic
      ? t("; check the base URL or set modelsPath in endpoint options", "，请检查 Base URL 或在接入选项中设置 modelsPath")
      : t("; verify the Base URL (often ends in /v1), or set modelsPath in endpoint options", "，请检查 Base URL（通常以 /v1 结尾），或在接入选项中设置 modelsPath");
    throw new Error(t(`Upstream model list request failed (HTTP ${response.status})${hint}`, `上游模型列表请求失败（HTTP ${response.status}）${hint}`));
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error(t("Upstream model list response is empty", "上游模型列表为空响应"));
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PAGE_BYTES) {
        await reader.cancel();
        throw new Error(t("Upstream model list response is too large", "上游模型列表响应过大"));
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(body);
  } catch {
    throw new Error(t("Upstream model list is not valid JSON", "上游模型列表不是有效的 JSON"));
  }
  const payload = record(decoded);
  if (Array.isArray(payload?.data)) {
    return { rows: payload.data as unknown[], hasMore: payload.has_more === true, lastId: safeText(payload.last_id ?? record(payload.data.at(-1))?.id, 512) };
  }
  if (Array.isArray(decoded)) return { rows: decoded as unknown[], hasMore: false };
  if (Array.isArray(payload?.models)) {
    const rows = (payload.models as unknown[]).map((value) => {
      const row = record(value);
      return row && { ...row, id: row.id ?? row.model ?? row.name };
    });
    return { rows, hasMore: false };
  }
  throw new Error(t("Upstream model list is missing a data or models array", "上游模型列表缺少 data 或 models 数组"));
}

async function fetchPage(url: URL, headers: Headers, signal: AbortSignal, anthropic: boolean) {
  try {
    let response: Response;
    try {
      response = await fetch(url, { headers, signal, redirect: "manual" });
    } catch (cause) {
      throw new Error(t("Cannot reach the model list. Check the base URL and network.", "无法连接上游模型列表，请检查 Base URL 和网络"), { cause });
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error(t("Model list redirected. Configure the final base URL; the API key was not forwarded.", "模型列表地址发生重定向；请直接配置最终 Base URL（未转发 API Key）"));
    }
    return await readPage(response, anthropic);
  } catch (error) {
    if (!signal.aborted) throw error;
    const reason: unknown = signal.reason;
    if (reason instanceof Error && reason.name === "TimeoutError") {
      throw new Error(t("Model list request timed out", "获取模型列表超时"), { cause: reason });
    }
    throw reason;
  }
}

export async function fetchModelList(endpoint: DiscoveryEndpoint, apiKey: string | undefined, cancel?: AbortSignal): Promise<DiscoveredModel[]> {
  const anthropic = endpoint.api === "anthropic-messages";
  const baseUrl = requestBaseUrl(endpoint.api, endpoint.baseUrl);
  const url = endpoint.modelsPath ? new URL(endpoint.modelsPath, baseUrl) : new URL(`${baseUrl}${anthropic ? "/v1" : ""}/models`);
  const headers = new Headers(endpoint.headers);
  headers.set("Accept", "application/json");
  if (anthropic) headers.set("anthropic-version", "2023-06-01");
  if (apiKey) {
    if (anthropic && endpoint.anthropicAuth !== "bearer") headers.set("x-api-key", apiKey);
    else headers.set("Authorization", `Bearer ${apiKey}`);
  }
  const deadline = AbortSignal.timeout(90_000);
  const found = new Map<string, DiscoveredModel>();
  const cursors = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const pageDeadline = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any(cancel ? [cancel, pageDeadline, deadline] : [pageDeadline, deadline]);
    const result = await fetchPage(url, headers, signal, anthropic);
    for (const row of result.rows) {
      const model = readModel(row, anthropic);
      if (model && !found.has(model.id)) found.set(model.id, model);
      if (found.size > MAX_MODELS) throw new Error(t("Upstream returned too many models", "上游返回的模型数量过多"));
    }
    if (!result.hasMore) return [...found.values()];
    const cursor = result.lastId;
    if (!cursor || cursors.has(cursor)) throw new Error(t("Upstream model list has an invalid pagination cursor", "上游模型列表分页游标无效"));
    cursors.add(cursor);
    url.searchParams.set(anthropic ? "after_id" : "after", cursor);
  }
  throw new Error(t("Upstream model list has too many pages", "上游模型列表页数过多"));
}
