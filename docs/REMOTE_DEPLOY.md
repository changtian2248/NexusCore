# NexusCore 远程部署指南（Remote Runtime）

> **当前已禁用（2026-12-20，C1）。不要按本文部署。** 单个静态全权令牌的远程访问已被移除：运行时拒绝绑定非回环地址，网关和桌面壳见到 `remote.json` 或 `NEXUSCORE_REMOTE_*` 环境变量会直接报错退出。设备配对、每设备凭据、撤销和权限分级做完之前，NexusCore 只跑本机回环。本文和 `packaging/remote/**`、`scripts/remote/**` 只作历史材料保留，下面的「已验证」说的是被移除前那版代码。

> 适用范围：把 NexusCore Runtime 部署到一台可运行 Node.js 24 的 Linux 服务器/NAS（Ubuntu 22.04+ / Debian 系），桌面端（Windows）通过 HTTPS/WSS 安全连接远程管理。
> 相关文件：`apps/desktop/gateway/server.mjs`（网关远程模式）、`apps/desktop/src-tauri/src/main.rs`（桌面壳读取 `remote.json`）、`packaging/remote/**`（systemd unit / 环境变量示例 / Caddy 与 Nginx 反代示例）、`scripts/remote/**`（安装 / 升级 / 卸载脚本）。
> 依据：D-034（桌面端 + 本地后台服务 + 远程服务器/NAS 首发都支持）、D-046 ④、ROADMAP CT6。
> **先读「9. 验证状态」**：网关远程模式已由自动化测试验证；systemd、反代配置与安装/升级/卸载脚本**未在真实远程服务器上执行过**（本机无 WSL/Docker/虚拟化），脚本仅通过 `bash -n` 语法检查。

## 1. 架构与数据流

```
 桌面端（Windows）                                          远程服务器 / NAS（Linux + systemd）
┌──────────────────────────────────────────┐              ┌───────────────────────────────────────────────────┐
│ NexusCore.exe（Tauri 壳）                 │              │ Caddy / Nginx  监听 443（TLS 终止，可信证书）        │
│   │ 读取 %USERPROFILE%\.nexuscore\remote.json             │   │  反向代理 https://<域名> → http://127.0.0.1:43110 │
│   │ 合法则传 NEXUSCORE_REMOTE_URL/TOKEN 给网关│  HTTPS 443  │   ▼                                               │
│   ▼                                       │ ───────────► │ systemd: nexuscore.service                        │
│ 网关 gateway/server.mjs（127.0.0.1:随机）  │  /api/*      │   └─ /usr/bin/node /opt/nexuscore/runtime/dist/main.js │
│   │ 注入 Authorization: Bearer <远程 token> │  /ws (WSS)   │       监听 127.0.0.1:43110（校验 NEXUSCORE_AUTH_TOKEN）│
│   ▼                                       │              │       数据目录 /var/lib/nexuscore                  │
│ 同源界面 host.html（WebView，加载自本机网关）│              │       环境文件 /etc/nexuscore/nexuscore.env（0600）  │
└──────────────────────────────────────────┘              └───────────────────────────────────────────────────┘
```

启动与请求流程：

1. **桌面壳**（`main.rs`）启动时解析 `<dataDir>/remote.json`（默认 `%USERPROFILE%\.nexuscore\remote.json`；设置了 `NEXUSCORE_DATA_DIR` 时为其下的 `remote.json`）：
   - 文件不存在 → 现有本地模式完全不变（拉起本地 runtime）；
   - 文件存在且合法 → 启动网关子进程时**不传** `NEXUSCORE_RUNTIME_DIR` / `NEXUSCORE_RUNTIME_ENTRY` / `NEXUSCORE_NODE_EXE`，改传 `NEXUSCORE_REMOTE_URL`、`NEXUSCORE_REMOTE_TOKEN`（`"insecure": true` 时再传 `NEXUSCORE_REMOTE_INSECURE=1`）；
   - 文件存在但 JSON 损坏、`url` 非 `http://`/`https://` 开头、`token` 为空、`insecure` 非布尔 → stderr 打印清晰错误并**非零退出，绝不静默回退本地模式**。
