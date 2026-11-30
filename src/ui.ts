import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  APIS, decodeJson, MODEL_ID, parseBaseUrl, parseCost, parsePresets,
  parseTokenCount, PROVIDER_ID, validLimits, type Config, type Endpoint, type SavedModel,
} from "./config.ts";
import { editCredential, migratePasswordVault, type LocalVault } from "./credential-ui.ts";
import { parseEndpointOptions, type EndpointOptions } from "./endpoint-options.ts";
import { contextWindowSteps } from "./context-window.ts";
import { showDashboard } from "./dashboard.ts";
import type { ModelDraft } from "./import-models.ts";
import { discoverAndImport } from "./import-ui.ts";
import { LANGUAGES, MANUAL_CONTEXT_SOURCE, sourceLabel, t, type Language } from "./i18n.ts";
import { matchPreset } from "./presets.ts";
import type { VaultHeader } from "./vault.ts";

type UI = ExtensionCommandContext["ui"];
const menuLabels = () => ({
  ADD_ENDPOINT: t("+ New endpoint", "+ 新建接入"),
  EDIT_PRESETS: t("Edit presets / aliases (JSON)", "编辑本地预设 / 别名（JSON）"),
  ADD_MODEL: t("+ Add model", "+ 添加模型"),
  FETCH_MODELS: t("Fetch models and configure in bulk", "获取模型并批量配置"),
  EDIT_ENDPOINT: t("Edit endpoint", "编辑接入配置"),
  DELETE_ENDPOINT: t("Delete endpoint", "删除接入"),
  SAVE_MODEL: t("Save model", "保存模型"),
  APPLY_PRESET: t("Apply preset (provider/modelId)", "套用预设（可指定 provider/modelId）"),
  DELETE_MODEL: t("Delete model", "删除模型"),
});
const TITLE = "/model-setup";
const STAY = Symbol("stay on endpoint");
const CONTEXT_LEFT = "context-window:previous";
const CONTEXT_RIGHT = "context-window:next";
const API_LABEL = { "openai-completions": "Chat", "openai-responses": "Responses", "anthropic-messages": "Anthropic" };
const tokenFormat = new Intl.NumberFormat("en-US");

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : t("Operation failed", "操作失败");
}

async function ask<T>(ui: UI, title: string, parse: (value: string) => T, current?: string): Promise<T | undefined> {
  while (true) {
    const value = await ui.input(current === undefined ? title : t(`${title} (current: ${current}; leave blank to keep)`, `${title}（当前：${current}；留空保留）`), current);
    if (value === undefined) return undefined;
    try {
      return parse(value.trim() || current || "");
    } catch (error) {
      ui.notify(errorText(error), "warning");
    }
  }
}

interface EndpointEdit {
  endpoint: Endpoint;
  header: VaultHeader | null;
}

async function editEndpoint(ctx: ExtensionCommandContext, config: Config, vault: LocalVault, current?: Endpoint): Promise<EndpointEdit | undefined> {
  const { ui } = ctx;
  const id = current?.id ?? await ask(ui, t("Endpoint ID (e.g. my-gateway)", "接入 ID（例如 my-gateway）"), (value) => {
    if (!PROVIDER_ID.test(value)) throw new Error(t("Use 1–63 lowercase letters, digits or hyphens; start with a letter or digit", "请使用 1–63 个小写字母、数字或连字符，并以字母或数字开头"));
    if (ctx.modelRegistry.getProvider(value) || config.providers.some((entry) => entry.id === value)) throw new Error(t("Endpoint ID already in use", "该接入 ID 已被使用"));
    return value;
  });
  if (!id) return;
  const protocols = current ? [current.api, ...APIS.filter((api) => api !== current.api)] : [...APIS];
  const protocol = await ui.select(t("API protocol", "API 协议"), protocols);
  const api = APIS.find((value) => value === protocol);
  if (!api) return;
  const baseUrl = await ask(ui, t("API Base URL (e.g. https://gateway.example/v1)", "API Base URL（例如 https://gateway.example/v1）"), parseBaseUrl, current?.baseUrl);
  if (!baseUrl) return;
  if (current?.models.length && current.baseUrl !== baseUrl) {
    if (!await ui.confirm(t("Change API URL?", "更换 API 地址？"), t(`Model requests will be sent to ${baseUrl}. Only proceed if you trust it.`, `此接入的模型请求将改发到 ${baseUrl}。请确认该地址可信。`))) return;
  }
  const target = { id, baseUrl, api };
  const vaultInUse = config.providers.some(({ auth }) => auth !== null && auth !== "missing");
  const credential = await editCredential(ctx, vault, vaultInUse ? config.vault : null, target, current);
  if (!credential) return;
  const keepOptions = current?.baseUrl === baseUrl && current.api === api;
  const options = keepOptions ? endpointOptions(current) : {};
  return { endpoint: { ...target, ...options, auth: credential.auth, models: current?.models ?? [] }, header: credential.header };
}

