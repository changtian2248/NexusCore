#!/usr/bin/env bash
# NexusCore Linux (x86_64 / arm64) 打包脚本：生成 .deb（appimagetool 存在时另出 AppImage）。
# 目标环境：Ubuntu 22.04 x86_64 或 Ubuntu 24.04 arm64（GitHub Actions runner 或本机 Linux）。
#
# 重要说明：
#   - 本脚本由 GitHub Actions 在干净 Ubuntu runner 上真跑：构建、真装 .deb、
#     干净 HOME 里验 CLI、卸载（x64 2026-12-21 首次全绿，run 50689918447）。
#   - 默认允许 cargo 在需要时联网拉取依赖；设置 TAURI_OFFLINE=1 时追加 --offline 与
#     CARGO_NET_OFFLINE=true（要求本机已有完整 crate 缓存）。
#   - 产物：dist-package/linux/NexusCore-<ver>-linux-<x64|arm64>.deb
#           dist-package/linux/NexusCore-<ver>-linux-<x64|arm64>.AppImage（可选，需要 appimagetool）
#   - 安装布局：/opt/nexuscore（NexusCore + resources/）、/usr/bin/nexuscore（CLI，终端里直接能用）、
#     /usr/bin/nexuscore-desktop（桌面启动脚本，.desktop 指它）、
#     /usr/share/applications/nexuscore.desktop、/usr/share/icons/hicolor/128x128/apps/nexuscore.png。
set -euo pipefail

ARCH=""
PLATFORM_ARCH=""
APPIMAGE_ARCH=""
HOST_ARCH="$(uname -m)"
case "$HOST_ARCH" in
  x86_64)
    ARCH="amd64"
    PLATFORM_ARCH="x64"
    APPIMAGE_ARCH="x86_64"
    ;;
  aarch64|arm64)
    ARCH="arm64"
    PLATFORM_ARCH="arm64"
    APPIMAGE_ARCH="aarch64"
    ;;
  *)
    ARCH="unknown"
    ;;
esac
PLATFORM="linux-${PLATFORM_ARCH}"
CARGO_TARGET="${NEXUSCORE_CARGO_TARGET:-}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
# 版本只有一个来源：根 package.json。以前各脚本各硬编码 0.1.0，改一处漏一处。
VERSION="$(node scripts/package/build-info.mjs version)"

log() { printf '[build-linux] %s\n' "$*"; }
die() { printf '[build-linux] ERROR: %s\n' "$*" >&2; exit 1; }

# ---- 0. 环境检查 ----
[ "$(uname -s)" = "Linux" ] || die "this script must run on Linux (got $(uname -s)); use scripts/package/build-windows.ps1 on Windows"
[ "$ARCH" != "unknown" ] || die "only x86_64 and aarch64/arm64 are supported (got $(uname -m))"

command -v node >/dev/null 2>&1 || die "node not found; install Node.js 24+"
command -v pnpm >/dev/null 2>&1 || die "pnpm not found; install pnpm 12 (corepack enable, or npm i -g pnpm@12.26.0)"
command -v cargo >/dev/null 2>&1 || die "cargo not found; install Rust stable (https://rustup.rs)"
command -v dpkg-deb >/dev/null 2>&1 || die "dpkg-deb not found; install dpkg-dev (apt-get install -y dpkg-dev)"

NODE_VERSION_RAW="$(node -v)"
NODE_MAJOR="${NODE_VERSION_RAW#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if ! [ "$NODE_MAJOR" -ge 24 ] 2>/dev/null; then
  die "Node.js 24+ required (found $NODE_VERSION_RAW)"
fi
log "node $NODE_VERSION_RAW, pnpm $(pnpm -v), cargo $(cargo --version | awk '{print $2}')"