2. **网关**（`server.mjs`）进入远程模式：
   - 不启动本地 runtime 子进程（即使设置了 `NEXUSCORE_RUNTIME_DIR` 也忽略，日志打印 `remote mode`）；
   - 照常写出 `<dataDir>/runtime/gateway.json`，其中 `"mode": "remote"`、`"remote_url": "<origin>"`（**绝不写 token**）；本地模式写 `"mode": "local"`，原有字段不变；
   - 静态界面（`host.html` 等）仍由本机网关从本地 renderer 提供，窗口仍加载 `http://127.0.0.1:<随机端口>/host.html`；因此 WebView 拿不到远程 token，token 只存在于网关进程内存与远程配置中。
3. **HTTP `/api/*`**：远程模式下网关用 `https.request`（`rejectUnauthorized: !insecure`）或 `http.request` 转发到 `<origin><原路径>`，删除客户端自带的 `Authorization`，注入 `Authorization: Bearer <远程 token>`，`Host` 为重主机 `hostname[:port]`；流式管道与响应头逐跳头处理与本地模式一致。连接超时 15 秒；连接失败/超时且未发响应头 → `502` 兼容错误信封（`error.code` 仍为 `NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE`，`error.details.upstream = "remote"`，`hint` 指向远程排查）。
4. **WS `/ws`**：远程模式下 `wss:` 用 `tls.connect({ host, port, servername, rejectUnauthorized: !insecure })`、`ws:` 用 `net.connect` 建立隧道，写入 `GET <path> HTTP/1.1` + `Host: <hostname[:port]>` + 原始升级头（去掉 `host`/`proxy-connection`）；目标路径保留 `after_seq` 等原查询参数，删除客户端传入的所有 `token`，只补一份 `token=<远程 token>`。

远程配置优先级（网关）：`options`（仅测试注入）> 环境变量 `NEXUSCORE_REMOTE_URL` / `NEXUSCORE_REMOTE_TOKEN` / `NEXUSCORE_REMOTE_INSECURE`（`"1"` 或 `"true"` 才生效）> `<dataDir>/remote.json`（`{ "url", "token", "insecure"? }`）。`remote.json` 存在但非法时启动报错，不会静默回退。桌面壳只读取 `remote.json`（不读取远程环境变量），并把其中的值以环境变量传给网关子进程。

## 2. 前提条件

| 项目 | 要求 |
| --- | --- |
| 操作系统 | Ubuntu 22.04+ / Debian 系（使用 `systemd`）；NAS 需能提供 Node.js 24 + systemd（或自行在容器/进程管理器里运行，见下） |
| Node.js | **>= 24**（`/usr/bin/node`；unit 的 `ExecStart` 固定使用该路径）。可用 NodeSource 或官方二进制安装，例如把官方 `node-v24.x-linux-x64` 放到 `/usr/local/lib/nodejs` 后软链到 `/usr/bin/node` |
| 命令 | `systemctl`、`curl`（`install-remote.sh` 健康检查用） |
| 反代 | Caddy 2（推荐，自动 HTTPS + 自动支持 WebSocket）或 Nginx 1.18+ |
| 域名/证书 | 一个解析到服务器的域名 + 可信 TLS 证书（Let's Encrypt 等）；仅内网自签场景见「安全清单」中的 `insecure` 风险 |
| 数据目录 | 默认 `/var/lib/nexuscore`（可 `--data-dir` 修改；需可写、建议独立磁盘/卷） |

**关于 Docker / 无 Docker 镜像**：本仓库**不提供 Dockerfile / docker-compose 镜像**，本次交付的原生部署路径是「Node.js 24 + systemd + Caddy/Nginx」，不要求安装 Docker。如果你的 NAS 不支持 systemd 或无法安装 Node 24，可自行用容器/服务管理器运行 `node dist/main.js`（工作目录指向 runtime 目录，注入与 `nexuscore.env.example` 相同的环境变量 `NEXUSCORE_DATA_DIR` / `NEXUSCORE_HOST=127.0.0.1` / `NEXUSCORE_PORT=43110` / `NEXUSCORE_AUTH_TOKEN`），但这不在本仓库脚本的覆盖与验证范围内。

**远程 Runtime 能用的 harness 取决于服务器**：Runtime 只会调用服务器本机已安装并登录的 harness/CLI；你在 Windows 桌面本机安装的 harness 不会被远程 Runtime 使用。