async function applyPreset(ctx: ExtensionCommandContext, config: Config, endpoint: Endpoint, draft: ModelDraft, query: string) {
  const catalog = ctx.modelRegistry.getAll();
  const match = matchPreset(query, endpoint.id, config.presets, catalog, config.providers.map(({ id }) => id));
  if (match.kind === "missing") {
    ctx.ui.notify(match.reference
      ? t(`Preset target ${match.reference} was not found. Fix the alias or enter limits manually.`, `找不到映射目标 ${match.reference}；可修正本地预设或手填。`)
      : t(`No preset found for ${query}. Enter the limits or choose a catalog model.`, `没有 ${query} 的匹配预设；请手填上下文和最大输出，或指定目录模型。`), "warning");
    return;
  }
  let option = match.kind === "one" ? match.option : undefined;
  if (match.kind === "ambiguous") {
    const labels = match.options.map(({ source, preset }, i) =>
      `${i + 1}. ${sourceLabel(source)} · ${t("Context", "上下文")} ${preset.contextWindow} / ${t("Output", "输出")} ${preset.maxTokens} · ${preset.reasoning ? "Thinking" : t("No thinking", "无 Thinking")} · ${preset.input.join("/")}`);
    const selected = await ctx.ui.select(t("Catalog entries disagree. Choose a source or press Esc to skip.", "同 ID 的目录预设不一致，请选择来源；Esc 跳过"), labels);
    if (selected === undefined) return;
    option = match.options[labels.indexOf(selected)];
  }
  if (!option) return;
  const { name, ...metadata } = option.preset;
  Object.assign(draft, metadata, { name: name ?? draft.name, presetSource: option.source });
}

