# 性能优化复测报告（2026-12-22）

基线快照：[baseline.json](./baseline.json)（改前 `d405d8c`）。  
复测快照：[after.json](./after.json)（改后同口径同机复测）。  
复现脚本：[bench.mjs](./bench.mjs)、[theme-static-bench.mjs](./theme-static-bench.mjs)。

## 测试环境

- 主机：Linux x86_64，4 vCPU（`nproc = 4`），Node.js `v24.22.1`
- 数据规模：2,000 会话（`user_chat` / `mission_internal`）、6,000 事件、10,000 `usage_receipts`（含 `config_snapshot_json` 与池标签）
- 主题口径：`navigator.hardwareConcurrency = 2`、`motionIntensity = 2`、`powerSaver = false`、1280×820 DPR=1

## 前后对比总表

| 维度 | 指标 | 基线 | 改后 | 变化 |
|---|---|---:|---:|---:|
| 服务端启动 | 冷启动到 `listening`（中位） | 782.36 ms | 761.71 ms | -2.6% |
| 服务端启动 | 冷启动到 `/api/v1/health` 200（中位） | 792.98 ms | 778.18 ms | -1.9% |
| 服务端空闲 | 单核 CPU%（2.5s 采样） | 0.4% | 0.4% | 0.0% |
| 服务端空闲 | 常驻内存 RSS / 峰值 RSS | 150.48 MB | 145.88 MB | -3.1% |
| CLI 冷启动 | `version --json`（5 次中位） | 269.04 ms | 135.23 ms | **-49.7%** |
| CLI 冷启动 | `--help`（5 次中位） | 268.42 ms | 143.35 ms | **-46.6%** |
| CLI 冷启动 | `server status`（未启动，5 次中位） | 281.39 ms | 138.47 ms | **-50.8%** |
| 会话列表（SQL） | `sessions_user_chat` avg / p95 | 5.514 / 8.366 ms | 5.230 / 10.837 ms | -5.2% / +29.5%（消除 temp B-tree） |
| 会话列表（SQL） | `sessions_all` avg / p95 | 6.504 / 7.485 ms | 5.920 / 8.486 ms | -9.0% / +13.4%（消除扫描+temp B-tree） |
| 会话列表（SQL） | `sessions_by_mission` avg / p95 | 0.377 / 0.411 ms | 0.322 / 0.372 ms | -14.6% / -9.5% |
| 会话列表（HTTP） | `GET /api/v1/sessions` avg / p95 | 41.753 / 74.702 ms | 37.066 / 69.892 ms | -11.2% / -6.4% |
| 会话列表（HTTP） | `GET /api/v1/sessions?include_mission=1` avg / p95 | 42.905 / 61.849 ms | 27.763 / 51.539 ms | **-35.3%** / -16.7% |
| 账本查询（SQL） | `receipts_recent_100` avg / p95 | 0.887 / 1.013 ms | 0.761 / 1.319 ms | -14.2% / +30.2% |
| 账本查询（SQL） | `receipts_status_100` avg / p95 | 8.545 / 11.488 ms | 0.792 / 1.728 ms | **-90.7% / -85.0%** |
| 账本查询（SQL） | `receipts_session_100` avg / p95 | 7.010 / 7.787 ms | 0.112 / 0.151 ms | **-98.4% / -98.1%** |
| 账本查询（SQL） | `receipts_mission_100` avg / p95 | 2.576 / 3.763 ms | 0.755 / 0.902 ms | **-70.7% / -76.0%** |
| 账本查询（SQL） | `ledger_summary` avg / p95 | 170.806 / 252.049 ms | 18.518 / 19.406 ms | **-89.2% / -92.3%** |
| 账本查询（HTTP） | `GET /api/v1/budget/ledger` avg / p95 | 334.701 / 1449.518 ms | 24.315 / 26.201 ms | **-92.7% / -98.2%** |
| 账本查询（HTTP） | `GET /api/v1/budget/receipts?limit=100` avg / p95 | 8.008 / 11.631 ms | 5.308 / 5.796 ms | **-33.7% / -50.2%** |
| 数据库体积 | 2k 会话 + 10k 收据 SQLite 文件 | 11.43 MB | 14.64 MB | +28.1%（新增 9 个复合索引代价） |
| 打包体积 | `renderer/dist` | 6.586 MB | 3.829 MB | **-41.9%** |
| 打包体积 | `server/dist`（全量 / 仅运行时） | 12.142 / 8.926 MB | 9.395 / 6.175 MB | **-22.6% / -30.8%** |
| 打包体积 | `contracts/dist`（全量 / 仅运行时） | 2.122 / 0.408 MB | 2.122 / 0.408 MB | 0.0%（打包脚本剔除 `.js.map`/`.d.ts`） |
| 打包体积 | `nexus-theme-ember` 单主题 | 5.114 MB | 2.357 MB | **-53.9%** |
| 打包体积 | 合并应用产物（全量） | 20.884 MB | 15.380 MB | **-26.4%** |
| 打包体积 | 合并安装包运行时（剔除 `.js.map`/`.d.ts`） | 15.954 MB（改前全量 20.884 MB） | **10.446 MB** | **-34.5%**（相对改前全量 **-50.0%**） |
| 主题双核（mock DOM） | `plain` mode / wakeups/s | `static` / 0 | `static` / 0 | 0 |
| 主题双核（mock DOM） | `abyss` mode / wakeups/s | `low` / 1.9 | `low` / 1.9 | 0 |
| 主题双核（mock DOM） | `ember` mode / wakeups/s | `low` / 16.1（rAF 81 次） | `low` / 8.1（rAF 1 次） | **-49.7%** |
| 主题双核（mock DOM） | `ember` 10s transform 写 / clearRect / 渐变 / stroke | 243 / 243 / 246 / 246 | 242 / 240 / 245 / 245 | 微降（保持同节奏） |