## 3. 步骤一：本地准备 runtime 目录

在仓库根目录（已安装依赖、可构建）执行：

```powershell
# 如尚未构建 server，先构建（仓库已构建过可跳过）
pnpm --filter @nexuscore/contracts build
pnpm --filter @nexuscore/server build

# 生成可独立运行的 runtime 目录（hoisted node_modules 便于直接拷贝）
pnpm --filter @nexuscore/server deploy --prod --config.node-linker=hoisted .dispatch\remote-stage\nexuscore-runtime
```

校验产物必须包含：

- `dist\main.js`（runtime 入口）
- `node_modules\`（含 `fastify`、`ws` 等生产依赖）
- `package.json`

> 说明：本工单执行时**未运行** `pnpm` 命令（纪律要求不跑 `pnpm install`）；上述命令与 `docs/M6_PACKAGING.md` §3 中打包脚本使用的 `pnpm deploy` 口径一致。

## 4. 步骤二：拷贝到服务器

需要把三样东西传到服务器（`user@server` 换成你的登录账号与地址）：

```bash
# 1) 本地准备好的 runtime 目录
scp -r .dispatch/remote-stage/nexuscore-runtime user@server:/tmp/nexuscore-runtime

# 2) 部署脚本与打包模板（必须保持 scripts/remote 与 packaging/remote 的相对位置；
#    install-remote.sh 默认读取 <脚本目录>/../../packaging/remote/nexuscore.service）
tar -czf .dispatch/remote-stage/nexuscore-deploy.tar.gz scripts/remote packaging/remote
scp .dispatch/remote-stage/nexuscore-deploy.tar.gz user@server:/tmp/
ssh user@server 'mkdir -p /tmp/nexuscore-deploy && tar -xzf /tmp/nexuscore-deploy.tar.gz -C /tmp/nexuscore-deploy'
```

（Windows 10+ 自带 `tar.exe` 与 OpenSSH `scp`/`ssh`；也可用 Git Bash / WinSCP 等工具完成同样的目录结构。若只拷了单个 unit 文件，可在安装时用 `--unit-file <路径>` 指定。）

## 5. 步骤三：在服务器上安装（systemd）

```bash
sudo bash /tmp/nexuscore-deploy/scripts/remote/install-remote.sh --runtime-dir /tmp/nexuscore-runtime
# 可选参数：--data-dir /var/lib/nexuscore   --port 43110   --unit-file <path>   -h
```

脚本会依次完成：

1. 检查 root、`systemctl`、`curl`、`/usr/bin/node`（Node.js >= 24，与 unit 的 `ExecStart` 一致）、`--runtime-dir` 内是否有 `dist/main.js` 与 `node_modules`；
2. 创建系统组/用户 `nexuscore`（`--system --home-dir <数据目录> --shell /usr/sbin/nologin`；已存在则跳过）；
3. 准备目录：`/opt/nexuscore/runtime`、`/var/lib/nexuscore`（`chown nexuscore:nexuscore`、0750）、`/etc/nexuscore`（`0750 root:nexuscore`）；
4. 复制 runtime 到 `/opt/nexuscore/runtime.new.<时间>.<pid>` 再切换；**若已有 `/opt/nexuscore/runtime`，先备份为 `/opt/nexuscore/runtime.bak.<时间>`**（不删除旧备份，也不删除失败现场）；
5. 把 `packaging/remote/nexuscore.service` 安装到 `/etc/systemd/system/nexuscore.service`（若用了自定义 `--data-dir`，同步把 unit 中的 `/var/lib/nexuscore` 替换为实际目录，含 `ReadWritePaths`）；
6. 环境文件 `/etc/nexuscore/nexuscore.env`：
   - 不存在 → 用 `node -e "crypto.randomBytes(32).toString('hex')"` 生成 32 字节随机 hex token 写入，`chown root:nexuscore`、`chmod 600`，**不打印 token**；
   - 已存在 → 保留内容（token 不变），仅收紧权限为 0600；若其中 `NEXUSCORE_PORT`/`NEXUSCORE_DATA_DIR` 与命令行不同，以环境文件为准并给出警告；
7. `systemctl daemon-reload`、`systemctl enable nexuscore`、`systemctl restart nexuscore`；
8. 从环境文件读取 token（不输出），对 `GET http://127.0.0.1:<端口>/api/v1/health` 带 `Authorization: Bearer <token>` 做健康检查，最多重试 10 次；成功打印下一步提示，失败提示 `systemctl status nexuscore` / `journalctl -u nexuscore` 并 `exit 1`。

