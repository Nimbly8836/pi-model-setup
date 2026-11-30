import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Input, CURSOR_MARKER, truncateToWidth } from "@earendil-works/pi-tui";
import type { Config, Endpoint } from "./config.ts";
import { t, translator } from "./i18n.ts";
import { validApiKey, type VaultHeader, VaultSession } from "./vault.ts";

export interface LocalVault {
  session: VaultSession;
  keyPath: string;
}

export interface CredentialEdit {
  auth: Endpoint["auth"];
  header: VaultHeader | null;
}

async function secret(ctx: ExtensionCommandContext, title: string): Promise<string | undefined> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify(t("Enter credentials in the Pi terminal only, not through RPC or chat.", "凭据只能在 Pi 终端界面录入，不会通过 RPC 或聊天输入传递。"), "warning");
    return;
  }
  const text = translator();
  return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
    const input = new Input();
    const finish = (value: string | undefined) => {
      input.setValue("");
      done(value);
    };
    input.onSubmit = finish;
    input.onEscape = () => finish(undefined);
    return {
      get focused() { return input.focused; },
      set focused(value: boolean) { input.focused = value; },
      invalidate() {},
      dispose() { input.setValue(""); },
      handleInput(data: string) {
        input.handleInput(data);
        tui.requestRender();
      },
      render(width: number) {
        const mask = theme.fg("dim", input.getValue() ? "••••••••" : text("[Hidden input]", "［隐藏输入］"));
        return [title, `${input.focused ? CURSOR_MARKER : ""}${mask}`, text("Enter Confirm · Esc Cancel", "Enter 确认 · Esc 取消")].map((line) => truncateToWidth(line, width));
      },
    };
  }, { blocked: { kind: "auth", message: title } });
}

export async function migratePasswordVault(ctx: ExtensionCommandContext, config: Config, local: LocalVault): Promise<Config | undefined> {
  const header = config.vault;
  if (header?.mode !== "password") return;
  const password = await secret(ctx, t("Enter the old master password (one-time migration)", "输入旧主密码（仅本次；之后自动启用）"));
  if (password === undefined) return;
  const legacy = new VaultSession();
  try {
    if (!await legacy.unlockPassword(header, password)) {
      ctx.ui.notify(t("Wrong old password, or the vault is damaged.", "旧主密码不正确，或保险库已损坏。"), "warning");
      return;
    }
    const recovered = config.providers.map((provider) => {
      const { auth } = provider;
      if (!auth || auth === "missing") return { provider };
      const value = legacy.decrypt(header, provider, auth);
      if (value === undefined) throw new Error(t(`Legacy key for ${provider.id} is damaged. No keys were migrated.`, `${provider.id} 的旧凭据损坏，未迁移任何凭据`));
      return { provider, value };
    });
    const vault = local.session.initializeLocal(local.keyPath);
    const providers = recovered.map(({ provider, value }) => value === undefined ? provider
      : { ...provider, auth: local.session.encrypt(vault, provider, value) });
    return { ...config, vault, providers };
  } finally {
    legacy.lock();
  }
}

export async function editCredential(
  ctx: ExtensionCommandContext, local: LocalVault, header: VaultHeader | null,
  target: Pick<Endpoint, "id" | "api" | "baseUrl">, current?: Endpoint,
): Promise<CredentialEdit | undefined> {
  const { ui } = ctx;
  const canKeep = current && current.api === target.api && current.baseUrl === target.baseUrl && current.auth !== "missing";
  const keep = current?.auth ? t("Keep saved API key", "保留已有 API Key") : t("Keep no authentication", "保留无鉴权");
  const replace = t("Enter API key (encrypted locally)", "直接输入 API Key（本地加密）");
  const keyless = t("No authentication (local service)", "无鉴权（本地服务）");
  let status = "";
  if (current?.auth === "missing") status = t(" · Re-enter the legacy key", " · 旧版凭据需要重新录入");
  else if (current?.auth && !canKeep) status = t(" · URL or protocol changed; the old key cannot be reused", " · 地址或协议已变更，不能沿用原 Key");
  const choice = await ui.select(`${t("Authentication", "鉴权方式")}${status}`, [...(canKeep ? [keep] : []), replace, keyless]);
  if (choice === keep && canKeep) return { auth: current.auth, header };
  if (choice === keyless) {
    if (current?.auth && current.auth !== "missing" && !await ui.confirm(t("Remove API key?", "移除 API Key？"), t("The saved key will no longer be used for this endpoint.", "保存后不再使用此接入的原凭据。"))) return;
    return { auth: null, header };
  }
  if (choice !== replace) return;
  if (header?.mode === "password") {
    ui.notify(t("Choose Migrate legacy keys in the main menu first. No password is needed after migration.", "请先在主菜单选择「迁移旧版凭据」；以后不需要主密码。"), "warning");
    return;
  }
  if (header) {
    try {
      local.session.unlockLocal(header, local.keyPath);
    } catch (error) {
      ui.notify(error instanceof Error ? error.message : t("Cannot unlock vault.key", "无法解锁 vault.key"), "warning");
      return;
    }
  }
  const url = new URL(target.baseUrl);
  const hostname = url.hostname.replace(/\.$/, "");
  const loopback = hostname === "localhost" || hostname === "[::1]" || /^127\./.test(hostname) && /^\d+(?:\.\d+){3}$/.test(hostname);
  if (url.protocol === "http:" && !loopback && !await ui.confirm(t("Use unencrypted HTTP?", "使用未加密的 HTTP？"), t("This is not a loopback address. The API key will be sent unencrypted; HTTPS is recommended.", "这个地址不是本机，API Key 在传输时不会被加密。建议改用 HTTPS。"))) return;
  const apiKey = (await secret(ctx, t(`Enter the API key for ${target.id} (hidden)`, `输入 ${target.id} 的 API Key（不回显）`)))?.trim();
  if (apiKey === undefined) return;
  if (!validApiKey(apiKey)) {
    ui.notify(t("API key must be non-empty printable ASCII with no whitespace.", "API Key 必须是非空、无空白字符的可打印 ASCII 文本。"), "warning");
    return;
  }
  try {
    const active = header ?? local.session.initializeLocal(local.keyPath);
    return { auth: local.session.encrypt(active, target, apiKey), header: active };
  } catch (error) {
    ui.notify(error instanceof Error ? error.message : t("Cannot save the API key", "无法保存 API Key"), "warning");
  }
}
