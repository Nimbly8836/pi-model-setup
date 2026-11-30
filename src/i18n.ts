import { AsyncLocalStorage } from "node:async_hooks";

export const LANGUAGES = { en: "English", "zh-CN": "简体中文" } as const;
export type Language = keyof typeof LANGUAGES;
export const DEFAULT_LANGUAGE: Language = "en";

type Translator = (en: string, zh: string) => string;
const locale = new AsyncLocalStorage<{ language: Language }>();

export function withLanguage<T>(language: Language, run: () => T): T {
  return locale.run({ language }, run);
}

export function setLanguage(language: Language): void {
  const state = locale.getStore();
  if (state) state.language = language;
}

export function translator(): Translator {
  const language = locale.getStore()?.language ?? DEFAULT_LANGUAGE;
  return (en, zh) => language === "zh-CN" ? zh : en;
}

export function t(en: string, zh: string): string {
  return locale.getStore()?.language === "zh-CN" ? zh : en;
}

export const UPSTREAM_SOURCE = "upstream-model-list";
export const MANUAL_CONTEXT_SOURCE = "manual-context-window";

// Translate at display time, including source labels saved by older builds.
export function sourceLabel(value: string): string {
  return value.split(" + ").map((label) => {
    const prefixes = [
      ["本地预设 ", "Local preset "], ["别名参考 ", "Alias: "],
      ["名称参考 ", "Name match: "], ["原厂目录参考 ", "Vendor catalog: "],
    ] as const;
    if (label === UPSTREAM_SOURCE || label === "上游模型列表") return t("Upstream model list", "上游模型列表");
    if (label === MANUAL_CONTEXT_SOURCE) return t("Context window set manually", "上下文窗口手动设定");
    for (const [zh, en] of prefixes) {
      if (label.startsWith(zh)) return t(en, zh) + label.slice(zh.length);
    }
    return label;
  }).join(" + ");
}