手工创建的等价环境文件示例见 `packaging/remote/nexuscore.env.example`（复制到 `/etc/nexuscore/nexuscore.env`、替换占位 token、`chown root:nexuscore && chmod 600`；**不要使用示例占位值**）。

systemd unit（`packaging/remote/nexuscore.service`）要点：`User/Group=nexuscore`、`EnvironmentFile=/etc/nexuscore/nexuscore.env`、`ExecStart=/usr/bin/node /opt/nexuscore/runtime/dist/main.js`、`WorkingDirectory=/opt/nexuscore/runtime`、`Restart=on-failure`、`RestartSec=3`、`StandardOutput/StandardError=journal`；加固项 `NoNewPrivileges=true`、`PrivateTmp=true`、`ProtectSystem=strict`、`ProtectHome=true`、`ReadWritePaths=/var/lib/nexuscore`。

## 6. 步骤四：配置 HTTPS 反代（Caddy 或 Nginx，二选一）

只公开 443（以及 80 → 443 跳转/ACME 校验）；**不要把 43110 直接暴露公网**。

### 6.1 Caddy（推荐：自动 HTTPS + 自动 WebSocket）

```bash
sudo cp /tmp/nexuscore-deploy/packaging/remote/Caddyfile.example /etc/caddy/Caddyfile
# 编辑 /etc/caddy/Caddyfile：把 your.domain.example 替换为真实域名
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy      # 首次或未安装时：sudo apt-get install -y caddy && sudo systemctl enable --now caddy
```

模板内容（`packaging/remote/Caddyfile.example`）：

```caddyfile
your.domain.example {
	reverse_proxy 127.0.0.1:43110 {
		header_up Host {host}
	}
}
```

Caddy 会自动向 Let's Encrypt 申请/续期证书（要求域名解析到本机、公网 80/443 可达），并原生支持 WebSocket 升级。

### 6.2 Nginx（443 ssl + WebSocket 升级透传）

```bash
sudo cp /tmp/nexuscore-deploy/packaging/remote/nginx-nexuscore.conf.example /etc/nginx/sites-available/nexuscore.conf
# 编辑该文件：替换 your.domain.example，并把 ssl_certificate / ssl_certificate_key 换成真实证书路径
# 若使用 certbot：sudo certbot certonly --nginx -d your.domain.example（证书默认在 /etc/letsencrypt/live/<域名>/）
sudo ln -sf /etc/nginx/sites-available/nexuscore.conf /etc/nginx/sites-enabled/nexuscore.conf
sudo nginx -t && sudo systemctl reload nginx
```

模板（`packaging/remote/nginx-nexuscore.conf.example`）关键项：`listen 443 ssl http2;`、`proxy_pass http://127.0.0.1:43110;`、`proxy_http_version 1.1;`、`proxy_set_header Upgrade $http_upgrade;`、`proxy_set_header Connection "upgrade";`、`proxy_set_header Host $host;`、`proxy_set_header Authorization $http_authorization;`、`proxy_read_timeout 3600s;`、`client_max_body_size 64m;`（备份导入 / UI 包上传）、`proxy_buffering off;`（流式输出）；证书路径为占位，需替换。

## 7. 步骤五：验证服务

```bash
# 1) 服务器本机（回环）：从环境文件取 token，不打印 token
TOKEN=$(sudo grep '^NEXUSCORE_AUTH_TOKEN=' /etc/nexuscore/nexuscore.env | cut -d= -f2)
curl -fsS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:43110/api/v1/health
# 期望：{"status":"ok","api_version":...,"server_version":...,"server_time":"..."}

# 2) 经 HTTPS 反代（把域名换成自己的）
curl -fsS -H "Authorization: Bearer $TOKEN" https://your.domain.example/api/v1/health

# 3) 不带 token 应返回 401（NXC-AUTH-UNAUTHORIZED，确认鉴权生效）
curl -s -o /dev/null -w '%{http_code}\n' https://your.domain.example/api/v1/health
```

