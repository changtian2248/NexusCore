#!/usr/bin/env bash
# NexusCore 远程 Runtime 安装脚本（Ubuntu 22.04+ / Debian 系）
# 用法：sudo bash install-remote.sh --runtime-dir <部署好的 server 目录> [--data-dir /var/lib/nexuscore] [--port 43110]
#
# 说明：
#   - 面向有 systemd 的 Linux 服务器/NAS；需要 root 权限、/usr/bin/node（Node.js >= 24）、systemctl、curl。
#   - <runtime-dir> 是本地执行
#       pnpm --filter @nexuscore/server deploy --prod --config.node-linker=hoisted <dir>
#     得到的目录（必须含 dist/main.js 与 node_modules），再拷贝到服务器。
#   - 本脚本未在真实远程服务器上执行验证（本机为 Windows、无 WSL/Docker/虚拟化），已通过 bash -n 语法检查；
#     详见 docs/REMOTE_DEPLOY.md「验证状态」。
#   - 安全：全程不打印 token；环境文件 /etc/nexuscore/nexuscore.env 为 0600 root:nexuscore。
#   - 失败时不删除失败现场（runtime.new.* 等目录保留供排查）。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

SERVICE_NAME="nexuscore"
SERVICE_USER="nexuscore"
SERVICE_GROUP="nexuscore"
INSTALL_ROOT="/opt/nexuscore"
RUNTIME_DIR="${INSTALL_ROOT}/runtime"
UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"
ENV_DIR="/etc/nexuscore"
ENV_FILE="${ENV_DIR}/nexuscore.env"
NODE_BIN="/usr/bin/node"
HEALTH_ENDPOINT="/api/v1/health"
HEALTH_RETRIES=10

DATA_DIR="/var/lib/nexuscore"
PORT="43110"
RUNTIME_SRC=""
UNIT_TEMPLATE="${SCRIPT_DIR}/../../packaging/remote/nexuscore.service"

log() { printf '[install-remote] %s\n' "$*"; }
warn() { printf '[install-remote] WARNING: %s\n' "$*" >&2; }
die() { printf '[install-remote] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：sudo bash install-remote.sh --runtime-dir <部署好的 server 目录> [选项]

必填：
  --runtime-dir <目录>   含 dist/main.js 与 node_modules 的 runtime 目录
                         （pnpm --filter @nexuscore/server deploy --prod --config.node-linker=hoisted <dir> 的产物）

可选：
  --data-dir <目录>      数据目录（默认 /var/lib/nexuscore；卸载默认保留）
  --port <端口>          Runtime 监听端口（默认 43110；仅监听 127.0.0.1，由 Caddy/Nginx 反代 443）
  --unit-file <文件>     systemd unit 模板路径（默认 <脚本目录>/../../packaging/remote/nexuscore.service）
  -h, --help             显示本帮助

说明：脚本目录与 packaging/remote 需保持仓库中的相对位置（把 scripts/remote 与 packaging/remote 一起拷到服务器），
      或用 --unit-file 显式指定 nexuscore.service。
EOF
}

# 从 EnvironmentFile 读取指定键的值（纯文本解析，不 source，避免执行文件内容；调用方不得把结果写入日志）
env_file_value() {
  local file="$1" key="$2" line
  [ -f "$file" ] || return 0
  line="$(grep -E "^[[:space:]]*${key}=" "$file" | tail -n 1 || true)"
  [ -n "$line" ] || return 0
  line="${line#*=}"
  line="${line%$'\r'}"
  case "$line" in
    \"*\") line="${line#\"}"; line="${line%\"}" ;;
    \'*\') line="${line#\'}"; line="${line%\'}" ;;
  esac
  printf '%s' "$line"
}

# ---- 参数解析 ----
while [ "$#" -gt 0 ]; do
  case "$1" in
    --runtime-dir)
      [ "$#" -ge 2 ] || die "--runtime-dir 需要一个目录参数"
      RUNTIME_SRC="$2"; shift 2 ;;
    --runtime-dir=*)
      RUNTIME_SRC="${1#*=}"; shift ;;
    --data-dir)
      [ "$#" -ge 2 ] || die "--data-dir 需要一个目录参数"
      DATA_DIR="$2"; shift 2 ;;
    --data-dir=*)
      DATA_DIR="${1#*=}"; shift ;;
    --port)
      [ "$#" -ge 2 ] || die "--port 需要一个端口参数"
      PORT="$2"; shift 2 ;;
    --port=*)
      PORT="${1#*=}"; shift ;;
    --unit-file)
      [ "$#" -ge 2 ] || die "--unit-file 需要一个文件路径"
      UNIT_TEMPLATE="$2"; shift 2 ;;
    --unit-file=*)
      UNIT_TEMPLATE="${1#*=}"; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      usage >&2
      die "未知参数：$1" ;;
  esac