TAURI_OFFLINE="${TAURI_OFFLINE:-0}"
CARGO_TARGET_DIR="${NEXUSCORE_CARGO_TARGET_DIR:-$ROOT/.dispatch/cargo-target}"
OUT_DIR="$ROOT/dist-package/linux"
STAGE="$OUT_DIR/stage"
DEB_ROOT="$OUT_DIR/NexusCore"
APPDIR="$OUT_DIR/NexusCore.AppDir"
DEB_FILE="$OUT_DIR/NexusCore-${VERSION}-${PLATFORM}.deb"
APPIMAGE_FILE="$OUT_DIR/NexusCore-${VERSION}-${PLATFORM}.AppImage"

# 只清理本脚本自己的输出目录（全部位于 dist-package/linux 下）
rm -rf "$STAGE" "$DEB_ROOT" "$APPDIR"
mkdir -p "$STAGE" \
  "$DEB_ROOT/DEBIAN" \
  "$DEB_ROOT/opt" \
  "$DEB_ROOT/usr/bin" \
  "$DEB_ROOT/usr/share/applications" \
  "$DEB_ROOT/usr/share/icons/hicolor/128x128/apps"

# ---- 1. 构建 workspace 三个包 ----
log "building @nexuscore/contracts, @nexuscore/server, @nexuscore/renderer"
pnpm --filter @nexuscore/contracts build
pnpm --filter @nexuscore/server build
pnpm --filter @nexuscore/renderer build

[ -f "apps/server/dist/main.js" ] || die "missing apps/server/dist/main.js after build"
[ -f "apps/desktop/renderer/dist/host.html" ] || die "missing apps/desktop/renderer/dist/host.html after build"
[ -f "apps/desktop/renderer/dist/index.html" ] || die "missing apps/desktop/renderer/dist/index.html after build"
[ -f "apps/desktop/gateway/server.mjs" ] || die "missing apps/desktop/gateway/server.mjs (produced by M6-BE-01)"
[ -f "apps/desktop/src-tauri/Cargo.toml" ] || die "missing apps/desktop/src-tauri/Cargo.toml (produced by M6-BE-01)"
[ -f "docs/使用手册_zh-CN.md" ] || die "missing docs/使用手册_zh-CN.md"
[ -f "docs/LICENSES.md" ] || die "missing docs/LICENSES.md"
[ -f "packaging/linux/nexuscore.desktop" ] || die "missing packaging/linux/nexuscore.desktop"

# ---- 2. 运行时（pnpm deploy，hoisted node_modules） ----
RES="$STAGE/resources"
APP="$RES/app"
mkdir -p "$APP/gateway" "$APP/renderer" "$RES/node" "$RES/docs"
log "deploying @nexuscore/server runtime -> $APP/runtime"
pnpm --filter @nexuscore/server deploy --prod --config.node-linker=hoisted "$APP/runtime"
[ -f "$APP/runtime/dist/main.js" ] || die "runtime deploy incomplete: missing dist/main.js"
[ -f "$APP/runtime/node_modules/fastify/fastify.js" ] || die "runtime deploy incomplete: missing node_modules/fastify/fastify.js"
[ -f "$APP/runtime/package.json" ] || die "runtime deploy incomplete: missing package.json"
# D19：源码和测试不进安装包。files 白名单管 deploy，这里再断言一遍，
# 白名单哪天被改坏，打包当场红，而不是把 test/ 发给用户。
for leaked in "$APP/runtime/src" "$APP/runtime/test" "$APP/runtime/dist-test" "$APP/runtime/node_modules/@nexuscore/contracts/src" "$APP/runtime/node_modules/@nexuscore/contracts/test"; do
  [ ! -e "$leaked" ] || die "runtime deploy leaked sources/tests into the package: $leaked"
done
# 打包瘦身：运行时不依赖 source map 和 TypeScript 声明文件（开发目录仍保留）。
find "$APP/runtime/dist" "$APP/runtime/node_modules/@nexuscore/contracts/dist" -type f \( -name '*.js.map' -o -name '*.d.ts' \) -delete 2>/dev/null || true