## 8. 步骤六：配置桌面端并连接远程

1. 在桌面端创建 `%USERPROFILE%\.nexuscore\remote.json`（若设置了 `NEXUSCORE_DATA_DIR`，则放到 `%NEXUSCORE_DATA_DIR%\remote.json`）。内容示例：

   ```json
   {
     "url": "https://your.domain.example",
     "token": "<与服务器 /etc/nexuscore/nexuscore.env 中 NEXUSCORE_AUTH_TOKEN 相同的值>"
   }
   ```

   - `url` 必须以 `http://` 或 `https://` 开头（正式部署应为 `https://`，不带末尾 `/` 亦可）；`token` 非空；可选 `"insecure": true` 仅用于内网自签证书场景（把 `url` 设为 `https://<IP 或域名>:<端口>`）。
   - 在服务器上查看 token（仅 root）：`sudo grep '^NEXUSCORE_AUTH_TOKEN=' /etc/nexuscore/nexuscore.env`；请勿把 token 提交到版本库、粘贴到聊天/工单/日志或云盘。
   - **权限 0600 / 仅本人可读**：文件位于你的用户目录 `.nexuscore` 下，默认仅当前用户与管理员可访问；可选地用 `icacls` 收紧（示例）：

     ```powershell
     $p = "$env:USERPROFILE\.nexuscore\remote.json"
     icacls $p /inheritance:r /grant:r "$($env:USERNAME):(R,W)"
     ```

2. **重启桌面应用**（完全退出 `NexusCore.exe` 后重新启动）：桌面壳检测到 `remote.json` 后以远程模式启动网关（不启动本地 runtime），窗口自动连接远程。
3. 确认当前为远程模式：查看 `%USERPROFILE%\.nexuscore\runtime\gateway.json`，应包含 `"mode": "remote"` 与 `"remote_url": "https://your.domain.example"`（**不含 token**），且 `"runtime_pid": null`；网关日志有 `remote mode` 行。
4. 回到本地模式：删除（或重命名）`remote.json`，完全退出并重启桌面应用。
5. 若 `remote.json` 非法，桌面应用启动时会在 stderr 打印清晰错误并非零退出（不会悄悄回退本地模式）：修正 JSON 字段或移除该文件后重试。

### 离线表现（UI 自动重连）

- 远程不可达（断网、服务器重启、反代故障、证书不受信等）时：桌面端界面本身仍由本机网关从本地 `renderer` 提供，可以看到界面；`/api/*` 返回 `502` 兼容错误信封（`error.code = "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE"`、`error.hint` 提示检查远程地址/网络/证书、`error.details.upstream = "remote"`），界面按既有逻辑提示「未连接到本地服务」并**自动重试**；`/ws` 升级失败会断开实时连接并在后续重试中重新建立（保留 `after_seq` 续传）。
- 网关不缓存远程数据；网络/服务端恢复后，界面自动重连并继续拉取数据，无需重启桌面应用。
- 若长期无法连接，请按「10. 故障排查」检查网关日志与 `gateway.json`/`remote.json`。

## 9. 验证状态（如实标注）