done

[ -n "$RUNTIME_SRC" ] || { usage >&2; die "缺少必填参数 --runtime-dir"; }

# ---- 前置检查 ----
[ "$(id -u)" -eq 0 ] || die "请使用 root 运行（sudo bash $0 --runtime-dir <目录> ...）"
command -v systemctl >/dev/null 2>&1 || die "未找到 systemctl：本脚本面向使用 systemd 的 Ubuntu 22.04+ / Debian 系服务器"
command -v curl >/dev/null 2>&1 || die "未找到 curl：请先安装（apt-get update && apt-get install -y curl）"

# unit 的 ExecStart 固定使用 /usr/bin/node，因此必须校验该路径（而不仅是 PATH 上的 node）
[ -x "$NODE_BIN" ] || die "未找到 /usr/bin/node：unit 的 ExecStart 固定为 /usr/bin/node，请安装 Node.js >= 24 到该路径（或创建软链）"
NODE_VERSION_RAW="$("$NODE_BIN" -v 2>/dev/null || true)"
NODE_MAJOR="${NODE_VERSION_RAW#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if ! [ "$NODE_MAJOR" -ge 24 ] 2>/dev/null; then
  die "/usr/bin/node 版本过低（当前 ${NODE_VERSION_RAW:-未知}），需要 Node.js >= 24（与本地打包/gateway 要求一致）"
fi
log "node ${NODE_VERSION_RAW}（${NODE_BIN}，与 unit 一致）"

[ -d "$RUNTIME_SRC" ] || die "--runtime-dir 不存在或不是目录：$RUNTIME_SRC"
RUNTIME_SRC="$(cd "$RUNTIME_SRC" && pwd -P)"
[ -f "${RUNTIME_SRC}/dist/main.js" ] || die "runtime 目录缺少 dist/main.js：${RUNTIME_SRC}"
[ -d "${RUNTIME_SRC}/node_modules" ] || die "runtime 目录缺少 node_modules（请用 pnpm deploy --prod --config.node-linker=hoisted 生成）：${RUNTIME_SRC}"
[ -f "$UNIT_TEMPLATE" ] || die "未找到 unit 模板：${UNIT_TEMPLATE}（请把 scripts/remote 与 packaging/remote 一并拷到服务器，或用 --unit-file 指定）"

# 校验命令行给出的端口与数据目录
case "$PORT" in
  ''|*[!0-9]*) die "--port 必须是整数：${PORT}" ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  die "--port 超出范围（1-65535）：${PORT}"
