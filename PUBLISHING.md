# 发布 Pi Model Setup

Pi 插件目录通过 npm 的 `pi-package` 关键字发现这个包。首发版本为 `0.0.1`；不需要构建产物。

## 首次发布：推送 `v0.0.1`

1. 在 npmjs.com 对账号启用 2FA，核对包名还未被占用。创建短时的 Granular Access Token；包权限选择 **Read and write (stage only)**，不用开启 Bypass 2FA。如果尚未建包、不能把 token 限定到 `pi-model-setup`，仅在首发期间使用允许创建该包的权限，发布后立即撤销。
2. 把 token 保存到 [GitHub 仓库](https://github.com/Nimbly8836/pi-model-setup) 的 **Settings → Secrets and variables → Actions**，Repository secret 名设为 `NPM_BOOTSTRAP_TOKEN`。不要把 token 写入文件或聊天。
3. 核对改动并提交、推送代码。不要提交本地配置、`.env` 或 `vault.key`。确认 `package.json` 是 `0.0.1`，然后推送标签：

   ```sh
   git tag v0.0.1
   git push origin v0.0.1
   ```

4. Actions 跑完检查后把 `0.0.1` 提交到 npm 暂存区。到 npmjs.com 的 **Staged Packages** 页面点击 **Approve** 并完成 2FA，版本才会公开。批准后，删除 GitHub 上的 `NPM_BOOTSTRAP_TOKEN` 并在 npm 撤销它。整个过程不需要本机运行 `npm publish`。

## 用 GitHub Actions 自动发布后续版本

首发公开后，在 npm 的包设置中添加 **Trusted Publisher → GitHub Actions**：Owner 填 `Nimbly8836`，Repository 填 `pi-model-setup`，Workflow filename 填 `publish.yml`，GitHub Environment 留空，并勾选 **Allow npm publish**。后续发布走 OIDC，不再需要 token 或网页审批。

同步 `package.json`、`package-lock.json`、`CHANGELOG.md` 并提交后，推送与版本一致的标签，例如：

```sh
git tag v0.0.2
git push origin v0.0.2
```

工作流只在推送版本标签时尝试发布。普通分支提交或 PR 不会发布。标签必须为 `vX.Y.Z` 且与 `package.json` 一致，测试通过才会发布。建议用 GitHub 的标签规则限制 `v*` 的创建权限。

## 安装发布版本

```sh
pi install npm:pi-model-setup
```

也可直接从 GitHub 安装：`pi install git:github.com/Nimbly8836/pi-model-setup`。GitHub 安装本身不会让插件被 npm 目录索引。