# ---- 3. 网关 / 渲染界面 / 随包 Node ----
cp "apps/desktop/gateway/server.mjs" "$APP/gateway/server.mjs"
cp -R "apps/desktop/renderer/dist/." "$APP/renderer/"
[ -f "$APP/renderer/host.html" ] || die "renderer copy incomplete: missing host.html"
[ -f "$APP/renderer/index.html" ] || die "renderer copy incomplete: missing index.html"

NODE_BIN="$(command -v node)"
cp "$NODE_BIN" "$RES/node/node"
chmod 0755 "$RES/node/node"
# 说明：随包 node 与目标机 glibc 版本相关；启动脚本优先使用它（NEXUSCORE_NODE_EXE）。
log "bundled node from $NODE_BIN"

# A11：npm 必须随包。安装引擎全靠 npm，目标用户就是没装 Node 的机器，
# 只复制 node 本身等于一键安装在干净机器上必死。按官方 Linux 布局放
# lib/node_modules/npm，服务端 findBundledNpm 按同一布局找。
NPM_SRC=""
for cand in "$(dirname "$NODE_BIN")/../lib/node_modules/npm" "$(dirname "$NODE_BIN")/node_modules/npm" "$(dirname "$NODE_BIN")/lib/node_modules/npm"; do
  if [ -f "$cand/bin/npm-cli.js" ]; then NPM_SRC="$cand"; break; fi
done
[ -n "$NPM_SRC" ] || die "npm not found next to node ($NODE_BIN); install official Node.js (it bundles npm), a node-only runtime cannot ship"
mkdir -p "$RES/node/lib/node_modules"
cp -R "$NPM_SRC" "$RES/node/lib/node_modules/npm"
log "bundled npm from $NPM_SRC"
# 构建断言：node+npm 都在，且随包 Node 满足已知执行器的 engines 交集。
node scripts/package/check-bundled-runtime.mjs "$RES/node" node

# 构建信息进包：服务端 / CLI / 关于页都读它，用户装的是哪份代码能对齐到 commit。
node scripts/package/build-info.mjs write "$RES/build-info.json" "$PLATFORM"

# ---- 4. 文档 ----
cp "docs/使用手册_zh-CN.md" "$RES/docs/使用手册.md"
cp "docs/LICENSES.md" "$RES/docs/LICENSES.md"
cp "docs/CLI_命令手册_zh-CN.md" "$RES/docs/CLI_命令手册_zh-CN.md"
cp "docs/CLI_MANUAL_en.md" "$RES/docs/CLI_MANUAL_en.md"
if [ -f "README.md" ]; then
  cp "README.md" "$RES/README.md"
fi

# ---- 5. 构建 Tauri 壳（cargo；默认允许联网，TAURI_OFFLINE=1 时强制离线） ----
CARGO_ARGS=(build --release --manifest-path apps/desktop/src-tauri/Cargo.toml --target-dir "$CARGO_TARGET_DIR")
if [ -n "$CARGO_TARGET" ]; then
  CARGO_ARGS+=(--target "$CARGO_TARGET")
fi
if [ -f "apps/desktop/src-tauri/Cargo.lock" ]; then
  CARGO_ARGS+=(--locked)
fi
if [ "$TAURI_OFFLINE" = "1" ]; then
  log "cargo build --release (offline; TAURI_OFFLINE=1)"
  CARGO_ARGS+=(--offline)
  CARGO_NET_OFFLINE=true cargo "${CARGO_ARGS[@]}"
else
  log "cargo build --release (online fetch allowed; set TAURI_OFFLINE=1 to force --offline)"
  cargo "${CARGO_ARGS[@]}"
fi
if [ -n "$CARGO_TARGET" ]; then
  TAURI_BIN="$CARGO_TARGET_DIR/$CARGO_TARGET/release/nexuscore-desktop"
else
  TAURI_BIN="$CARGO_TARGET_DIR/release/nexuscore-desktop"
fi
[ -f "$TAURI_BIN" ] || die "Tauri shell binary not found: $TAURI_BIN"

