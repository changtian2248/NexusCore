# 后台任务资源限流（工作包 9.5）

将低配机器保护从 UI 主题动效扩展到团队运行时（`TeamWorker`）、CT 使命调度（`MissionWorker`）和记忆 AutoDream（`MemoryAutomationWorker`）。

## 三档预设

| 档位 | 团队全局并发 | 每 Harness 并发 | 团队轮询 | 使命轮询 | AutoDream 轮询 | CPU 占空比预算 |
|---|---:|---:|---:|---:|---:|---:|
| `low_spec` | 1 | 1 | 1500 ms | 2000 ms | 15000 ms | 25% |
| `balanced` | 2 | 2 | 500 ms | 750 ms | 8000 ms | 50% |
| `performance` | 4 | 3 | 250 ms | 250 ms | 5000 ms | 100% |

硬件自动判定（`profile_mode = "auto"`）：`<= 2` 核或 `<= 4096 MB` → `low_spec`；`<= 4` 核或 `<= 8192 MB` → `balanced`；其余 → `performance`。手动切换后立即写入 `app_kv` 并同步 `b8.concurrency`（团队并发即时生效；轮询周期在重启或下次启动 worker 时按档位生效）。

## 双核实测数据（`taskset -c 0,1`，空队列同时跑三个后台 worker，窗口 5 秒）

- `performance`：`cpu_ms = 25.4`，单核占比 **0.51%**，`team_ticks = 20`，`mission_ticks = 20`，`autodream_ticks = 1`（共 41 次轮询/5s），RSS `156 MB`。
- `low_spec`：`cpu_ms = 20.7`，单核占比 **0.41%**，`team_ticks = 3`，`mission_ticks = 2`，`autodream_ticks = 0`（共 5 次轮询/5s，**唤醒频次下降 87.8%**），RSS `186 MB`（同进程第二次运行，堆未冷启清零）。

> **诚实边界**：上述数字为 Linux 云端容器双核绑核空队列实测，不替代真实核显笔记本在有并发模型/IO 负载下的发热与卡顿体验复核。

## 接口、CLI 与视图交接点

- `GET /api/v1/ops/resource-budget` ↔ `nexuscore ops resource-budget`
- `PUT /api/v1/ops/resource-budget` ↔ `nexuscore ops resource-budget-set --profile <auto|low_spec|balanced|performance>`
- **视图交接点（Astra）**：设置页性能区新增“后台资源档位”选择器，展示 `detected_profile`、`effective_profile`、`hardware` 和三类 worker 限流参数。