fi
case "$DATA_DIR" in
  /*) ;;
  *) die "--data-dir 必须是绝对路径：${DATA_DIR}" ;;
esac
DATA_DIR="${DATA_DIR%/}"
[ -n "$DATA_DIR" ] || die "--data-dir 不能是根目录"

# ---- 已有环境文件时沿用其中的端口/数据目录（内容保持不变，不覆盖 token）----
if [ -f "$ENV_FILE" ]; then
  EXISTING_PORT="$(env_file_value "$ENV_FILE" "NEXUSCORE_PORT")"
  EXISTING_DATA_DIR="$(env_file_value "$ENV_FILE" "NEXUSCORE_DATA_DIR")"
  if [ -n "$EXISTING_PORT" ] && [ "$EXISTING_PORT" != "$PORT" ]; then
    warn "环境文件已存在：忽略 --port ${PORT}，沿用 NEXUSCORE_PORT=${EXISTING_PORT}"
    PORT="$EXISTING_PORT"
  fi
  if [ -n "$EXISTING_DATA_DIR" ] && [ "$EXISTING_DATA_DIR" != "$DATA_DIR" ]; then
    warn "环境文件已存在：忽略 --data-dir ${DATA_DIR}，沿用 NEXUSCORE_DATA_DIR=${EXISTING_DATA_DIR}"
    DATA_DIR="${EXISTING_DATA_DIR%/}"
  fi
  case "$PORT" in
    ''|*[!0-9]*) die "环境文件 ${ENV_FILE} 中的 NEXUSCORE_PORT 非法" ;;
  esac
  if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    die "环境文件 ${ENV_FILE} 中的 NEXUSCORE_PORT 超出范围（1-65535）"
  fi
  case "$DATA_DIR" in
    /*) ;;
    *) die "环境文件 ${ENV_FILE} 中的 NEXUSCORE_DATA_DIR 必须是绝对路径" ;;
  esac
  [ -n "$DATA_DIR" ] || die "环境文件 ${ENV_FILE} 中的 NEXUSCORE_DATA_DIR 不能是根目录"
fi
# 自定义数据目录会同步写入安装后的 unit（ReadWritePaths），先排除会破坏 sed 替换的字符
if [ "$DATA_DIR" != "/var/lib/nexuscore" ]; then
  case "$DATA_DIR" in
    *'|'*|*'&'*|*$'\n'*) die "--data-dir 不能包含 |、& 或换行字符：${DATA_DIR}" ;;
  esac
fi

# ---- 创建系统用户与目录 ----
if getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
  log "系统组 ${SERVICE_GROUP} 已存在，跳过创建"
else
  groupadd --system "$SERVICE_GROUP"
  log "已创建系统组 ${SERVICE_GROUP}"
fi
if id -u "$SERVICE_USER" >/dev/null 2>&1; then
  log "系统用户 ${SERVICE_USER} 已存在，跳过创建"
else
  useradd --system --gid "$SERVICE_GROUP" --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
  log "已创建系统用户 ${SERVICE_USER}（home=${DATA_DIR}，shell=/usr/sbin/nologin）"
fi

mkdir -p "$INSTALL_ROOT"
mkdir -p "$ENV_DIR"
chown root:"$SERVICE_GROUP" "$ENV_DIR"
chmod 0750 "$ENV_DIR"
mkdir -p "$DATA_DIR"
chown "$SERVICE_USER":"$SERVICE_GROUP" "$DATA_DIR"
chmod 0750 "$DATA_DIR"
log "目录就绪：${ENV_DIR}（0750 root:${SERVICE_GROUP}）、${DATA_DIR}（${SERVICE_USER}:${SERVICE_GROUP}）"

# ---- 复制 runtime（已存在先备份为 runtime.bak.<时间>，不删除失败现场）----
STAMP="$(date +%Y%m%d-%H%M%S)"
RUNTIME_STAGING="${INSTALL_ROOT}/runtime.new.${STAMP}.$$"
RUNTIME_BACKUP=""
log "复制 runtime：${RUNTIME_SRC} -> ${RUNTIME_STAGING}"
mkdir -p "$RUNTIME_STAGING"
cp -a "${RUNTIME_SRC}/." "${RUNTIME_STAGING}/"
chown -R root:root "$RUNTIME_STAGING"
chmod -R a+rX "$RUNTIME_STAGING"

if [ -d "$RUNTIME_DIR" ]; then
  RUNTIME_BACKUP="${INSTALL_ROOT}/runtime.bak.${STAMP}"
  log "检测到已有 runtime：备份为 ${RUNTIME_BACKUP}"
  mv "$RUNTIME_DIR" "$RUNTIME_BACKUP"
fi
if ! mv "$RUNTIME_STAGING" "$RUNTIME_DIR"; then
  # 切换失败：恢复旧 runtime（若存在备份）；staging 目录保留为失败现场，不删除
  if [ -n "$RUNTIME_BACKUP" ] && [ -d "$RUNTIME_BACKUP" ] && [ ! -d "$RUNTIME_DIR" ]; then
    mv "$RUNTIME_BACKUP" "$RUNTIME_DIR" || true
  fi
  die "切换 runtime 目录失败；失败现场保留在 ${RUNTIME_STAGING}（未删除）"
fi
log "runtime 已就位：${RUNTIME_DIR}"

# ---- 安装 systemd unit ----
if [ "$DATA_DIR" = "/var/lib/nexuscore" ]; then
  install -m 0644 "$UNIT_TEMPLATE" "$UNIT_PATH"
else
  # 自定义数据目录：同步替换 unit 中的 /var/lib/nexuscore（ReadWritePaths 等），否则 ProtectSystem=strict 下数据目录不可写
  sed "s|/var/lib/nexuscore|${DATA_DIR}|g" "$UNIT_TEMPLATE" > "$UNIT_PATH"
  chmod 0644 "$UNIT_PATH"
fi
log "已安装 unit：${UNIT_PATH}"

# ---- 生成/保留环境文件（不打印 token）----
if [ -f "$ENV_FILE" ]; then
  chown root:"$SERVICE_GROUP" "$ENV_FILE"
  chmod 0600 "$ENV_FILE"
  log "保留已存在的环境文件 ${ENV_FILE}（token 不变；权限收紧为 0600 root:${SERVICE_GROUP}）"
else
  GENERATED_TOKEN="$("$NODE_BIN" -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  case "$GENERATED_TOKEN" in
    ''|*[!0-9a-f]*) die "生成随机 token 失败（输出不是 64 位 hex）" ;;
  esac
  if [ "${#GENERATED_TOKEN}" -ne 64 ]; then
    die "生成随机 token 失败（长度不是 64 位 hex）"
  fi
  (
    umask 077
    cat > "$ENV_FILE" <<EOF
# NexusCore 远程 Runtime 环境变量（由 install-remote.sh 生成于 ${STAMP}）
# 含访问令牌：0600 root:${SERVICE_GROUP}，仅 root 可读；请勿提交到版本库、勿泄露。
NEXUSCORE_DATA_DIR=${DATA_DIR}
NEXUSCORE_HOST=127.0.0.1
NEXUSCORE_PORT=${PORT}
NEXUSCORE_AUTH_TOKEN=${GENERATED_TOKEN}
EOF
  )
  chown root:"$SERVICE_GROUP" "$ENV_FILE"
  chmod 0600 "$ENV_FILE"
  unset GENERATED_TOKEN
  log "已生成环境文件 ${ENV_FILE}（含新生成的 32 字节随机 hex token，未打印；权限 0600 root:${SERVICE_GROUP}）"
fi

# ---- 启动服务 ----
systemctl daemon-reload
systemctl enable "$SERVICE_NAME"
# restart 等价于 enable --now 的启动语义，且在重装/覆盖安装时确保加载新 runtime
systemctl restart "$SERVICE_NAME"

# ---- 健康检查：带 Bearer token（不输出 token），最多重试 10 次 ----
TOKEN="$(env_file_value "$ENV_FILE" "NEXUSCORE_AUTH_TOKEN")"
[ -n "$TOKEN" ] || die "环境文件 ${ENV_FILE} 缺少 NEXUSCORE_AUTH_TOKEN，无法执行健康检查"
healthy=0
for attempt in $(seq 1 "$HEALTH_RETRIES"); do
  if curl -fsS -m 3 -H "Authorization: Bearer ${TOKEN}" "http://127.0.0.1:${PORT}${HEALTH_ENDPOINT}" >/dev/null 2>&1; then
    healthy=1
    log "健康检查通过（第 ${attempt}/${HEALTH_RETRIES} 次）：GET http://127.0.0.1:${PORT}${HEALTH_ENDPOINT}"
    break
  fi
  log "等待服务就绪（${attempt}/${HEALTH_RETRIES}）..."
  sleep 1
done
unset TOKEN

if [ "$healthy" -ne 1 ]; then
  printf '[install-remote] ERROR: 健康检查失败（已重试 %s 次）：http://127.0.0.1:%s%s\n' "$HEALTH_RETRIES" "$PORT" "$HEALTH_ENDPOINT" >&2
  printf '[install-remote] 请按以下命令排查：\n' >&2
  printf '  systemctl status %s --no-pager\n' "$SERVICE_NAME" >&2
  printf '  journalctl -u %s -n 80 --no-pager\n' "$SERVICE_NAME" >&2
  printf '[install-remote] 常见原因：环境文件 token 不一致、端口被占用、runtime 缺少 dist/main.js 或 node_modules、/usr/bin/node 版本 < 24、/var/lib/nexuscore 权限不足。\n' >&2
  exit 1
fi

log "NexusCore Runtime 已安装并启动（127.0.0.1:${PORT}，仅回环监听）"
cat <<EOF
[install-remote] 下一步：
  1. 配置 HTTPS 反代（443 -> 127.0.0.1:${PORT}；不要把 43110 直接暴露公网）：
       - Caddy：参考 packaging/remote/Caddyfile.example（自动申请 HTTPS 证书并自动支持 WebSocket）
       - Nginx：参考 packaging/remote/nginx-nexuscore.conf.example（443 ssl + Upgrade/Connection 透传）
     把示例中的 your.domain.example 替换为真实域名后重载反代服务。
  2. 在桌面端写入 %USERPROFILE%\\.nexuscore\\remote.json（仅本人可读，勿提交到版本库）：
       { "url": "https://your.domain.example", "token": "<与服务器 ${ENV_FILE} 中 NEXUSCORE_AUTH_TOKEN 相同>" }
     查看服务端 token（仅服务器 root）：sudo grep '^NEXUSCORE_AUTH_TOKEN=' ${ENV_FILE}
     （本脚本不会打印 token；不要把 token 粘贴到聊天/日志/工单中）
  3. 重启 NexusCore 桌面应用：网关检测到 remote.json 后进入远程模式（不启动本地 runtime），
     窗口直接连接远程服务；远程不可达时界面自动重连，恢复后可继续使用。
  4. 验证：curl -fsS -H "Authorization: Bearer <token>" https://your.domain.example${HEALTH_ENDPOINT}
  5. 完整部署、备份、升级、卸载与排障说明见 docs/REMOTE_DEPLOY.md
EOF