> 注：`receipts_view_100` 单行微基准在脚本中仍调用单条 `receiptView(store, row)`（4.537 → 4.965 ms），批量消除 N+1 后的真实效果体现在 HTTP `GET /api/v1/budget/receipts?limit=100`（8.008 → 5.308 ms，p95 11.631 → 5.796 ms）。

## 查询计划对比（7/7 消除 `USE TEMP B-TREE FOR ORDER BY`）

| 查询 | 改前 | 改后 |
|---|---|---|
| `sessions_user_chat` | `SEARCH sessions USING INDEX sessions_kind_idx` + `USE TEMP B-TREE` | `SEARCH sessions USING INDEX sessions_kind_updated_idx (kind=?)` |
| `sessions_all` | `SCAN sessions` + `USE TEMP B-TREE` | `SCAN sessions USING INDEX sessions_updated_idx` |
| `sessions_by_mission` | `SEARCH sessions USING INDEX sessions_mission_idx` + `USE TEMP B-TREE` | `SEARCH sessions USING INDEX sessions_mission_updated_idx (mission_id=?)` |
| `receipts_recent` | `SCAN usage_receipts USING INDEX usage_receipts_created_idx` + `USE TEMP B-TREE` | `SCAN usage_receipts USING INDEX usage_receipts_created_desc_idx` |
| `receipts_status` | `SEARCH usage_receipts USING INDEX usage_receipts_status_idx` + `USE TEMP B-TREE` | `SEARCH usage_receipts USING INDEX usage_receipts_status_created_idx (status=?)` |
| `receipts_session` | `SCAN usage_receipts USING INDEX usage_receipts_created_idx` + `USE TEMP B-TREE` | `SEARCH usage_receipts USING INDEX usage_receipts_session_created_idx (session_id=?)` |
| `receipts_mission` | `SEARCH usage_receipts USING INDEX usage_receipts_mission_idx` + `USE TEMP B-TREE` | `SEARCH usage_receipts USING INDEX usage_receipts_mission_created_idx (mission_id=?)` |

## 改动清单（零砍功能、零放宽测试）

1. **CLI 冷启动**：`apps/server/src/cli/main.ts` 将原本顶层急加载的 `@nexuscore/contracts`（`133.58 ms`，仅用于 `UI_PACK_THEME_IDS`）与 `db-guard.js` 改为仅在 `theme` / `db-*` 子命令内按需 `import()`。
2. **数据库索引与 N+1 消除**：
   - `apps/server/src/db.ts`：打开数据库后幂等创建 9 个与排序一致的复合索引（不改 `schema_migrations` 版本号，保持 v22 兼容），新增 `lastSeqBySession()` 批量查询。
   - `apps/server/src/runtime.ts`：`listSessions` / `listSessionsIncludingArchived` / `listAllSessions` 改为一次批量查最大事件序号。
   - `apps/server/src/budget/ledger.ts`：新增分批（每批 500）的 `receiptPoolIdsBatch()`。
   - `apps/server/src/budget/views.ts`：新增 `receiptViews()`；将 `ledgerSummary()` 从“拉取最多 100,000 行 `SELECT *` 全量进内存并分 4 份数组”改为**单次 SQL 扫描**四维 `GROUP BY` 聚合后在内存折叠（不读 `config_snapshot_json` 等大列）。
   - `apps/server/src/routes.ts`：`GET /api/v1/budget/receipts` 改用 `receiptViews()`。
3. **打包体积**：
   - `apps/desktop/renderer/src/themes/ember/assets/boot/ember.mp4`：由 `1920x1080@60fps 3.36 Mbps`（`5,038,861 B`）重压为 `1280x720@30fps H.264 CRF 27 + AAC 64k + faststart`（`2,148,054 B`，`-57.4%`），时长保持 `12.000000 s`、保留音轨与 `10.800000 s` 单关键帧，SSIM `All = 0.991786`（Y `0.992750`）；因随包在 `renderer/dist` 和 `ui-packs` 中出现两次，安装包净省 **5.78 MB**。
   - `scripts/package/build-linux.sh`、`build-windows.ps1`、`build-macos.sh`：仅在打包 staging 目录剔除运行时不需要的 `*.js.map` 与 `*.d.ts`（开发目录完整保留），再省 **4.93 MB**。
4. **主题背景动画（双核口径）**：
   - `apps/desktop/renderer/src/themes/abyss/sky.ts`：缓存星图 `lastX` 与星云 `lastCloud`，坐标未变时跳过冗余 `style.transform` 写入。
   - `apps/desktop/renderer/src/themes/ember/field.ts`：`measure().at()` 改为二分查找；坐标未变跳过 `style.transform` 写入；不可见（`alpha <= 0.004`）跳过渐变与描边并按需清屏；缓存 `midStop` 颜色串；低频/双核模式改用单次 `setTimeout(..., 124)` 保持原有 ~8 FPS 节奏同时消除 `setTimeout + rAF` 双重唤醒。

## 诚实阻塞标注

- **真实浏览器主题帧率与浏览器进程树 CPU/内存**：容器内 `/opt/meta-chromium/chrome` 启动报 `Hatch WebGL domain policy is required for browser startup`，且系统无 `chromium`/`google-chrome`/`firefox`，故无法在本机采集真实 Chromium GPU/软光栅 FPS 与进程树 CPU/RSS。上表已如实改用受控 mock DOM 虚拟时钟直接运行仓库 `sky.ts` / `field.ts` / `atmosphere.ts` 源码采集调用次数；真实浏览器复测待 CI 或桌面真机补跑。