# ---- 6. 组装 deb 根目录 ----
APP_INSTALL="$DEB_ROOT/opt/nexuscore"
mkdir -p "$APP_INSTALL"
cp "$TAURI_BIN" "$APP_INSTALL/NexusCore"
chmod 0755 "$APP_INSTALL/NexusCore"
cp -R "$RES" "$APP_INSTALL/resources"

# 给不同缩放比例的桌面提供原生尺寸。
for size in 32 64 128 256 512; do
  src="apps/desktop/src-tauri/icons/${size}x${size}.png"
  if [ "$size" = 512 ]; then src="apps/desktop/src-tauri/icons/icon.png"; fi
  install -Dm0644 "$src" "$DEB_ROOT/usr/share/icons/hicolor/${size}x${size}/apps/nexuscore.png"
done
install -m0644 packaging/linux/nexuscore.desktop "$DEB_ROOT/usr/share/applications/nexuscore.desktop"

# /usr/bin/nexuscore 是 CLI，桌面是 nexuscore-desktop。装完桌面、开个新终端敲
# nexuscore 就得能用，这是产品要求，不是锦上添花；以前这个名字被桌面启动脚本
# 占着，所以桌面让位。两个 shim 都在 packaging/linux/ 里，测试直接跑那两份，
# 不在脚本里再抄一遍 heredoc 抄岔。
[ -f "$APP/runtime/dist/cli/main.js" ] || die "runtime deploy incomplete: missing dist/cli/main.js (the CLI ships inside the server runtime)"
cp "packaging/linux/nexuscore" "$DEB_ROOT/usr/bin/nexuscore"
cp "packaging/linux/nexuscore-desktop" "$DEB_ROOT/usr/bin/nexuscore-desktop"
cp "packaging/linux/install-cli.sh" "$APP_INSTALL/install-cli.sh"
chmod 0755 "$DEB_ROOT/usr/bin/nexuscore" "$DEB_ROOT/usr/bin/nexuscore-desktop" "$APP_INSTALL/install-cli.sh"

INSTALLED_SIZE="$(du -sk "$DEB_ROOT/opt" "$DEB_ROOT/usr" | awk '{sum += $1} END {print sum}')"
cat > "$DEB_ROOT/DEBIAN/control" <<EOF
Package: nexuscore
Version: ${VERSION}
Section: devel
Priority: optional
Architecture: ${ARCH}
Installed-Size: ${INSTALLED_SIZE}
Maintainer: NexusCore <noreply@nexuscore.local>
Depends: libwebkit2gtk-4.1-0 | libwebkit2gtk-4.0-37, libgtk-3-0
Description: NexusCore multi-harness AI coding workbench
 NexusCore bundles multiple AI coding harnesses into one local workbench:
 sessions, teams, missions, unified memory (NexusMemory), UI packs and backup.
 The desktop UI is a shell over the same server the nexuscore command uses,
 so the CLI works in a terminal as soon as the package is installed.
 Runtime data is stored in ~/.nexuscore by default and is kept on uninstall.
 The Linux packages are built in CI and are NOT code-signed; SHA256SUMS
 ships next to the .deb so a download can be checked.
EOF
chmod 0644 "$DEB_ROOT/DEBIAN/control"
# D19 maintainer scripts：装完刷桌面/图标缓存，卸载前提醒还开着（不强杀），
# 卸载后数据保留并说清在哪。脚本在 packaging/linux/debian/，不在这里抄 heredoc。
for script in postinst prerm postrm; do
  cp "packaging/linux/debian/$script" "$DEB_ROOT/DEBIAN/$script"
  chmod 0755 "$DEB_ROOT/DEBIAN/$script"
done
# dpkg 的文件校验清单：dpkg --verify 靠它查包内文件有没有被动过。
( cd "$DEB_ROOT" && find opt usr -type f -print0 | sort -z | xargs -0 md5sum ) > "$DEB_ROOT/DEBIAN/md5sums"
chmod 0644 "$DEB_ROOT/DEBIAN/md5sums"

