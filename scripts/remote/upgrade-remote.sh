#!/usr/bin/env bash
# NexusCore 远程 Runtime 升级脚本（原子切换 + 健康检查失败自动回滚）
# 用法：sudo bash upgrade-remote.sh --runtime-dir <新 runtime 目录>
#
# 流程：
#   1. 校验新 runtime 目录（含 dist/main.js 与 node_modules）与现有安装；
#   2. 把新目录复制到 /opt/nexuscore/runtime.new.<时间>.<pid> 并规范权限；
#   3. 旧 /opt/nexuscore/runtime -> /opt/nexuscore/runtime.prev（已有 runtime.prev 先改名为 runtime.prev.<时间> 保留）；
#   4. 新目录切换为 /opt/nexuscore/runtime，systemctl restart nexuscore；
#   5. 带 token 健康检查（重试 <= 10 次）：
#        - 成功：打印成功，保留 runtime.prev 供手工回滚；
#        - 失败：把失败的 runtime 移到 runtime.failed.<时间>（不删除现场），
#                把 runtime.prev 还原为 /opt/nexuscore/runtime，restart 后 exit 1。
#
# 说明：本脚本未在真实远程服务器上执行验证（本机为 Windows、无 WSL/Docker/虚拟化），已通过 bash -n 语法检查；
#       详见 docs/REMOTE_DEPLOY.md「验证状态」。全程不打印 token。

set -euo pipefail

SERVICE_NAME="nexuscore"
INSTALL_ROOT="/opt/nexuscore"
RUNTIME_DIR="${INSTALL_ROOT}/runtime"
RUNTIME_PREV="${INSTALL_ROOT}/runtime.prev"
ENV_FILE="/etc/nexuscore/nexuscore.env"
UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"
HEALTH_ENDPOINT="/api/v1/health"
HEALTH_RETRIES=10
DEFAULT_PORT="43110"

RUNTIME_SRC=""

log() { printf '[upgrade-remote] %s\n' "$*"; }
warn() { printf '[upgrade-remote] WARNING: %s\n' "$*" >&2; }
die() { printf '[upgrade-remote] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：sudo bash upgrade-remote.sh --runtime-dir <新 runtime 目录>

必填：
  --runtime-dir <目录>   新版本 runtime 目录（含 dist/main.js 与 node_modules，
                         由 pnpm --filter @nexuscore/server deploy --prod --config.node-linker=hoisted <dir> 生成）

可选：
  -h, --help             显示本帮助

回滚：健康检查失败时脚本会自动回滚到 /opt/nexuscore/runtime.prev 并退出 1；
      升级成功后会保留 runtime.prev，可按 docs/REMOTE_DEPLOY.md「升级与回滚」手工回退。
EOF
}

# 从 EnvironmentFile 读取指定键的值（纯文本解析，不 source；调用方不得把结果写入日志）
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
    -h|--help)
      usage; exit 0 ;;
    *)
      usage >&2
      die "未知参数：$1" ;;
  esac
done

[ -n "$RUNTIME_SRC" ] || { usage >&2; die "缺少必填参数 --runtime-dir"; }

# ---- 前置检查 ----
[ "$(id -u)" -eq 0 ] || die "请使用 root 运行（sudo bash $0 --runtime-dir <目录>）"
command -v systemctl >/dev/null 2>&1 || die "未找到 systemctl：本脚本面向使用 systemd 的 Ubuntu 22.04+ / Debian 系服务器"
command -v curl >/dev/null 2>&1 || die "未找到 curl：请先安装（apt-get update && apt-get install -y curl）"

[ -d "$RUNTIME_DIR" ] || die "未发现已安装的 runtime（${RUNTIME_DIR}）；请先运行 install-remote.sh"
[ -f "$UNIT_PATH" ] || die "未发现 systemd unit（${UNIT_PATH}）；请先运行 install-remote.sh"
[ -f "$ENV_FILE" ] || die "未发现环境文件（${ENV_FILE}）；请先运行 install-remote.sh"

[ -d "$RUNTIME_SRC" ] || die "--runtime-dir 不存在或不是目录：${RUNTIME_SRC}"
RUNTIME_SRC="$(cd "$RUNTIME_SRC" && pwd -P)"
if [ "$RUNTIME_SRC" = "$RUNTIME_DIR" ]; then
  die "--runtime-dir 不能是当前安装目录本身（${RUNTIME_DIR}）"
fi
[ -f "${RUNTIME_SRC}/dist/main.js" ] || die "新 runtime 目录缺少 dist/main.js：${RUNTIME_SRC}"
[ -d "${RUNTIME_SRC}/node_modules" ] || die "新 runtime 目录缺少 node_modules（请用 pnpm deploy --prod --config.node-linker=hoisted 生成）：${RUNTIME_SRC}"

# 端口与 token：从现有环境文件读取（不打印 token）
PORT="$(env_file_value "$ENV_FILE" "NEXUSCORE_PORT")"
[ -n "$PORT" ] || PORT="$DEFAULT_PORT"
case "$PORT" in
  ''|*[!0-9]*) die "环境文件 ${ENV_FILE} 中的 NEXUSCORE_PORT 非法" ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  die "环境文件 ${ENV_FILE} 中的 NEXUSCORE_PORT 超出范围（1-65535）"
fi
TOKEN="$(env_file_value "$ENV_FILE" "NEXUSCORE_AUTH_TOKEN")"
[ -n "$TOKEN" ] || die "环境文件 ${ENV_FILE} 缺少 NEXUSCORE_AUTH_TOKEN，无法执行健康检查"
unset TOKEN

