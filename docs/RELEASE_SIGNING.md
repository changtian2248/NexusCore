# NexusCore 正式发布签名与验签流程

更新日期：2026-12-22。

## 一句话状态

- **Ed25519 自签名发布链（安装包 + 更新包 + `SHA256SUMS` + `update-manifest.json`）**：**已打通并真验**（零外部依赖，工具在 [sign-release.mjs](../scripts/package/sign-release.mjs)，公钥已入库 [release-ed25519.pub](../packaging/signing/release-ed25519.pub)，指纹 `c3a37179642a7e88`）。
- **Windows Authenticode 代码签名（消除 SmartScreen 提示）**：**阻塞**（当前无商业 EV/OV 代码签名证书或 Azure Trusted Signing 账号；CI 工作流已预留接线）。
- **CI 正式密钥托管**：工作流已接 `secrets.NEXUSCORE_RELEASE_ED25519_PRIVATE_KEY`（未配置时诚实标记 `signed: false`；配置后自动签名并拿库内公钥复验）。

## 1. 密钥体系与入库内容

| 文件 | 是否入库 | 用途 |
|---|---|---|
| `packaging/signing/release-ed25519.pub` | 是（公开） | Ed25519 SPKI 公钥，用于验签安装包、更新包与 `update-manifest.json` |
| `packaging/signing/release-ed25519.json` | 是（公开） | 指纹、算法、状态、CI Secret 名与轮换提示 |
| `release-ed25519.key` | **绝不入库** | Ed25519 PKCS#8 私钥（权限 `0600`），本机初始自签私钥置于 `~/.nexuscore-secrets/nexuscore-release/release-ed25519.key`（目录 `0700`） |

`sign-release.mjs keygen` 会主动拒绝在任何 Git 工作树内生成私钥，`.gitignore` 也已追加 `*.key`、`*.pfx`、`*.p12`、`release-ed25519.key` 双重兜底。

## 2. 私钥保管与轮换规矩

1. **绝不进仓库、绝不进日志、绝不进对话或截图**；脚本任何输出只含文件路径与 16 位公钥指纹。
2. **离线冷备**：正式公开发版前，建议在离线环境重新执行 `keygen` 生成长期主密钥（或存入硬件安全模块 / YubiKey / 加密 KeePassXC 库），替换 `packaging/signing/release-ed25519.pub` 与 `release-ed25519.json` 并更新 `CHANGELOG.md`。
3. **CI 注入方式**：把私钥 PEM 全文放入 GitHub Repository / Environment Secret `NEXUSCORE_RELEASE_ED25519_PRIVATE_KEY`（仅受保护 tag/release 环境可见），CI 通过 `--private-key-env` 直接在内存中加载，**不落盘到工作区**。
4. **轮换与吊销**：换新密钥时先在新版里双公钥过渡一个版本，确认旧客户端升级后再移除旧公钥；若私钥疑似泄露，立即撤销 CI Secret、发布新公钥并重签最新安全版。

## 3. 安装包与更新包签名 / 验签链路

```bash
# 1) 在仓库外生成密钥对（脚本拒绝写入 git 工作树）
node scripts/package/sign-release.mjs keygen /path/outside/repo/nexuscore-release

# 2) 查看入库公钥指纹
node scripts/package/sign-release.mjs fingerprint packaging/signing/release-ed25519.pub

# 3) 对发布目录里的安装包 / 便携包 / 更新包执行签名，生成 SHA256SUMS、*.sig.json 和签名版 update-manifest.json，并当场自验
node scripts/package/sign-release.mjs sign-release \
  --dir dist-package/linux \
  --version 0.1.0 \
  --platform linux-x64 \
  --commit "$(git rev-parse --short HEAD)" \
  --private-key /path/outside/repo/nexuscore-release/release-ed25519.key

# CI 场景：从环境变量读私钥（不落盘）
node scripts/package/sign-release.mjs sign-release \
  --dir dist-package/linux \
  --version "$VERSION" \
  --platform linux-x64 \
  --commit "$COMMIT" \
  --private-key-env NEXUSCORE_RELEASE_ED25519_PRIVATE_KEY

# 4) 用户侧 / CI / 更新器校验（同时校清单签名、指纹、SHA256SUMS、逐包大小与哈希及 .sig.json）
node scripts/package/sign-release.mjs verify-release \
  --dir dist-package/linux \
  --public-key packaging/signing/release-ed25519.pub
```