| 范围 | 状态 | 说明 |
| --- | --- | --- |
| 网关远程模式（HTTP 注入 Bearer/Host、不 spawn runtime、`gateway.json` 不含 token、502 兼容信封、WS 保留 `after_seq` 只补一份 token、`remote.json` 读取与优先级/损坏抛错、非法 URL/`insecure` 告警） | **已验证（自动化测试）** | `node --test apps/desktop/gateway/gateway.test.mjs`：13 条全过（本地 8 + 远程 5），结果见 `.dispatch/verify/CT6-BE-04-gateway-test.txt` |
| 桌面壳远程配置（`main.rs`：读取 `<dataDir>/remote.json`、非法即报错、远程模式不传 runtime 变量、`insecure` 传 `NEXUSCORE_REMOTE_INSECURE=1`、退出清理不变） | **已验证（代码审阅 + 编译）** | `cargo build --release --offline` exit 0、0 警告（exe 已更新）；**未**做 GUI 端到端实跑（本机未连接任何真实远程服务器） |
| systemd unit、`install-remote.sh` / `upgrade-remote.sh` / `uninstall-remote.sh` | **未在真实远程服务器执行** | 本机为 Windows，无 WSL / Docker / 虚拟化（D-046 ④），未联网、未连接真实服务器；三个脚本已用 Git Bash `bash -n` 做语法检查（`.dispatch/verify/CT6-BE-04-bash-syntax.txt`），并按静态审阅交付；首次真实部署以服务器实际输出为准 |
| Caddy / Nginx 反代样例、自动 HTTPS、真实 WSS 隧道（含自签 `insecure` 证书校验路径） | **未实测** | 仅人工审阅与语法/配置结构核对；自动化测试覆盖到「网关 → 假 HTTP 上游」的明文 HTTP/WS 路径，没有真实 TLS 握手 |
| `pnpm --filter @nexuscore/server deploy`（本机重新生成 runtime 并上传） | **未执行** | 纪律要求不跑 `pnpm install`/联网；命令口径与 `docs/M6_PACKAGING.md` 一致 |

## 10. 安全清单

- **必须启用 TLS**：公网或不可信网络一律经 Caddy 自动 HTTPS 或 Nginx `443 ssl`；反代到 `127.0.0.1:43110` 的回环段是本机内部流量。
- **token 只存两处**：服务器 `/etc/nexuscore/nexuscore.env`（`0600 root:nexuscore`）与客户端 `remote.json`（仅本人可读，0600 语义）。token 为 32 字节随机 hex（64 位十六进制），由 `install-remote.sh` 自动生成；不写入 `gateway.json`、不进日志、不打印、不提交版本库。
- **不要暴露 43110**：Runtime 仅监听 `127.0.0.1:43110`（`NEXUSCORE_HOST=127.0.0.1`）；云安全组/防火墙只放行 80/443；不要做 43110 的端口转发/NAT。
- **建议内网/VPN**：条件允许时用 WireGuard/Tailscale 等只在内网/VPN 暴露 443；暴露公网时依赖强 token + TLS + 及时更新。
- **自签证书 `insecure: true` 的风险**：会完全跳过远程 TLS 证书校验，易受中间人攻击，仅限可信内网临时使用；启用后网关日志会输出 `NEXUSCORE_REMOTE_INSECURE` 警告。正式环境请用 Let's Encrypt 等可信证书。
- **反代访问日志脱敏**：不要记录 `Authorization` 请求头；`/ws` 的 token 在查询串（`?token=...`）里，建议关闭访问日志或自定义 `log_format` 去掉查询串并限制日志文件权限（Nginx 模板已注明；Caddy 默认不写访问日志）。
- **令牌轮换**：修改 `/etc/nexuscore/nexuscore.env` 的 `NEXUSCORE_AUTH_TOKEN` → `sudo systemctl restart nexuscore` → 同步更新桌面端 `remote.json` 并重启桌面应用；旧 token 立即失效。
- **systemd 加固**：unit 已启用 `NoNewPrivileges=true`、`PrivateTmp=true`、`ProtectSystem=strict`、`ProtectHome=true`、`ReadWritePaths=/var/lib/nexuscore`。若 Runtime 需要读取 harness 配置/家目录（例如服务器上某些 harness 的登录态位于 `$HOME`），按需最小化放宽（如 `ProtectHome=read-only` 或把具体目录加入 `ReadWritePaths`），不要整体关闭加固。
- **最小权限**：服务以 `nexuscore` 系统用户（nologin）运行；数据目录 0750；环境目录 `/etc/nexuscore` 0750 `root:nexuscore`。
- **桌面端**：`remote.json` 不要放入仓库/云同步目录/聊天记录；共享电脑请用 `icacls` 限制为仅本人可读。

## 11. 备份、升级、卸载与数据保留

### 11.1 数据目录与备份

- 远程 Runtime 的数据在 `/var/lib/nexuscore`（或 `--data-dir` 指定目录）：SQLite 数据库（`nexuscore.db*`）、记忆（`memory/`）、备份（`backups/`）、`runtime/` 等。
- 冷备份（最稳妥，SQLite WAL 一并打包）：

  ```bash
  sudo systemctl stop nexuscore
  sudo tar -czf /var/backups/nexuscore-data-$(date +%F-%H%M%S).tar.gz -C /var/lib nexuscore
  sudo systemctl start nexuscore
  ```