# ---- 复制新 runtime 到 staging 目录（失败也不破坏现有 runtime）----
STAMP="$(date +%Y%m%d-%H%M%S)"
STAGING="${INSTALL_ROOT}/runtime.new.${STAMP}.$$"
log "复制新 runtime：${RUNTIME_SRC} -> ${STAGING}"
mkdir -p "$STAGING"
cp -a "${RUNTIME_SRC}/." "${STAGING}/"
chown -R root:root "$STAGING"
chmod -R a+rX "$STAGING"

# ---- 备份旧 runtime 为 runtime.prev（已有的旧 prev 改名保留，不删除）----
if [ -e "$RUNTIME_PREV" ]; then
  PREV_ROTATED="${INSTALL_ROOT}/runtime.prev.${STAMP}"
  log "已存在 ${RUNTIME_PREV}：改名为 ${PREV_ROTATED} 保留"
  mv "$RUNTIME_PREV" "$PREV_ROTATED"
fi
log "备份当前 runtime：${RUNTIME_DIR} -> ${RUNTIME_PREV}"
mv "$RUNTIME_DIR" "$RUNTIME_PREV"

if ! mv "$STAGING" "$RUNTIME_DIR"; then
  # 切换失败：立即恢复上一版本 runtime；staging 保留为失败现场
  if [ ! -d "$RUNTIME_DIR" ] && [ -d "$RUNTIME_PREV" ]; then
    mv "$RUNTIME_PREV" "$RUNTIME_DIR" || warn "恢复 ${RUNTIME_DIR} 失败，请人工把 ${RUNTIME_PREV} 移回 ${RUNTIME_DIR}"
  fi
  die "切换新 runtime 失败；失败现场保留在 ${STAGING}（未删除）"
fi
log "新 runtime 已切换：${RUNTIME_DIR}"

# ---- 健康检查（失败则自动回滚）----
health_check() {
  local token attempt
  token="$(env_file_value "$ENV_FILE" "NEXUSCORE_AUTH_TOKEN")"
  [ -n "$token" ] || return 1
  for attempt in $(seq 1 "$HEALTH_RETRIES"); do
    if curl -fsS -m 3 -H "Authorization: Bearer ${token}" "http://127.0.0.1:${PORT}${HEALTH_ENDPOINT}" >/dev/null 2>&1; then
      unset token
      return 0
    fi
    log "等待服务就绪（${attempt}/${HEALTH_RETRIES}）..."
    sleep 1
  done
  unset token
  return 1
}

rollback() {
  local reason="$1"
  local failed_dir="${INSTALL_ROOT}/runtime.failed.${STAMP}"
  warn "升级失败（${reason}）；开始自动回滚到上一版本 runtime ..."
  if [ -d "$RUNTIME_DIR" ]; then
    if ! mv "$RUNTIME_DIR" "$failed_dir"; then
      warn "无法移走失败的 runtime（${RUNTIME_DIR}）；为保留现场未做自动回滚"
      warn "请手工排查后恢复：mv ${RUNTIME_PREV} ${RUNTIME_DIR} && systemctl restart ${SERVICE_NAME}"
      return 1
    fi
  fi
  if [ ! -d "$RUNTIME_PREV" ]; then
    warn "未找到上一版本备份 ${RUNTIME_PREV}，无法自动回滚；失败现场保留在 ${failed_dir}"
    return 1
  fi
  if mv "$RUNTIME_PREV" "$RUNTIME_DIR"; then
    systemctl restart "$SERVICE_NAME" || warn "回滚后重启 ${SERVICE_NAME} 失败，请查看 journalctl -u ${SERVICE_NAME}"
    warn "已自动回滚到上一版本（${RUNTIME_DIR}）；失败的升级现场保留在 ${failed_dir}（未删除），排查后可手工清理"
    return 0
  fi
  warn "回滚切换失败：请人工把 ${RUNTIME_PREV} 移回 ${RUNTIME_DIR} 并执行 systemctl restart ${SERVICE_NAME}"
  return 1
}

log "重启服务 ${SERVICE_NAME} ..."
if ! systemctl restart "$SERVICE_NAME"; then
  rollback "systemctl restart ${SERVICE_NAME} 失败" || true
  exit 1
fi

if health_check; then
  log "升级成功：${RUNTIME_DIR} 已切换到新版本，服务健康检查通过（127.0.0.1:${PORT}${HEALTH_ENDPOINT}）"
  log "上一版本备份保留在 ${RUNTIME_PREV}（未删除）；如需手工回滚见 docs/REMOTE_DEPLOY.md「升级与回滚」"
  exit 0
fi

printf '[upgrade-remote] ERROR: 健康检查失败（已重试 %s 次）：http://127.0.0.1:%s%s\n' "$HEALTH_RETRIES" "$PORT" "$HEALTH_ENDPOINT" >&2
if rollback "健康检查失败"; then
  printf '[upgrade-remote] 已回滚到上一版本 runtime。排查命令：systemctl status %s --no-pager；journalctl -u %s -n 80 --no-pager\n' "$SERVICE_NAME" "$SERVICE_NAME" >&2
else
  printf '[upgrade-remote] 自动回滚未完成，请按上面的 WARNING 手工处理；排查命令：systemctl status %s --no-pager；journalctl -u %s -n 80 --no-pager\n' "$SERVICE_NAME" "$SERVICE_NAME" >&2
fi
exit 1
