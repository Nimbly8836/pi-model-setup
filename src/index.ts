import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createProvider, getProviders, anthropicMessagesApi, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig, saveConfig, type Config } from "./config.ts";
import { requestBaseUrl } from "./endpoint-options.ts";
import { DEFAULT_LANGUAGE, setLanguage, t, withLanguage } from "./i18n.ts";
import { runModelSetup } from "./ui.ts";
import { VaultSession } from "./vault.ts";

const transports = {
  "anthropic-messages": anthropicMessagesApi,
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
};

function reservedIds(agentDirectory: string): Set<string> {
  const ids = new Set<string>(getProviders());
  try {
    const data = JSON.parse(readFileSync(join(agentDirectory, "models.json"), "utf8")) as { providers?: Record<string, unknown> } | null;
    for (const id of Object.keys(data?.providers ?? {})) ids.add(id);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(t("Could not read Pi models.json to check for endpoint ID conflicts", "无法读取 Pi models.json 检查接入 ID 冲突"), { cause: error });
  }
  return ids;
}

// The shared Pi runtime can retain a child's provider after session_shutdown. Never
// reopen that session's vault or revive a credential that has since been edited away.
function resolveAfterShutdown(path: string, keyPath: string, id: string, fingerprint: string) {
  const temporary = new VaultSession();
  try {
    const { config } = loadConfig(path);
    const current = config.providers.find((entry) => entry.id === id);
    if (!current || !current.auth || current.auth === "missing" || config.vault?.mode !== "local") return;
    if (JSON.stringify([current, config.vault]) !== fingerprint) return;
    temporary.unlockLocal(config.vault, keyPath);
    return temporary.decrypt(config.vault, current, current.auth);
  } catch {
    return undefined; // Missing, unreadable or invalid config/key: leave the provider unconfigured.
  } finally {
    temporary.lock();
  }
}

export default function modelSetup(pi: ExtensionAPI) {
  // Keep the original data directory so existing configs and keys still load.
  const agentDirectory = getAgentDir();
  const directory = join(agentDirectory, "model-workbench");
  const path = join(directory, "config.json");
  const keyPath = join(directory, "vault.key");
  const registered = new Map<string, string>();
  const vault = new VaultSession();
  let shutDown = false;
  pi.on("session_shutdown", () => { shutDown = true; vault.lock(); });

  function sync(config: Config, report: (message: string) => void, inUse?: (id: string) => boolean): string[] {
    const header = config.vault;
    const unlocked = vault.isUnlocked(header);
    if (!unlocked) vault.lock();
    const reserved = config.providers.length ? reservedIds(agentDirectory) : new Set<string>();
    const enabled = config.providers.filter(({ id, models, auth }) => {
      if (!models.length || (auth !== null && (auth === "missing" || !unlocked))) return false;
      if (!reserved.has(id) && !(!registered.has(id) && inUse?.(id))) return true;
      report(t(`Endpoint ${id} was not registered because its ID is already in use.`, `接入 ${id} 的 ID 已被占用，未注册。`));
      return false;
    });
    const wanted = new Set(enabled.map(({ id }) => id));
    const changed: string[] = [];
    for (const id of registered.keys()) {
      if (!wanted.has(id)) {
        pi.unregisterProvider(id);
        registered.delete(id);
        changed.push(id);
      }
    }
    for (const provider of enabled) {
      const { id, api, auth, headers, anthropicAuth, compat } = provider;
      const baseUrl = requestBaseUrl(api, provider.baseUrl);
      const fingerprint = JSON.stringify([provider, auth && header]);
      if (registered.get(id) === fingerprint) continue;
      const models = provider.models.map((model) => ({
        ...model, provider: id, api, baseUrl, headers, ...(compat ? { compat } : {}),
        cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }));
      pi.registerProvider(createProvider({
        id, baseUrl, headers, models, api: { [api]: transports[api]() },
        auth: { apiKey: {
          name: "Model Setup",
          async resolve() {
            let apiKey: string | undefined;
            if (auth === null) apiKey = "local";
            else if (header && auth !== "missing") {
              apiKey = shutDown && header.mode === "local"
                ? resolveAfterShutdown(path, keyPath, id, fingerprint)
                : vault.decrypt(header, provider, auth);
            }
            if (!apiKey) return;
            if (anthropicAuth === "bearer") {
              return { auth: { headers: { authorization: `Bearer ${apiKey}`, "x-api-key": null }, baseUrl }, source: "Model Setup" };
            }
            return { auth: { apiKey, baseUrl }, source: "Model Setup" };
          },
        } },
      }));
      registered.set(id, fingerprint);
      changed.push(id);
    }
    return changed;
  }

  function loadLocalVault(config: Config): string | undefined {
    if (config.vault?.mode !== "local" || !config.providers.some(({ auth }) => auth !== null && auth !== "missing")) {
      vault.lock();
      return;
    }
    try {
      vault.unlockLocal(config.vault, keyPath);
    } catch (error) {
      return error instanceof Error ? error.message : t("Local key unavailable", "本地密钥不可用");
    }
  }

  let language = DEFAULT_LANGUAGE as Config["language"];
  try {
    const { config } = loadConfig(path);
    language = config.language;
    withLanguage(language, () => {
      const warning = loadLocalVault(config);
      if (warning) console.error(`[model-setup] ${warning}`);
      sync(config, (message) => console.error(`[model-setup] ${message}`));
    });
  } catch (error) {
    console.error(`[model-setup] ${path}: ${error instanceof Error ? error.message : "Could not load config"}`);
  }

  let open = false;
  function registerCommand() {
    pi.registerCommand("model-setup", {
      description: withLanguage(language, () => t("Add API endpoints and import models", "添加 API 接入并导入模型")),
      handler,
    });
  }
  const handler: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] = async (_args, ctx) => withLanguage(language, async () => {
      if (!ctx.hasUI) return;
      if (open) {
        ctx.ui.notify(t("Model Setup is already open.", "模型配置菜单已经打开。"), "warning");
        return;
      }
      open = true;
      try {
        const loaded = loadConfig(path);
        setLanguage(loaded.config.language);
        let source = loaded.source;
        const syncRuntime = async (config: Config) => {
          const providers = sync(config, (message) => ctx.ui.notify(message, "warning"), (id) => !!ctx.modelRegistry.getProvider(id));
          if (providers.length) {
            await ctx.modelRegistry.refresh({ providers, allowNetwork: false, signal: AbortSignal.timeout(5000) });
          }
        };
        const warning = loadLocalVault(loaded.config);
        if (warning) ctx.ui.notify(warning, "warning");
        await syncRuntime(loaded.config);
        await runModelSetup(ctx, loaded.config, {
          path, vault: { session: vault, keyPath },
          async commit(next) {
            source = saveConfig(path, next, source);
            if (language !== next.language) {
              language = next.language;
              setLanguage(language);
              registerCommand();
            }
            await syncRuntime(next);
          },
        });
      } catch (error) {
        ctx.ui.notify(`${path}: ${error instanceof Error ? error.message : t("Operation failed", "操作失败")}`, "error");
      } finally {
        open = false;
      }
    });
  registerCommand();
}