- 恢复：`sudo systemctl stop nexuscore` → 解压覆盖 `/var/lib/nexuscore`（或 `--data-dir`）→ `sudo chown -R nexuscore:nexuscore /var/lib/nexuscore` → `sudo systemctl start nexuscore` → 按「步骤五：验证服务」检查健康。

### 11.2 升级与回滚

```bash
# 本地：重新构建并 deploy 出新 runtime 目录，拷到服务器 /tmp/nexuscore-runtime-new，然后：
sudo bash /tmp/nexuscore-deploy/scripts/remote/upgrade-remote.sh --runtime-dir /tmp/nexuscore-runtime-new
```

`upgrade-remote.sh` 流程：

1. 校验 root、`systemctl`、`curl`、现有安装（`/opt/nexuscore/runtime`、unit、环境文件）与新目录（`dist/main.js`、`node_modules`）；
2. 复制新 runtime 到 `/opt/nexuscore/runtime.new.<时间>.<pid>` 并规范权限；
3. 旧 `/opt/nexuscore/runtime` 备份为 `/opt/nexuscore/runtime.prev`（若已存在旧 `runtime.prev`，先改名为 `runtime.prev.<时间>` 保留，不删除）；
4. 新目录 `mv` 切换为 `/opt/nexuscore/runtime`，`systemctl restart nexuscore`；
5. 带 token 健康检查（重试 ≤ 10 次）：
   - 成功 → 打印成功，保留 `runtime.prev` 供手工回滚；
   - 失败 → 把失败的 runtime 移到 `/opt/nexuscore/runtime.failed.<时间>`（不删除现场），把 `runtime.prev` 还原为 `/opt/nexuscore/runtime`，`systemctl restart nexuscore`，打印排查命令并 `exit 1`。

升级成功后的**手工回滚**：

```bash
sudo systemctl stop nexuscore
sudo mv /opt/nexuscore/runtime /opt/nexuscore/runtime.bad
sudo mv /opt/nexuscore/runtime.prev /opt/nexuscore/runtime
sudo systemctl start nexuscore
```

旧备份（`runtime.prev*`、`runtime.bak.*`、`runtime.failed.*`）脚本**不会自动删除**，确认稳定后请手工清理；数据目录 `/var/lib/nexuscore` 在升级过程中不会被触碰（SQLite 迁移只向前执行，跨版本降级前请先备份数据目录）。

### 11.3 卸载与数据保留

```bash
sudo bash /tmp/nexuscore-deploy/scripts/remote/uninstall-remote.sh
# 彻底删除数据（不可恢复，请先备份）：
sudo bash /tmp/nexuscore-deploy/scripts/remote/uninstall-remote.sh --purge-data --yes-purge-data
# 自定义数据目录时追加 --data-dir <目录>
```

- 默认行为：`systemctl disable --now nexuscore`；删除 `/etc/systemd/system/nexuscore.service`、`/opt/nexuscore`（runtime 与历史备份）、`/etc/nexuscore/nexuscore.env`（token 移除即失效）；**保留 `/var/lib/nexuscore` 数据目录**；系统用户/组 `nexuscore` 默认保留（不自动删除，如需移除请手工 `userdel`/`delgroup`）。
- 只有**同时**传入 `--purge-data` 与 `--yes-purge-data` 才会删除数据目录；只给 `--purge-data` 会被拒绝并提示补 `--yes-purge-data`；脚本还会拒绝删除根目录或过于宽泛的路径（少于两级，如 `/var`）。
- 桌面端：删除 `%USERPROFILE%\.nexuscore\remote.json` 并重启应用即回到本地模式；桌面端本地数据目录不受远程卸载影响。

## 12. 故障排查