async function editModel(ctx: ExtensionCommandContext, config: Config, endpoint: Endpoint, options: {
  current?: SavedModel;
  seed?: ModelDraft;
} = {}): Promise<SavedModel | null | undefined> {
  const { ui } = ctx;
  const { current, seed } = options;
  const { SAVE_MODEL, DELETE_MODEL, APPLY_PRESET } = menuLabels();
  const editCost = t("Set pricing (USD per million tokens)", "设置价格（美元 / 百万 token）");
  const id = current?.id ?? seed?.id ?? await ask(ui, t("Upstream model ID (sent as entered)", "上游模型 ID（请求会使用这个原始 ID）"), (value) => {
    if (!MODEL_ID.test(value)) throw new Error(t("Model ID must be non-empty and contain no whitespace", "模型 ID 不能为空或含空白字符"));
    if (endpoint.models.some(({ id }) => id === value)) throw new Error(t("This model already exists. Edit it from the list.", "该模型已存在，请从列表编辑"));
    return value;
  });
  if (!id) return;
  const draft: ModelDraft = { id, name: id, input: ["text"], reasoning: false, ...seed, ...current };
  if (!current && !seed) await applyPreset(ctx, config, endpoint, draft, id);
  const cursor: { label?: string } = {};

  while (true) {
    const sep = t(": ", "：");
    const empty = t("Not set", "待填写");
    const context = `${t("Context window", "上下文窗口")}${sep}${draft.contextWindow ?? empty}`;
    const output = `${t("Max output", "最大输出")}${sep}${draft.maxTokens ?? empty}`;
    const name = `${t("Display name", "显示名")}${sep}${draft.name}`;
    const vision = `${t("Image input", "图片输入")}${sep}${toggleStatus(draft.input.includes("image"))}`;
    const reasoning = `Thinking${sep}${toggleStatus(draft.reasoning)}`;
    const steps = contextWindowSteps(draft.contextWindow, draft.maxTokens);
    const action = await showDashboard(ctx, {
      title: `${TITLE} / ${endpoint.id} / ${id}`,
      summary: [showSource(draft.presetSource)],
      columns: [t("Field", "字段"), t("Value", "当前值")],
      rows: [name, context, output, vision, reasoning].map((label) => {
        const separator = label.indexOf(sep);
        const field = label.slice(0, separator);
        const value = label.slice(separator + sep.length);
        if (label !== context) return { label, marker: field, cells: [field, value] };
        return {
          label, marker: field, cells: [field, `${steps.left === undefined ? "" : "‹ "}${value}${steps.right === undefined ? "" : " ›"}`],
          detail: [t("←/→ Common sizes · Enter Custom value", "←/→ 常用档位 · Enter 自定义")],
          horizontal: { left: steps.left === undefined ? undefined : CONTEXT_LEFT, right: steps.right === undefined ? undefined : CONTEXT_RIGHT },
        };
      }),
      cursor, activate: t("Edit field", "编辑字段"), back: t("Back without saving", "返回（不保存）"),
      actions: [
        { label: SAVE_MODEL, key: "ctrl+s", hint: `Ctrl+S ${SAVE_MODEL}` },
        { label: APPLY_PRESET, key: "p", hint: t("P Apply preset", "P 套用预设") },
        { label: editCost, key: "c", hint: `C ${editCost}` },
        ...(current ? [{ label: DELETE_MODEL, key: "d", hint: `D ${DELETE_MODEL}` } as const] : []),
      ],
    });
    if (action === undefined) return;
    if (action === CONTEXT_LEFT || action === CONTEXT_RIGHT) {
      setManualContext(draft, action === CONTEXT_LEFT ? steps.left : steps.right);
      continue;
    }
    if (action === SAVE_MODEL) {
      const { contextWindow, maxTokens } = draft;
      if (contextWindow === undefined || maxTokens === undefined || !validLimits(contextWindow, maxTokens)) {
        ui.notify(t("Set both limits. Max output cannot exceed the context window.", "请填写上下文和最大输出，且最大输出不能超过上下文窗口。"), "warning");
        continue;
      }
      return { ...draft, contextWindow, maxTokens };
    }
    if (action === editCost) {
      const raw = await ui.editor(editCost, JSON.stringify(draft.cost ?? null, null, 2));
      if (raw === undefined) continue;
      try {
        draft.cost = decodeJson(raw, (value) => value === null ? undefined : parseCost(value));
      } catch (error) {
        ui.notify(errorText(error), "warning");
      }
      continue;
    }
    if (action === DELETE_MODEL && current) {
      if (await ui.confirm(t("Delete model?", "删除模型？"), t(`${endpoint.id}/${id} will be removed from this endpoint.`, `${endpoint.id}/${id} 将从此接入移除。`))) return null;
    } else if (action === context || action === output) {
      const field = action === context ? "contextWindow" : "maxTokens";
      const count = await ask(ui, t(`${action} (tokens, e.g. 200k or 1m)`, `${action}（整数 token，支持 200k / 1m）`), (value) => {
        const count = parseTokenCount(value);
        if (count === undefined) throw new Error(t("Enter a positive token count, e.g. 200000 or 200k", "请输入正整数 token 数，例如 200000 或 200k"));
        return count;
      }, draft[field]?.toString());
      if (field === "contextWindow") setManualContext(draft, count);
      else if (count !== undefined) draft.maxTokens = count;
    } else if (action === name) {
      const value = await ask(ui, t("Display name", "显示名"), (value) => {
        if (/\p{Cc}/u.test(value)) throw new Error(t("Display name cannot contain control characters", "显示名不能含控制字符"));
        return value;
      }, draft.name);
      if (value !== undefined) draft.name = value;
    } else if (action === reasoning) {
      draft.reasoning = !draft.reasoning;
    } else if (action === vision) {
      draft.input = draft.input.includes("image") ? ["text"] : ["text", "image"];
    } else if (action === APPLY_PRESET) {
      const query = await ask(ui, t("Preset ID or exact provider/modelId (keeps the upstream ID)", "预设 ID 或精确的 provider/modelId（不会改上游 ID）"), (value) => {
        if (!MODEL_ID.test(value)) throw new Error(t("Preset ID must be non-empty and contain no whitespace", "预设 ID 不能为空或含空白字符"));
        return value;
      }, id);
      if (query !== undefined) await applyPreset(ctx, config, endpoint, draft, query);
    }
  }
}

function setManualContext(draft: ModelDraft, value: number | undefined) {
  if (value === undefined || value === draft.contextWindow) return;
  draft.contextWindow = value;
  const sources = draft.presetSource?.split(" + ") ?? [];
  if (!sources.includes(MANUAL_CONTEXT_SOURCE)) draft.presetSource = [...sources, MANUAL_CONTEXT_SOURCE].join(" + ");
}

