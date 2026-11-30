import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, Input, matchesKey, truncateToWidth, type KeyId } from "@earendil-works/pi-tui";
import { translator } from "./i18n.ts";

const ACTIONS = Symbol("actions");

export interface DashboardRow {
  label: string;
  marker?: string;
  cells: string[];
  detail?: string[];
  query?: string;
  horizontal?: { left?: string; right?: string };
}

export interface DashboardAction {
  label: string;
  key: KeyId;
  alternate?: KeyId;
  requiresRow?: boolean;
  hint: string;
}

interface Dashboard {
  title: string;
  summary: string[];
  columns: string[];
  rows: DashboardRow[];
  actions?: DashboardAction[];
  activate: string;
  back: string;
  empty?: string;
  searchable?: boolean;
  cursor?: { label?: string };
}

function tableLine(cells: string[], width: number, columns: number): string {
  if (columns <= 1) return truncateToWidth(cells[0] ?? "", width);
  const secondary = columns === 2 ? Math.floor(width * 0.58) : 14;
  const primary = width - (secondary + 2) * (columns - 1);
  if (primary < 16) return truncateToWidth(cells[0] ?? "", width);
  return Array.from({ length: columns }, (_, i) => truncateToWidth(cells[i] ?? "", i === 0 ? primary : secondary, "…", i !== columns - 1)).join("  ");
}

export async function showDashboard(ctx: ExtensionCommandContext, screen: Dashboard): Promise<string | undefined> {
  const { title, summary, columns, rows, actions = [], cursor: remembered } = screen;
  if (ctx.mode !== "tui") {
    return ctx.ui.select([title, ...summary].join("\n"), [...rows, ...actions].map(({ label }) => label));
  }
  const t = translator();
  let available = actions;
  const result = await ctx.ui.custom<string | typeof ACTIONS | undefined>((tui, theme, keys, done) => {
    const search = new Input({ prompt: t("Search: ", "搜索："), placeholder: t("Type to filter…", "输入关键词…") });
    let focused = false;
    let searching = false;
    let filtered = rows;
    const marker = (row?: DashboardRow) => row?.marker ?? row?.label;
    let current = Math.max(0, rows.findIndex((row) => marker(row) === remembered?.label));
    let first = 0;
    const headerLines = summary.length + (screen.searchable ? 1 : 0);
    const pageSize = () => Math.max(1, Math.min(10, tui.terminal.rows - headerLines - 10));
    const selected = () => filtered[current];
    function move(offset: number) {
      current = Math.max(0, Math.min(current + offset, filtered.length - 1));
    }
    function finish(label: string | typeof ACTIONS) {
      if (remembered) remembered.label = marker(selected());
      done(label);
    }
    function toggleSearch() {
      searching = !searching;
      search.focused = focused && searching;
      if (!searching) {
        const label = marker(selected());
        search.setValue("");
        filtered = rows;
        current = Math.max(0, rows.findIndex((row) => marker(row) === label));
      }
      tui.requestRender();
    }
    return {
      capturesViewportInput: true,
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; search.focused = value && searching; },
      invalidate() { search.invalidate(); },
      handleInput(data: string) {
        if (keys.matches(data, "tui.select.cancel")) return searching ? toggleSearch() : done(undefined);
        if (keys.matches(data, "tui.select.confirm")) {
          const row = selected();
          if (row) finish(row.label);
          else if (!searching && !rows.length && actions[0]) finish(actions[0].label);
          return;
        }
        const enabled = actions.filter((action) => !action.requiresRow || selected());
        if (matchesKey(data, "tab") && enabled.length) {
          available = enabled;
          return finish(ACTIONS);
        }
        if (!searching) {
          const horizontal = selected()?.horizontal;
          if (horizontal && matchesKey(data, "left")) {
            if (horizontal.left) finish(horizontal.left);
            return;
          }
          if (horizontal && matchesKey(data, "right")) {
            if (horizontal.right) finish(horizontal.right);
            return;
          }
          const typed = decodeKittyPrintable(data) ?? data;
          const action = enabled.find(({ key, alternate }) => matchesKey(data, key)
            || (alternate && matchesKey(data, alternate)) || (/^[a-z]$/.test(key) && typed === key.toUpperCase()));
          if (action) return finish(action.label);
          if (screen.searchable && matchesKey(data, "/")) return toggleSearch();
        }
        if (keys.matches(data, "tui.select.up")) move(-1);
        else if (keys.matches(data, "tui.select.down")) move(1);
        else if (keys.matches(data, "tui.select.pageUp")) move(-pageSize());
        else if (keys.matches(data, "tui.select.pageDown")) move(pageSize());
        else if (searching) {
          const previous = search.getValue();
          search.handleInput(data);
          if (previous !== search.getValue()) {
            const query = search.getValue().trim().toLowerCase();
            filtered = rows.filter((row) => (row.query ?? row.cells.join(" ")).toLowerCase().includes(query));
            current = first = 0;
          }
        }
        tui.requestRender();
      },
      render(width: number) {
        const size = pageSize();
        first = Math.max(0, Math.min(first, filtered.length - size));
        if (current < first) first = current;
        if (current >= first + size) first = current - size + 1;
        const room = Math.max(0, width - 2);
        const count = room < 58 && columns.length > 2 ? 1 : columns.length;
        const table = filtered.slice(first, first + size).map((row, i) => {
          const active = first + i === current;
          const line = `${active ? "› " : "  "}${tableLine(row.cells, room, count)}`;
          return active ? theme.bg("selectedBg", theme.fg("accent", line)) : line;
        });
        const stats = search.getValue().trim() ? `  ·  ${t("Matches", "匹配")} ${filtered.length}/${rows.length}` : "";
        const divider = theme.fg("borderMuted", "─".repeat(width));
        const enabled = actions.filter((action) => !action.requiresRow || selected());
        const hints = [t("↑↓ Move", "↑↓ 移动"), `Enter ${screen.activate}`, ...(screen.searchable ? [t("/ Search", "/ 搜索")] : []),
          ...(enabled.length ? [t("Tab Actions", "Tab 操作")] : []), `Esc ${screen.back}`];
        return [divider, theme.fg("accent", theme.bold(`${title}${stats}`)), ...summary.map((line) => theme.fg("muted", line)),
          ...(searching ? search.render(width) : []),
          ...(table.length ? [theme.fg("dim", `  ${tableLine(columns, room, count)}`), ...table] : [filtered.length === rows.length ? screen.empty ?? t("No items", "没有可选项目") : t("No matches", "没有匹配项")]),
          divider, ...(selected()?.detail ?? []).map((line) => theme.fg("muted", line)),
          ...hintLines(enabled.map(({ hint }) => hint), width).map((line) => theme.fg("accent", line)),
          ...hintLines(hints, width).map((line) => theme.fg("dim", line)),
        ].map((line) => truncateToWidth(line, width));
      },
    };
  }, { blocked: { kind: "question", message: title } });
  if (result !== ACTIONS) return result;
  const action = await ctx.ui.select(t("Actions", "操作"), available.map(({ label }) => label));
  return action ?? showDashboard(ctx, screen);
}

function hintLines(hints: string[], width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const hint of hints) {
    const next = line ? `${line}  ·  ${hint}` : hint;
    if (line && truncateToWidth(next, width, "") !== next) {
      lines.push(line);
      line = hint;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}
