# Pi Model Setup

[English](../README.md)

给 Pi 添加 API 接入，批量导入模型，并在有可靠数据时补齐参数。

## 安装和使用

```sh
pi install npm:pi-model-setup
```

如果要从源码试用，在项目根目录运行 `pi --no-extensions -e ./src/index.ts`。已使用 Pi 1.7.0 测试。

1. 打开 `/model-setup`，按 `N` 新建接入。给接入取一个唯一 ID（例如 `my-gateway`），选择协议、输入 Base URL，并录入 Key。无需鉴权的本地服务可选择无鉴权（Pi 的请求可能使用占位值 `local`）。
2. 进入接入后按 `F` 拉取模型列表，输入文字搜索，`Space` 勾选，`Ctrl+A` 选中当前结果里已就绪的项，`Ctrl+X` 清空。按 `Enter` 导入；待补全项可手填或跳过。
3. 回到 Pi 主界面，用 `/model` 选择模型。导入不会覆盖已有模型或自动切换。上游不提供列表时，进入接入按 `N` 手动添加。

总览按 `L` 切换简体中文，`D` 或 `Delete` 删除选中的接入（须确认）。列表按 `/` 搜索，编辑模型后按 `Ctrl+S` 保存。可修改显示名以区分同模型在不同接入下的配置。在 **上下文窗口** 一行按 `←`/`→` 切换常用档位（32,768 / 65,536 / 128,000 / 200,000 / 262,144 / 1,000,000 tokens），按 `Enter` 仍可输入精确值。档位仅供手动选择，不会自动套用，也不代表服务商上限。

## 上游兼容性与计费

- OpenAI 兼容服务通常使用 `https://example.com/v1` 一类 Base URL，模型发现请求为 `<Base URL>/models`。Anthropic 默认请求 `/v1/models`；Base URL 带或不带末尾 `/v1` 均可。
- 在接入内按 `O` 设置高级选项。例如 `{"headers":{"X-Title":"My Pi"},"modelsPath":"/api/tags"}`。自定义请求头以明文保存，只能填写非机密值；Key 必须通过隐藏输入保存。仅 Anthropic 可设 `"anthropicAuth":"bearer"`；默认使用 `x-api-key`。模型发现支持 `data`、`models` 或顶层数组。`modelsPath` 只影响列表，不会改变对话协议，也不转发重定向。
- 编辑模型时按 `C` 设置价格（美元 / 百万 token），如 `{"input":1.5,"output":4}`，可选 `cacheRead` 和 `cacheWrite`；输入 `null` 清除。未填写时 Pi 的费用估算为 0，与账单无关。

## 模型参数从哪里来

**上下文窗口**是总 token 预算；**最大输出**是模型单次生成的 token 上限。批量导入时按以下顺序取值：

1. **本地预设**：接入专用的 `my-gateway/fast` 优先于全局的 `fast`。可以直接填数值，也可以引用 Pi 目录，例如 `{"fast":"openai/gpt-4.1"}`。实际请求仍然使用原模型 ID `fast`。
2. **上游模型列表**：没设预设时，优先用接入自己返回的字段，例如 `context_window`、`context_length`、`max_output_tokens` 或 `max_completion_tokens`。
3. **Pi 模型目录**：有可靠匹配时，只补上游缺失的字段。插件读取 Pi 当前的模型注册表。Pi 自带一份目录，也可以从 [pi.dev/models](https://pi.dev/models) 更新；[Pi 的目录生成器](https://github.com/earendil-works/pi/tree/main/packages/ai/catalog) 整合 models.dev、各服务商目录和 Pi 自己的修正。界面会标明来源；目录值不是你的接入实测上限。

缺参数或数值冲突时，模型会标为「待补全」，可手填或跳过。插件不会试发请求测上限，也不会用固定值猜测。可以输入精确 token 数，也可以用 `200k` 或 `1m`。模型保存后不会随上游或目录自动改动；可以手动编辑或重新应用预设。

## 凭据与备份

配置默认存放在 `~/.pi/agent/model-workbench/`，遵循 `--agent-dir`。API Key 用 AES‑256‑GCM 加密，单独保存在 `vault.key` 的主密钥用来解密。Linux/macOS 要求 `vault.key` 是当前用户拥有的私有普通文件（通常为 `0600`）。Windows 使用 Windows PowerShell 和当前用户的 DPAPI 加密主密钥，并要求支持硬链接的文件系统（如 NTFS）；不能直接跨账号或系统复制 Windows 的 `vault.key` 来解密。

请仅通过 Pi 的终端隐藏输入录入 Key。远程服务建议用 HTTPS。更换地址或协议后须重新录入 Key，已有高级选项也不会带到新地址。请勿共享配置和密钥文件。若丢失密钥，优先从备份恢复；无法恢复时，退出 Pi 并备份配置，将顶层 `vault` 设为 `null`，将对象形式的 `auth` 改为 `"missing"`（不动 `auth: null`），移走损坏的 `vault.key`，然后重新录入各接入的 Key。

开发测试用 `npm run typecheck`、`npm run test:coverage` 和 `npm run test:smoke`（Linux PTY）。发布见 [PUBLISHING.md](../PUBLISHING.md)。MIT 许可。