function toggleStatus(value: boolean): string {
  return value ? t("On", "开") : t("Off", "关");
}

function showSource(source?: string): string {
  return source ? t(`Source: ${sourceLabel(source)}`, `参数来源：${sourceLabel(source)}`) : t("Manual settings", "手动配置");
}

function authStatus(endpoint: Endpoint, header: VaultHeader | null, local: LocalVault): string {
  if (endpoint.auth === null) return t("No auth", "无鉴权");
  if (endpoint.auth === "missing") return t("Missing key", "缺少 Key：请编辑接入重新录入");
  if (header?.mode === "password") return t("Needs migration", "待迁移旧版 Key");
  return local.session.isUnlocked(header) ? t("Encrypted key", "Key 已加密") : t("Local key unavailable", "本地密钥不可用");
}

async function confirmEndpointDeletion(ctx: ExtensionCommandContext, endpoint: Endpoint): Promise<boolean> {
  const count = endpoint.models.length;
  const title = t("Delete endpoint?", "删除接入？");
  const message = t(`Remove ${endpoint.id} and its ${count} model(s) from Model Setup?`, `确定移除 ${endpoint.id} 及其 ${count} 个模型吗？`);
  const keyNote = t("Its saved API key will also be removed.", "保存的 API Key 也会一并移除。");
  if (ctx.mode !== "tui") return ctx.ui.confirm(title, `${message}\n${keyNote}`);
  const remove = t("Delete endpoint and models", "删除接入及其模型");
  const cancel = t("Cancel (keep endpoint)", "取消（保留接入）");
  return await showDashboard(ctx, {
    title, summary: [message, keyNote], columns: [t("Action", "操作")],
    rows: [cancel, remove].map((label) => ({ label, cells: [label] })),
    activate: t("Confirm", "确认"), back: t("Cancel", "取消"),
  }) === remove;
}

function endpointOptions({ headers, anthropicAuth, modelsPath, compat }: Endpoint): EndpointOptions {
  return { headers, anthropicAuth, modelsPath, compat };
}

async function editEndpointOptions(ctx: ExtensionCommandContext, endpoint: Endpoint): Promise<Endpoint | undefined> {
  const raw = await ctx.ui.editor(t("Endpoint options (JSON; no secrets)", "接入选项（JSON；不可填写密钥）"), JSON.stringify(endpointOptions(endpoint), null, 2));
  if (raw === undefined) return;
  try {
    const options = decodeJson(raw, (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(t("Enter a JSON object", "请输入 JSON 对象"));
      return parseEndpointOptions(value as Record<string, unknown>, endpoint.api);
    });
    return { ...endpoint, headers: undefined, anthropicAuth: undefined, modelsPath: undefined, compat: undefined, ...options };
  } catch (error) {
    ctx.ui.notify(errorText(error), "warning");
  }
}

