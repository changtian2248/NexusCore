# 8.2 cc-haha 原生续接 `SESSION_NOT_FOUND` 专项黑盒探针

日期：2026-12-21。方法：**纯黑盒**调用已安装的官方 sidecar 二进制（`claude-sidecar-x86_64-unknown-linux-gnu cli --app-root <binaries>`）配合本地零成本 Anthropic SSE 桩与隔离 `CLAUDE_CONFIG_DIR`；**未克隆、未读取 cc-haha 源码**。

## 对照结果（完整原始输出见 `probe-result.json`）

| 轮次 | 工作区 | `--resume` 传参 | 结果 | `session_id` |
|---|---|---|---|---|
| `t1_init` | `ws-a` | 无 | `status: 0` | `eca7f58b-05d2-452d-95d2-2014cfbd16da` |
| `t2_same_cwd_bare` | `ws-a` | 裸传 ID | `status: 0` | 同上 |
| `t3_cross_cwd_bare` | `ws-b` | 裸传 ID | **`status: 1`** | `No conversation found with session ID: eca7f58b-...` |
| `t4_cross_cwd_path_1` | `ws-b` | `resumeArg()` transcript 路径 | `status: 0` | 同上 |
| `t5_cross_cwd_path_2` | `ws-a` | `resumeArg()` transcript 路径 | `status: 0` | 同上 |
| `t6_cross_cwd_path_3` | `ws-b` | `resumeArg()` transcript 路径 | `status: 0` | 同上 |

## 根因与责任边界

1. **责任在对方闭源二进制的按目录查找策略**：cc-haha sidecar 裸传 `--resume <id>` 时只在 `CLAUDE_CONFIG_DIR/projects/<当前 cwd slug>/` 下查找，不会跨项目目录查找；任务隔离把工作区从 `ws-a` 切到 `ws-b`（或收尾切回）必然复现 `No conversation found with session ID`。
2. **NexusCore 侧修复已验证生效**：`apps/server/src/adapters/common/claude-transcript.ts` 的 `resumeArg()` 跨 `projects/*` 定位 `<id>.jsonl` 后按路径传递 `--resume`，在不重启、不换 ID、不触发降级的前提下连续完成 **3 轮跨工作区续接（`ws-b → ws-a → ws-b`）**，原生 `session_id` 保持不变。
3. **如实保留的阻塞边界**：本地未提供真实 `providers.json` 与付费账号，本次黑盒探针仅证明 CLI 续接协议层根因与修复有效，不冒充真实远端 `cc-haha` 供应商端到端验证。