`update-manifest.json`（schema `nexuscore.update_manifest.v1`）包含 `version`、`platform`、`commit`、`channel`、`built_at`、`signer_fingerprint`、`artifacts[]`（区分 `installer` / `portable` / `update` / `checksums`）以及规范化 JSON 的 `ed25519_signature_base64`。任何 1 字节篡改（安装包、更新包、`SHA256SUMS` 或清单本身）、缺签名、文件名不匹配或公钥指纹不匹配均返回非零退出码 `1`。

## 4. CI 接线

- **[build-linux.yml](../.github/workflows/build-linux.yml)**：构建 `.deb` / AppImage 并通过干净 HOME CLI 验收后，若配置了 `secrets.NEXUSCORE_RELEASE_ED25519_PRIVATE_KEY` 则自动执行 `sign-release` + `verify-release`（拿库内 `packaging/signing/release-ed25519.pub` 复验），连同 `*.sig.json` 与 `update-manifest.json` 一并上传；未配置时明确输出 `notice` 且保留未签名口径。
- **[build-windows.yml](../.github/workflows/build-windows.yml)**：
  1. 预留可选 Authenticode 步（读取 `NEXUSCORE_WIN_CERT_PFX_BASE64` 与 `NEXUSCORE_WIN_CERT_PASSWORD`，临时落盘至 `RUNNER_TEMP` 调 `signtool.exe` 签名 + `/pa /all` 验签，`finally` 立即删 PFX）；缺失时输出阻塞 notice。
  2. 同款 Ed25519 `sign-release` + `verify-release` 步（读取 `NEXUSCORE_RELEASE_ED25519_PRIVATE_KEY`），上传 `*.sig.json`、`update-manifest.json` 与 `SHA256SUMS`。
- **日常门禁**：`apps/server/test/stage9-release-signing.test.ts` 每次跑 `pnpm check` 都会用临时密钥真跑完整签验与篡改拒绝用例。

## 5. 阻塞项与解锁条件

| 阻塞项 | 当前状态 | 解锁条件 |
|---|---|---|
| Windows Authenticode（SmartScreen 信任） | **阻塞** | 采购商业 OV/EV 代码签名证书（PFX base64 + 密码写入 `NEXUSCORE_WIN_CERT_PFX_BASE64` / `NEXUSCORE_WIN_CERT_PASSWORD`）或接入 Azure Trusted Signing，并在 Windows 构建 workflow 实跑验证 `signtool verify /pa /all` |
| macOS Developer ID 签名与公证（Gatekeeper 信任） | **阻塞** | 开通 Apple Developer Program（$99/年），生成 Developer ID Application 证书（配置 `APPLE_CERTIFICATE_P12_BASE64`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`），并在 `build-macos.yml` 实跑验证 `notarytool` 公证 + `stapler validate`；当前无证书默认 ad-hoc 签名并诚实标注 Gatekeeper 提示 |
| GitHub Actions 托管正式发布私钥 | 待配置 | 将（或轮换后的）私钥填入受保护 Release 环境的 `NEXUSCORE_RELEASE_ED25519_PRIVATE_KEY` Secret 并触发一次 tag/manual build 复验产物 |
| 桌面端自动更新器下载应用 | 待接入 | Astra/后续更新器实现按 `update-manifest.json` + 内置公钥验签后安装（本仓库已完成签名与验签格式/工具链） |
| Linux GPG / cosign 双轨签名 | 可选后续 | 需发行版 apt 源或外部信标时再叠加 |

## 6. 实证记录

见 [docs/evidence/stage9-release-signing/result.json](./evidence/stage9-release-signing/result.json)：使用仓外真实私钥对模拟安装包（`.deb`）与更新包（`.tar.gz`）完成 `sign-release`（文件与 `--private-key-env` 双路径）和 `verify-release`（对照库内 `packaging/signing/release-ed25519.pub`），并实测 4 类篡改/错钥全被拒绝（exit 1），全输出零私钥内容泄露。
