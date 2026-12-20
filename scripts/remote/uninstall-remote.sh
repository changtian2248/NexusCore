#!/usr/bin/env bash
# NexusCore 远程 Runtime 卸载脚本
# 用法：sudo bash uninstall-remote.sh [--data-dir /var/lib/nexuscore] [--purge-data --yes-purge-data]
#
# 行为：
#   - 默认：停止并禁用服务，删除 systemd unit、/opt/nexuscore（runtime 与 runtime.bak.*/runtime.prev* 备份）、
#           删除 /etc/nexuscore/nexuscore.env（含访问 token，删除后 token 失效）；
#           **保留数据目录（默认 /var/lib/nexuscore）** 与 nexuscore 系统用户/组（不自动删除）。
#   - 仅当同时传入 --purge-data --yes-purge-data 时才删除数据目录（不可恢复，请先备份）。
#
# 说明：本脚本未在真实远程服务器上执行验证（本机为 Windows、无 WSL/Docker/虚拟化），已通过 bash -n 语法检查；
#       详见 docs/REMOTE_DEPLOY.md「卸载与数据保留」。

set -euo pipefail

SERVICE_NAME="nexuscore"
SERVICE_USER="nexuscore"
SERVICE_GROUP="nexuscore"
INSTALL_ROOT="/opt/nexuscore"
UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"
ENV_DIR="/etc/nexuscore"
ENV_FILE="${ENV_DIR}/nexuscore.env"

DATA_DIR="/var/lib/nexuscore"
PURGE_DATA=0
CONFIRM_PURGE=0

log() { printf '[uninstall-remote] %s\n' "$*"; }
warn() { printf '[uninstall-remote] WARNING: %s\n' "$*" >&2; }
die() { printf '[uninstall-remote] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：sudo bash uninstall-remote.sh [选项]

可选：
  --data-dir <目录>      数据目录（默认 /var/lib/nexuscore）
  --purge-data           连同数据目录一起删除（必须同时传入 --yes-purge-data；不可恢复，请先备份）
  --yes-purge-data       二次确认参数：确认删除数据目录
  -h, --help             显示本帮助

默认保留数据目录（SQLite 数据库、记忆、备份等）；卸载程序、unit 与环境文件（token）默认删除。
EOF
}

# ---- 参数解析 ----
while [ "$#" -gt 0 ]; do
  case "$1" in
    --data-dir)
      [ "$#" -ge 2 ] || die "--data-dir 需要一个目录参数"
      DATA_DIR="$2"; shift 2 ;;
    --data-dir=*)
      DATA_DIR="${1#*=}"; shift ;;
    --purge-data)
      PURGE_DATA=1; shift ;;
    --yes-purge-data)
      CONFIRM_PURGE=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      usage >&2
      die "未知参数：$1" ;;
  esac
done

# 二次确认：--purge-data 必须搭配 --yes-purge-data；单独的 --yes-purge-data 无效
if [ "$CONFIRM_PURGE" -eq 1 ] && [ "$PURGE_DATA" -ne 1 ]; then
  usage >&2
  die "--yes-purge-data 必须与 --purge-data 同时使用"
fi
if [ "$PURGE_DATA" -eq 1 ] && [ "$CONFIRM_PURGE" -ne 1 ]; then
  printf '[uninstall-remote] 已指定 --purge-data，但缺少确认参数 --yes-purge-data。\n' >&2
  printf '[uninstall-remote] 数据目录含数据库/记忆/备份，删除后不可恢复；确认彻底删除请执行：\n' >&2
  printf '  sudo bash %s --purge-data --yes-purge-data --data-dir %s\n' "$0" "$DATA_DIR" >&2
  exit 1
fi

# ---- 前置检查 ----
[ "$(id -u)" -eq 0 ] || die "请使用 root 运行（sudo bash $0 ...）"
command -v systemctl >/dev/null 2>&1 || die "未找到 systemctl：本脚本面向使用 systemd 的 Ubuntu 22.04+ / Debian 系服务器"

# 数据目录路径安全校验（仅 --purge-data 时才真正删除，但始终校验形态）
case "$DATA_DIR" in
  /*) ;;
  *) die "--data-dir 必须是绝对路径：${DATA_DIR}" ;;
esac
DATA_DIR="${DATA_DIR%/}"
[ -n "$DATA_DIR" ] || die "--data-dir 不能是根目录"
if [ "$PURGE_DATA" -eq 1 ]; then
  # 至少形如 /var/lib/nexuscore（两层以上），避免误删顶层目录
  SLASH_COUNT="$(printf '%s' "$DATA_DIR" | tr -cd '/' | wc -c | tr -d ' ')"
  if [ "$SLASH_COUNT" -lt 2 ]; then
    die "拒绝删除过于宽泛的数据目录（${DATA_DIR}）：数据目录至少应形如 /var/lib/nexuscore"
  fi
fi

# ---- 1. 停止并禁用服务 ----
if systemctl disable --now "$SERVICE_NAME" 2>/dev/null; then
  log "已停止并禁用服务 ${SERVICE_NAME}"
else
  warn "systemctl disable --now ${SERVICE_NAME} 未成功（服务可能尚未安装或已停止），继续清理"
fi

# ---- 2. 删除 systemd unit ----
if [ -f "$UNIT_PATH" ]; then
  rm -f "$UNIT_PATH"
  log "已删除 unit：${UNIT_PATH}"
else
  log "unit 不存在，跳过：${UNIT_PATH}"
fi
systemctl daemon-reload 2>/dev/null || true
systemctl reset-failed "$SERVICE_NAME" 2>/dev/null || true

# ---- 3. 删除程序目录 /opt/nexuscore（含 runtime 与历史备份）----
if [ -d "$INSTALL_ROOT" ]; then
  rm -rf "$INSTALL_ROOT"
  log "已删除程序目录：${INSTALL_ROOT}（含 runtime、runtime.bak.*、runtime.prev*）"
else
  log "程序目录不存在，跳过：${INSTALL_ROOT}"
fi

# ---- 4. 删除环境文件（含访问 token）----
if [ -f "$ENV_FILE" ]; then
  rm -f "$ENV_FILE"
  log "已删除环境文件：${ENV_FILE}（其中的访问 token 已移除并失效）"
else
  log "环境文件不存在，跳过：${ENV_FILE}"
fi
if [ -d "$ENV_DIR" ]; then
  if rmdir "$ENV_DIR" 2>/dev/null; then
    log "已删除空目录：${ENV_DIR}"
  else
    log "保留目录 ${ENV_DIR}（仍有其它文件）"
  fi
fi

# ---- 5. 数据目录：默认保留；仅 --purge-data --yes-purge-data 才删除 ----
if [ "$PURGE_DATA" -eq 1 ]; then
  if [ -d "$DATA_DIR" ]; then
    rm -rf "$DATA_DIR"
    log "已按 --purge-data --yes-purge-data 删除数据目录：${DATA_DIR}（不可恢复）"
  else
    log "数据目录不存在，无需删除：${DATA_DIR}"
  fi
else
  if [ -d "$DATA_DIR" ]; then
    log "已保留数据目录：${DATA_DIR}（数据库、记忆、备份等数据仍在）"
    log "如需彻底删除数据：sudo bash $0 --purge-data --yes-purge-data --data-dir ${DATA_DIR}（不可恢复，请先备份）"
  else
    log "数据目录不存在：${DATA_DIR}"
  fi
fi

log "说明：系统用户 ${SERVICE_USER} / 组 ${SERVICE_GROUP} 默认保留（不自动删除）；如需移除请手工 userdel/delgroup。"
log "卸载完成。"
