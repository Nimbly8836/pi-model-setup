import { BorderedLoader, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { Config, Endpoint, SavedModel } from "./config.ts";
import type { LocalVault } from "./credential-ui.ts";
import { fetchModelList, type DiscoveredModel } from "./discovery.ts";
import { prepareImports, type ImportCandidate, type ModelDraft } from "./import-models.ts";
import { sourceLabel, t, translator } from "./i18n.ts";

function label(row: ImportCandidate): string {
  if (row.kind === "review") return `${row.id} · ${t("Needs review: ", "待补全：")}${row.reason}`;
  const { contextWindow, maxTokens, presetSource } = row.model;
  return `${row.id} · ${t("Context", "上下文")} ${contextWindow} / ${t("Output", "输出")} ${maxTokens} · ${presetSource ? sourceLabel(presetSource) : t("Upstream", "上游")}`;
}

async function loadList(ctx: ExtensionCommandContext, endpoint: Endpoint, key: string | undefined): Promise<DiscoveredModel[] | undefined> {
  if (ctx.mode !== "tui") return fetchModelList(endpoint, key);
  const title = t(`Fetching models from ${endpoint.id}…`, `正在获取 ${endpoint.id} 的模型列表…`);
  type Result = { models: DiscoveredModel[] } | { error: Error } | undefined;
  const result = await ctx.ui.custom<Result>((tui, theme, _kb, done) => {
    const loader = new BorderedLoader(tui, theme, title);
    loader.onAbort = () => done(undefined);
    void fetchModelList(endpoint, key, loader.signal).then(
      (models) => { if (!loader.signal.aborted) done({ models }); },
      (error: Error) => { if (!loader.signal.aborted) done({ error }); },
    );
    return loader;
  });
  if (result && "error" in result) throw result.error;
  return result?.models;
}

async function pickModels(ctx: ExtensionCommandContext, endpointId: string, rows: ImportCandidate[]): Promise<ImportCandidate[] | undefined> {
  const selected = new Set<string>();
  const picked = () => rows.filter(({ id }) => selected.has(id));
  const toggle = ({ id }: ImportCandidate) => { if (!selected.delete(id)) selected.add(id); };
  if (ctx.mode !== "tui") {
    while (true) {
      const submit = t(`Import ${selected.size} selected`, `确认导入（${selected.size} 个）`);
      const labels = rows.map((row) => `${selected.has(row.id) ? "[x]" : "[ ]"} ${label(row)}`);
      const choice = await ctx.ui.select(t("Batch import · Choose an item to toggle it", "批量导入 · 选中一项切换勾选"), [submit, ...labels]);
      if (choice === undefined) return;
      if (choice === submit) return picked();
      const row = rows[labels.indexOf(choice)];
      if (row) toggle(row);
    }
  }
  const text = translator();
  const descriptions = new Map(rows.map((row) => [row.id, label(row)]));
  return ctx.ui.custom<ImportCandidate[] | undefined>((tui, theme, keys, done) => {
    const input = new Input({ prompt: text("Search: ", "搜索："), placeholder: text("Type a model ID or name…", "输入模型 ID / 名称…") });
    let filtered = rows;
    let cursor = 0;
    let first = 0;
    const pageSize = () => Math.max(1, Math.min(9, tui.terminal.rows - 12));
    const title = text("Fetch models · Batch import", "获取模型 · 批量导入");
    function move(by: number) {
      cursor = Math.max(0, Math.min(cursor + by, filtered.length - 1));
    }
    return {
      capturesViewportInput: true,
      get focused() { return input.focused; },
      set focused(value: boolean) { input.focused = value; },
      invalidate() { input.invalidate(); },
      handleInput(data: string) {
        if (keys.matches(data, "tui.select.cancel")) return done(undefined);
        if (keys.matches(data, "tui.select.confirm")) {
          if (selected.size) done(picked());
          return;
        }
        if (keys.matches(data, "tui.select.up")) move(-1);
        else if (keys.matches(data, "tui.select.down")) move(1);
        else if (keys.matches(data, "tui.select.pageUp")) move(-pageSize());
        else if (keys.matches(data, "tui.select.pageDown")) move(pageSize());
        else if (matchesKey(data, "space")) {
          const row = filtered[cursor];
          if (row) toggle(row);
        } else if (keys.matches(data, "app.models.enableAll")) {
          for (const row of filtered) if (row.kind === "ready") selected.add(row.id);
        } else if (keys.matches(data, "app.models.clearAll")) {
          selected.clear();
        } else {
          const prev = input.getValue();
          input.handleInput(data);
          if (prev !== input.getValue()) {
            const query = input.getValue().trim().toLowerCase();
            filtered = rows.filter((row) => row.id.toLowerCase().includes(query)
              || (row.kind === "ready" ? row.model.name : row.draft.name).toLowerCase().includes(query));
            cursor = first = 0;
          }
        }
        tui.requestRender();
      },
      render(width: number) {
        const size = pageSize();
        if (cursor < first) first = cursor;
        else if (cursor >= first + size) first = cursor - size + 1;
        const lines = filtered.slice(first, first + size).map((row, i) => {
          const active = i + first === cursor;
          const status = row.kind === "ready" ? theme.fg("success", text("Ready", "就绪")) : theme.fg("warning", text("Needs review", "待补全"));
          const line = `${active ? "›" : " "} ${selected.has(row.id) ? "[x]" : "[ ]"} ${status}  ${row.id}`;
          return active ? theme.bg("selectedBg", line) : line;
        });
        const stats = text(`Showing ${filtered.length}/${rows.length} · Selected ${selected.size}`, `显示 ${filtered.length}/${rows.length} · 已选 ${selected.size}`);
        const highlighted = filtered[cursor];
        const divider = theme.fg("borderMuted", "─".repeat(width));
        return [divider, theme.fg("accent", `/model-setup / ${endpointId} / ${title}`), ...input.render(width), stats,
          ...(lines.length ? lines : [text("No matching models", "没有匹配的模型")]), divider,
          ...(highlighted ? [theme.fg("muted", descriptions.get(highlighted.id) ?? "")] : []),
          text("↑↓ Move · Space Toggle · Ctrl+A Select ready · Ctrl+X Clear", "↑↓ 移动 · Space 多选 · Ctrl+A 选当前可自动配置项 · Ctrl+X 清空"),
          text("Enter Import · Esc Cancel", "Enter 导入 · Esc 取消（不保存）")].map((line) => truncateToWidth(line, width));
      },
    };
  }, { blocked: { kind: "question", message: text("Select models to import", "选择要导入的模型") } });
}

function discoveryKey(endpoint: Endpoint, config: Config, vault: LocalVault): string | undefined {
  if (endpoint.auth === null) return;
  if (endpoint.auth === "missing") throw new Error(t("Edit the endpoint and enter an API key first", "请先编辑接入配置并录入 API Key"));
  if (config.vault?.mode === "password") throw new Error(t("Migrate the legacy key first", "请先迁移旧版凭据"));
  const key = config.vault && vault.session.decrypt(config.vault, endpoint, endpoint.auth);
  if (!key) throw new Error(t("Cannot read API key. Check vault.key or enter the key again.", "无法读取 API Key，请检查 vault.key 或重新录入凭据"));
  return key;
}

export async function discoverAndImport(
  ctx: ExtensionCommandContext, config: Config, vault: LocalVault, endpoint: Endpoint,
  fill: (draft: ModelDraft) => Promise<SavedModel | null | undefined>,
): Promise<SavedModel[]> {
  let upstream: DiscoveredModel[] | undefined;
  try {
    upstream = await loadList(ctx, endpoint, discoveryKey(endpoint, config, vault));
  } catch (error) {
    let note = error instanceof Error ? error.message : t("Could not fetch model list", "获取模型列表失败");
    if (error instanceof Error && error.name === "TimeoutError") note = t("Model list request timed out", "获取模型列表超时");
    ctx.ui.notify(note, "warning");
    return [];
  }
  if (!upstream) return [];
  const rows = prepareImports(endpoint, config.presets, upstream, ctx.modelRegistry.getAll(), config.providers.map(({ id }) => id));
  if (!rows.length) {
    ctx.ui.notify(upstream.length ? t("All returned models are already configured. Nothing changed.", "找到的模型都已配置，未改动任何模型。")
      : t("The endpoint returned no importable models.", "上游没有返回可导入的模型。"), "info");
    return [];
  }
  const selected = await pickModels(ctx, endpoint.id, rows);
  if (!selected?.length) return [];
  const models = selected.flatMap((row) => row.kind === "ready" ? [row.model] : []);
  const needsReview = selected.filter((row) => row.kind === "review");
  if (!needsReview.length) return models;
  const review = t("Complete missing settings before import", "逐个补全后一起导入");
  const skip = t(`Skip review and import ${models.length} ready model(s)`, `跳过待补全，导入 ${models.length} 个已就绪模型`);
  const action = await ctx.ui.select(t(`Selected ${selected.length} · ${models.length} ready · ${needsReview.length} need review`,
    `已选 ${selected.length} 个 · ${models.length} 个就绪，${needsReview.length} 个待补全`),
    [review, ...(models.length ? [skip] : []), t("Cancel import", "取消本次导入")]);
  if (action === skip && models.length) return models;
  if (action !== review) return [];
  for (const { draft } of needsReview) {
    const model = await fill(draft);
    if (model) models.push(model);
  }
  return models;
}