| 现象 | 排查方向 |
| --- | --- |
| 服务起不来 / 频繁重启 | `systemctl status nexuscore --no-pager`、`journalctl -u nexuscore -n 120 --no-pager`。常见：`/usr/bin/node` 缺失或 < 24；`/opt/nexuscore/runtime/dist/main.js` 或 `node_modules` 缺失；环境文件不存在/无 `NEXUSCORE_AUTH_TOKEN`；`/var/lib/nexuscore` 不可写（权限或 `ReadWritePaths`）；端口被占用 |
| 401 未授权（`NXC-AUTH-UNAUTHORIZED`） | 桌面端 `remote.json` 的 `token` 与服务器 `/etc/nexuscore/nexuscore.env` 的 `NEXUSCORE_AUTH_TOKEN` 不一致；改了环境文件但未 `systemctl restart nexuscore`；改完 `remote.json` 未重启桌面应用；或反代没有透传 `Authorization`（Nginx 需 `proxy_set_header Authorization $http_authorization;`；确认没有其它配置 `proxy_set_header Authorization ""`） |
| WS 连不上 / 实时连接反复重连 | Nginx 需 `proxy_http_version 1.1`、`proxy_set_header Upgrade $http_upgrade;`、`proxy_set_header Connection "upgrade";` 与足够的 `proxy_read_timeout`；Caddy `reverse_proxy` 原生支持；看 `/ws` 握手返回（401=token 不一致，502=远程不可达，400/404=路径不对）；网关日志与 `gateway.json` 是否 `mode:"remote"` |
| 502 / 连接超时 | 网关返回 `NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE` 且 `details.upstream="remote"`：检查域名解析/443 可达、证书是否可信（自签需 `insecure:true` 或让系统信任该证书）、服务器上 `curl http://127.0.0.1:43110/api/v1/health`；网关对远程连接设 15s 连接超时 |
| 端口被占用 | `ss -ltnp \| grep 43110`；修改 `/etc/nexuscore/nexuscore.env` 的 `NEXUSCORE_PORT` 后 `systemctl restart nexuscore`，并同步修改反代目标端口（`reverse_proxy` / `proxy_pass`） |
| 桌面端启动即报错退出 | 多半是 `remote.json` 非法：`url` 必须以 `http://` 或 `https://` 开头且含主机名、`token` 非空、`insecure` 必须是布尔值；修正或删除该文件后重启应用（应用不会静默回退本地） |
| 远程 Runtime 找不到某 harness | Runtime 只使用服务器上已安装并登录的 harness；请在服务器上安装/登录，或按需放宽 unit 的 `ProtectHome`/`ReadWritePaths` 让 Runtime 能读到对应配置 |
| 自定义 `--data-dir` 后服务不可写 | `install-remote.sh` 会把安装后的 unit 中 `/var/lib/nexuscore` 替换为实际数据目录（含 `ReadWritePaths`）；如手工改过 unit 请核对 `ReadWritePaths` 与 `NEXUSCORE_DATA_DIR` 一致，并确认目录属主为 `nexuscore:nexuscore` |
| 升级失败 | `upgrade-remote.sh` 会自动回滚并打印 `runtime.failed.<时间>` 位置；用 `journalctl -u nexuscore -n 120 --no-pager` 查看失败原因，修复后重新升级 |

## 13. 文件清单

| 文件 | 作用 |
| --- | --- |
| `packaging/remote/nexuscore.env.example` | `/etc/nexuscore/nexuscore.env` 示例（占位 token；注释说明 0600 root:nexuscore 与勿提交） |
| `packaging/remote/nexuscore.service` | systemd unit（`nexuscore` 用户、环境文件、`/usr/bin/node /opt/nexuscore/runtime/dist/main.js`、加固项） |
| `packaging/remote/Caddyfile.example` | Caddy 自动 HTTPS 反代 `127.0.0.1:43110` 示例 |
| `packaging/remote/nginx-nexuscore.conf.example` | Nginx 443 ssl + WebSocket 升级透传 + `Authorization` 透传示例 |
| `scripts/remote/install-remote.sh` | 安装（root/node>=24/systemctl 检查、系统用户、目录、备份、unit、token 生成、健康检查重试） |
| `scripts/remote/upgrade-remote.sh` | 升级（`runtime.prev` 备份、原子切换、健康检查失败自动回滚） |
| `scripts/remote/uninstall-remote.sh` | 卸载（默认保留 `/var/lib/nexuscore`；仅 `--purge-data --yes-purge-data` 才删数据） |
| `docs/REMOTE_DEPLOY.md` | 本文档 |