log "building .deb -> $DEB_FILE"
DPKG_HELP="$(dpkg-deb --help 2>&1 || true)"
if printf '%s' "$DPKG_HELP" | grep -q -- '--root-owner-group'; then
  dpkg-deb --root-owner-group --build "$DEB_ROOT" "$DEB_FILE"
else
  dpkg-deb --build "$DEB_ROOT" "$DEB_FILE"
fi
[ -f "$DEB_FILE" ] || die ".deb was not produced: $DEB_FILE"
log ".deb built: $DEB_FILE ($(du -h "$DEB_FILE" | awk '{print $1}'))"

# ---- 7. 可选 AppImage ----
if command -v appimagetool >/dev/null 2>&1; then
  log "appimagetool found; building AppImage"
  mkdir -p "$APPDIR/opt"
  cp -R "$APP_INSTALL" "$APPDIR/opt/nexuscore"
  cp "packaging/linux/nexuscore.desktop" "$APPDIR/nexuscore.desktop"
  cp "apps/desktop/src-tauri/icons/icon.png" "$APPDIR/nexuscore.png"
  ln -sf "nexuscore.png" "$APPDIR/.DirIcon"
  cat > "$APPDIR/AppRun" <<'APPRUN'
#!/bin/sh
set -eu
HERE="$(dirname "$(readlink -f "$0")")"
export NEXUSCORE_DATA_DIR="${NEXUSCORE_DATA_DIR:-$HOME/.nexuscore}"
export NEXUSCORE_GATEWAY_ENTRY="$HERE/opt/nexuscore/resources/app/gateway/server.mjs"
export NEXUSCORE_RENDERER_DIR="$HERE/opt/nexuscore/resources/app/renderer"
export NEXUSCORE_RUNTIME_DIR="$HERE/opt/nexuscore/resources/app/runtime"
export NEXUSCORE_NODE_EXE="$HERE/opt/nexuscore/resources/node/node"
# AppImage 没法往 PATH 里装东西，所以 CLI 从这里进：
#   ./NexusCore.AppImage cli session list
# 要终端里直接敲 nexuscore，用 .deb，或者解包后跑 opt/nexuscore/install-cli.sh。
if [ "${1:-}" = "cli" ]; then
  shift
  exec "$HERE/opt/nexuscore/resources/node/node" "$HERE/opt/nexuscore/resources/app/runtime/dist/cli/main.js" "$@"
fi
exec "$HERE/opt/nexuscore/NexusCore" "$@"
APPRUN
  chmod 0755 "$APPDIR/AppRun"
  if ARCH="$APPIMAGE_ARCH" appimagetool "$APPDIR" "$APPIMAGE_FILE"; then
    log "AppImage built: $APPIMAGE_FILE"
  else
    log "WARNING: appimagetool failed; AppImage skipped (.deb is still available)"
  fi
else
  log "appimagetool not found; skipping AppImage (install appimagetool to enable it). The .deb is the primary Linux artifact."
fi

# D19 发布校验：SHA256SUMS + build-info.txt（Windows 早就有，Linux 跟上）。
# 未签名就如实写未签名；校验和只能证明下载没坏/没被换，不能证明来源。
( cd "$OUT_DIR" && sha256sum ./*.deb $(ls ./*.AppImage >/dev/null 2>&1 && echo ./*.AppImage) > SHA256SUMS )
{
  echo "NexusCore Linux build info"
  echo "=========================="
  cat "$RES/build-info.json"
  echo "signed: false (the .deb/AppImage are NOT code-signed; SHA256SUMS proves the download is intact, not who built it)"
  echo ""
  echo "artifacts:"
  cat "$OUT_DIR/SHA256SUMS"
} > "$OUT_DIR/build-info.txt"
log "done. artifacts in $OUT_DIR"
ls -lh "$OUT_DIR"/*.deb 2>/dev/null || true