async function manageEndpoint(ctx: ExtensionCommandContext, config: Config, vault: LocalVault, endpoint: Endpoint, cursor: { label?: string }): Promise<EndpointEdit | typeof STAY | null | undefined> {
  const { FETCH_MODELS, ADD_MODEL, EDIT_ENDPOINT, DELETE_ENDPOINT } = menuLabels();
  const advanced = t("Endpoint options (JSON)", "接入选项（JSON）");
  const rows = endpoint.models.map(({ id, name, contextWindow, maxTokens, reasoning, input, presetSource }) => ({
    label: `${id} · ${contextWindow} / ${maxTokens}`,
    cells: [id, tokenFormat.format(contextWindow), tokenFormat.format(maxTokens), toggleStatus(reasoning)],
    detail: [
      `${name} · ${t("Input", "输入")} ${input.join(" / ")}`,
      `${t("Context", "上下文")} ${tokenFormat.format(contextWindow)} · ${t("Max output", "最大输出")} ${tokenFormat.format(maxTokens)} · Thinking ${toggleStatus(reasoning)}`,
      showSource(presetSource),
    ],
    query: `${id} ${name}`,
  }));
  const choice = await showDashboard(ctx, {
    title: `${TITLE} / ${endpoint.id}`,
    summary: [`${API_LABEL[endpoint.api]} · ${modelCount(endpoint.models.length)} · ${authStatus(endpoint, config.vault, vault)}`, `Base URL: ${endpoint.baseUrl}`],
    columns: [t("Model ID", "模型 ID"), t("Context", "上下文"), t("Max output", "最大输出"), "Thinking"],
    rows, cursor, activate: t("Edit model", "编辑模型"), back: t("Back to endpoints", "返回接入总览"), searchable: true,
    empty: t("No models. Press Enter or F to fetch them.", "还没有模型。按 Enter 或 F 从上游获取。"),
    actions: [
      { label: FETCH_MODELS, key: "f", hint: `F ${FETCH_MODELS}` },
      { label: ADD_MODEL, key: "n", hint: t("N Add model manually", "N 手动添加模型") },
      { label: EDIT_ENDPOINT, key: "e", hint: `E ${EDIT_ENDPOINT}` },
      { label: advanced, key: "o", hint: `O ${advanced}` },
      { label: DELETE_ENDPOINT, key: "d", alternate: "delete", hint: `D/Del ${DELETE_ENDPOINT}` },
    ],
  });
  if (choice === undefined) return;
  if (choice === FETCH_MODELS) {
    const added = await discoverAndImport(ctx, config, vault, endpoint, (seed) => editModel(ctx, config, endpoint, { seed }));
    return added.length ? { endpoint: { ...endpoint, models: [...endpoint.models, ...added] }, header: config.vault } : STAY;
  }
  if (choice === EDIT_ENDPOINT) return (await editEndpoint(ctx, config, vault, endpoint)) ?? STAY;
  if (choice === advanced) {
    const edited = await editEndpointOptions(ctx, endpoint);
    return edited ? { endpoint: edited, header: config.vault } : STAY;
  }
  if (choice === DELETE_ENDPOINT) {
    return await confirmEndpointDeletion(ctx, endpoint) ? null : STAY;
  }
  const current = choice === ADD_MODEL ? undefined : endpoint.models[rows.findIndex(({ label }) => label === choice)];
  if (choice !== ADD_MODEL && !current) return STAY;
  const edited = await editModel(ctx, config, endpoint, { current });
  if (edited === undefined) return STAY;
  const replacement = edited ? [edited] : [];
  const models = current
    ? endpoint.models.flatMap((model) => model === current ? replacement : [model])
    : [...endpoint.models, ...replacement];
  if (edited) cursor.label = `${edited.id} · ${edited.contextWindow} / ${edited.maxTokens}`;
  return { endpoint: { ...endpoint, models }, header: config.vault };
}

function modelCount(count: number): string {
  return t(`${count} ${count === 1 ? "model" : "models"}`, `${count} 个模型`);
}

async function selectLanguage(ui: UI): Promise<Language | undefined> {
  const choice = await ui.select("Language / 语言", Object.values(LANGUAGES));
  if (choice === LANGUAGES.en) return "en";
  if (choice === LANGUAGES["zh-CN"]) return "zh-CN";
}

