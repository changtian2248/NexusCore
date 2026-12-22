# 参与开发 / Contributing

中文在前，English below.

## 环境

Node.js 24+、pnpm 12（版本见 `packageManager`）。桌面壳另需 Rust stable；
Linux 还要 WebKitGTK 4.1 开发包，清单在 `.github/workflows/build-linux.yml`。

```bash
pnpm install --frozen-lockfile
pnpm check     # typecheck + 全部测试 + 构建，一条命令，红了就是红了
```

干净副本直接跑就行，不用先手动构建任何包。细节和 CI 怎么拆步见 `docs/CI.md`。

## 规矩

- **诚实状态**：没验证过的标未验证，mock 的结果不许写成端到端，未验证的
  执行器不许标 ready 或推荐。这是这个仓库最硬的一条。
- **CLI 和桌面同权**：桌面 UI 是壳，业务在服务端。新功能要同步 CLI 命令、
  中英手册（`scripts/cli-docs.mjs` 现生成）和双语文案，术语对
  `docs/I18N_GLOSSARY.md`。
- **测试跟着改动走**：修 bug 先写能复现的回归，flaky 不许靠重试掩盖——
  先查是不是产品 bug，2026-12-21 的 CLI 判死忙服务端就是这么挖出来的。
- **不碰真实数据**：测试一律注入临时数据目录；探针只读、脱敏，规矩在
  `scripts/probes/`。凭据不进仓库、日志和报告。
- **第三方执行器只调用不内嵌**：尤其 cc-haha，不复制、不随包分发它的代码
  或二进制，也不拿它的源码当实现依据。

提交信息用中文或英文都行，说清改了什么和为什么。PR 要过双平台 CI 门禁。

## English

Node.js 24+ and pnpm 12 (see `packageManager`); the desktop shell also needs
Rust stable, and Linux needs the WebKitGTK 4.1 dev packages listed in
`.github/workflows/build-linux.yml`. `pnpm install --frozen-lockfile && pnpm
check` works from a clean copy.

The hard rules: unverified stays labelled unverified, and mock results never
pass as end-to-end. The desktop UI is a shell over the server, so new features
ship with a CLI command and both languages. Fixes come with a regression test
that reproduces the bug. Tests use temporary data directories only, and
third-party harnesses are called, never embedded or redistributed.