export async function runModelSetup(ctx: ExtensionCommandContext, initialConfig: Config, options: {
  path: string;
  vault: LocalVault;
  commit: (next: Config) => Promise<void>;
}) {
  const { ui } = ctx;
  const { path, vault, commit } = options;
  let config = initialConfig;
  const homeCursor: { label?: string } = {};
  let modelCursor: { label?: string } = {};
  let active: string | undefined;
  while (true) {
    const { ADD_ENDPOINT, EDIT_PRESETS, DELETE_ENDPOINT } = menuLabels();
    const languageAction = `Language / 语言 (${LANGUAGES[config.language]})`;
    const migration = config.vault?.mode === "password" && ctx.mode === "tui" ? t("Migrate legacy keys (enter old password once)", "迁移旧版凭据（只输入一次旧密码）") : undefined;
    const rows = config.providers.map((endpoint) => {
      const status = authStatus(endpoint, config.vault, vault);
      return {
        label: `${endpoint.id} · ${modelCount(endpoint.models.length)} · ${status}`,
        marker: endpoint.id,
        cells: [endpoint.id, API_LABEL[endpoint.api], String(endpoint.models.length), status],
        detail: [`Base URL: ${endpoint.baseUrl}`, `${t("Auth", "鉴权")}: ${status}`],
      };
    });
    const choice = active ?? await showDashboard(ctx, {
      title: `${TITLE} / ${t("Endpoints", "接入总览")}`,
      summary: [`${t(`${rows.length} ${rows.length === 1 ? "endpoint" : "endpoints"}`, `${rows.length} 个接入`)} · ${modelCount(config.providers.reduce((count, { models }) => count + models.length, 0))}`],
      rows, columns: [t("Endpoint ID", "接入 ID"), t("Protocol", "协议"), t("Models", "模型"), t("Auth", "鉴权")],
      cursor: homeCursor, activate: t("Open endpoint", "进入接入"),
      searchable: true, back: t("Quit", "退出"), empty: t("No endpoints. Press Enter or N to add one.", "还没有接入。按 Enter 或 N 新建。"),
      actions: [
        { label: ADD_ENDPOINT, key: "n", hint: t("N New endpoint", "N 新建接入") },
        { label: EDIT_PRESETS, key: "p", hint: t("P Presets / aliases", "P 本地预设 / 别名") },
        { label: languageAction, key: "l", hint: "L Language / 语言" },
        ...(ctx.mode === "tui" ? [{ label: DELETE_ENDPOINT, key: "d", alternate: "delete", requiresRow: true, hint: `D/Del ${DELETE_ENDPOINT}` } as const] : []),
        ...(migration ? [{ label: migration, key: "m", hint: t("M Migrate legacy keys", "M 迁移旧版凭据") } as const] : []),
      ],
    });
    if (choice === undefined) return;
    if (choice === languageAction) {
      const language = await selectLanguage(ui);
      if (language && language !== config.language) {
        const changed = { ...config, language };
        await commit(changed);
        config = changed;
        ui.notify(t("Language saved.", "语言已保存。"), "info");
      }
      continue;
    }
    if (choice === DELETE_ENDPOINT) {
      const endpoint = config.providers.find(({ id }) => id === homeCursor.label);
      if (endpoint && await confirmEndpointDeletion(ctx, endpoint)) {
        const changed = { ...config, providers: config.providers.filter(({ id }) => id !== endpoint.id) };
        await commit(changed);
        config = changed;
        homeCursor.label = undefined;
        ui.notify(t(`Removed ${endpoint.id}.`, `已删除 ${endpoint.id}。`), "info");
      }
      continue;
    }
    if (choice === migration) {
      const migrated = await migratePasswordVault(ctx, config, vault);
      if (!migrated) continue;
      await commit(migrated);
      config = migrated;
      ui.notify(t("Keys migrated. No password is needed on restart.", "凭据已迁移，之后启动 Pi 无需主密码。"), "info");
      continue;
    }
    let next: Config;
    let added = 0;
    if (choice === EDIT_PRESETS) {
      let prefill = JSON.stringify(config.presets, null, 2);
      while (true) {
        const result = await ui.editor(t("Local presets (model ID → preset object / provider/modelId)", "本地预设（模型 ID → 预设对象 / provider/modelId）"), prefill);
        if (result === undefined) break;
        prefill = result;
        let presets: Config["presets"];
        try {
          presets = decodeJson(result, parsePresets);
        } catch (error) {
          ui.notify(errorText(error), "error");
          continue;
        }
        next = { ...config, presets };
        await commit(next);
        config = next;
        ui.notify(t("Local presets saved. Existing models were not changed.", "本地预设已保存；已有模型不会自动改写。"), "info");
        break;
      }
      continue;
    }
    if (choice === ADD_ENDPOINT) {
      const result = await editEndpoint(ctx, config, vault);
      if (!result) continue;
      next = { ...config, vault: result.header, providers: [...config.providers, result.endpoint] };
    } else {
      if (!active) modelCursor = {};
      const index = active ? config.providers.findIndex(({ id }) => id === active) : rows.findIndex(({ label }) => label === choice);
      const current = config.providers[index];
      if (!current) { active = undefined; continue; }
      const result = await manageEndpoint(ctx, config, vault, current, modelCursor);
      if (result === undefined) { active = undefined; continue; }
      if (ctx.mode === "tui") active = result === null ? undefined : current.id;
      if (result === STAY) continue;
      if (result) {
        added = result.endpoint.models.length - current.models.length;
        homeCursor.label = current.id;
      }
      const replacement = result ? [result.endpoint] : [];
      const providers = config.providers.flatMap((provider) => provider === current ? replacement : [provider]);
      next = { ...config, vault: result ? result.header : config.vault, providers };
    }
    await commit(next);
    config = next;
    ui.notify(added > 0 ? t(`Saved ${added} new model(s). Choose them in /model.`, `已保存 ${added} 个新模型，可以在 /model 中选择。`)
      : t(`Saved to ${path}.`, `已保存到 ${path}。`), "info");
  }
}
