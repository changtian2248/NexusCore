#!/usr/bin/env bash
# NexusCore macOS 打包脚本（Intel x86_64 与 Apple Silicon arm64）：生成 .dmg 与 .app.zip。
#
# 签名策略（诚实标注）：
#   - 若配置 APPLE_SIGNING_IDENTITY（Developer ID Application 证书已导入 keychain），
#     按 inside-out 顺序使用 hardened runtime + timestamp 签名全部嵌套 Mach-O 二进制与 .app。
#   - 否则执行 ad-hoc 签名（codesign --force --sign -）：Apple Silicon 上未签名二进制会被
#     内核 AMFI 直接 SIGKILL，ad-hoc 可保证本地校验与启动；但触发 macOS Gatekeeper 提示
#     （"无法验证开发者" / "已损坏"），解锁正式分发需 Apple Developer Program（$99/年）
#     + Developer ID Application 证书 + notarytool 公证 + stapler 装订。
#
# 用法：bash scripts/package/build-macos.sh [--arch x64|arm64] [--target <rust-triple>]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

ARCH_LABEL=""
RUST_TARGET=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --arch)
      [ "$#" -ge 2 ] || { echo "missing value for --arch" >&2; exit 2; }
      ARCH_LABEL="$2"
      shift 2
      ;;
    --target)
      [ "$#" -ge 2 ] || { echo "missing value for --target" >&2; exit 2; }
      RUST_TARGET="$2"
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

log() { printf '[build-macos] %s\n' "$*"; }
die() { printf '[build-macos] ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "this script must run on macOS (got $(uname -s))"

if [ -z "$ARCH_LABEL" ]; then
  case "$(uname -m)" in
    arm64|aarch64) ARCH_LABEL="arm64" ;;
    x86_64) ARCH_LABEL="x64" ;;
    *) die "unsupported macOS architecture: $(uname -m)" ;;
  esac
fi

case "$ARCH_LABEL" in
  arm64)
    MACHO_ARCH="arm64"
    RUST_TARGET="${RUST_TARGET:-aarch64-apple-darwin}"
    ;;
  x64)
    MACHO_ARCH="x86_64"
    RUST_TARGET="${RUST_TARGET:-x86_64-apple-darwin}"
    ;;
  *)
    die "unsupported --arch value: $ARCH_LABEL (expected x64 or arm64)"
    ;;
esac

PLATFORM="darwin-${ARCH_LABEL}"
VERSION="$(node scripts/package/build-info.mjs version)"

for tool in node pnpm cargo codesign hdiutil ditto lipo sips iconutil file; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found"
done

NODE_VERSION_RAW="$(node -v)"
NODE_MAJOR="${NODE_VERSION_RAW#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if ! [ "$NODE_MAJOR" -ge 24 ] 2>/dev/null; then
  die "Node.js 24+ required (found $NODE_VERSION_RAW)"
fi
NODE_BIN="$(command -v node)"
NODE_ARCHS="$(lipo -archs "$NODE_BIN")"
printf ' %s ' "$NODE_ARCHS" | grep -q " $MACHO_ARCH " || die "bundled node ($NODE_BIN) archs [$NODE_ARCHS] do not include $MACHO_ARCH"
log "node $NODE_VERSION_RAW ($NODE_ARCHS), pnpm $(pnpm -v), cargo $(cargo --version | awk '{print $2}'), target=$RUST_TARGET"

TAURI_OFFLINE="${TAURI_OFFLINE:-0}"
CARGO_TARGET_DIR="${NEXUSCORE_CARGO_TARGET_DIR:-$ROOT/.dispatch/cargo-target}"
OUT_DIR="$ROOT/dist-package/macos"
APP_BUNDLE="$OUT_DIR/NexusCore.app"
DMG_STAGE="$OUT_DIR/dmg-stage"
ICONSET_DIR="$OUT_DIR/nexuscore.iconset"
DMG_FILE="$OUT_DIR/NexusCore-${VERSION}-${PLATFORM}.dmg"
ZIP_FILE="$OUT_DIR/NexusCore-${VERSION}-${PLATFORM}-app.zip"

rm -rf "$APP_BUNDLE" "$DMG_STAGE" "$ICONSET_DIR" "$DMG_FILE" "$ZIP_FILE"
mkdir -p "$OUT_DIR" "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"

# ---- 1. 构建 workspace 三个包 ----
log "building @nexuscore/contracts, @nexuscore/server, @nexuscore/renderer"
pnpm --filter @nexuscore/contracts build
pnpm --filter @nexuscore/server build
pnpm --filter @nexuscore/renderer build

[ -f "apps/server/dist/main.js" ] || die "missing apps/server/dist/main.js"
[ -f "apps/desktop/renderer/dist/host.html" ] || die "missing apps/desktop/renderer/dist/host.html"
[ -f "apps/desktop/renderer/dist/index.html" ] || die "missing apps/desktop/renderer/dist/index.html"
[ -f "apps/desktop/gateway/server.mjs" ] || die "missing apps/desktop/gateway/server.mjs"
[ -f "apps/desktop/src-tauri/Cargo.toml" ] || die "missing apps/desktop/src-tauri/Cargo.toml"

# ---- 2. 组装 Contents/Resources ----
RES="$APP_BUNDLE/Contents/Resources"
APP="$RES/app"
mkdir -p "$APP/gateway" "$APP/renderer" "$RES/node" "$RES/docs" "$RES/bin"
log "deploying @nexuscore/server runtime -> $APP/runtime"
pnpm --filter @nexuscore/server deploy --prod --config.node-linker=hoisted "$APP/runtime"
[ -f "$APP/runtime/dist/main.js" ] || die "runtime deploy incomplete: missing dist/main.js"
[ -f "$APP/runtime/dist/cli/main.js" ] || die "runtime deploy incomplete: missing dist/cli/main.js"
[ -f "$APP/runtime/node_modules/fastify/fastify.js" ] || die "runtime deploy incomplete: missing fastify"
for leaked in "$APP/runtime/src" "$APP/runtime/test" "$APP/runtime/dist-test" "$APP/runtime/node_modules/@nexuscore/contracts/src" "$APP/runtime/node_modules/@nexuscore/contracts/test"; do
  [ ! -e "$leaked" ] || die "runtime deploy leaked sources/tests: $leaked"
done
# 打包瘦身：运行时不依赖 source map 和 TypeScript 声明文件（开发目录仍保留）。
find "$APP/runtime/dist" "$APP/runtime/node_modules/@nexuscore/contracts/dist" -type f \( -name '*.js.map' -o -name '*.d.ts' \) -delete 2>/dev/null || true

cp "apps/desktop/gateway/server.mjs" "$APP/gateway/server.mjs"
cp -R "apps/desktop/renderer/dist/." "$APP/renderer/"

cp "$NODE_BIN" "$RES/node/node"
chmod 0755 "$RES/node/node"
NPM_SRC=""
for cand in "$(dirname "$NODE_BIN")/../lib/node_modules/npm" "$(dirname "$NODE_BIN")/node_modules/npm"; do
  if [ -f "$cand/bin/npm-cli.js" ]; then NPM_SRC="$cand"; break; fi
done
[ -n "$NPM_SRC" ] || die "npm not found next to node ($NODE_BIN)"
mkdir -p "$RES/node/lib/node_modules"
cp -R "$NPM_SRC" "$RES/node/lib/node_modules/npm"
node scripts/package/check-bundled-runtime.mjs "$RES/node" node

node scripts/package/build-info.mjs write "$RES/build-info.json" "$PLATFORM"

cp "docs/使用手册_zh-CN.md" "$RES/docs/使用手册.md"
cp "docs/LICENSES.md" "$RES/docs/LICENSES.md"
cp "docs/CLI_命令手册_zh-CN.md" "$RES/docs/CLI_命令手册_zh-CN.md"
cp "docs/CLI_MANUAL_en.md" "$RES/docs/CLI_MANUAL_en.md"
if [ -f "README.md" ]; then
  cp "README.md" "$RES/README.md"
fi

cp "packaging/macos/nexuscore" "$RES/bin/nexuscore"
cp "packaging/macos/install-cli.sh" "$RES/install-cli.sh"
chmod 0755 "$RES/bin/nexuscore" "$RES/install-cli.sh"

# ---- 3. 生成 .icns 图标（利用 macOS 自带 sips + iconutil） ----
mkdir -p "$ICONSET_DIR"
ICON_SRC="apps/desktop/src-tauri/icons/icon.png"
sips -z 16 16 "$ICON_SRC" --out "$ICONSET_DIR/icon_16x16.png" >/dev/null
sips -z 32 32 "$ICON_SRC" --out "$ICONSET_DIR/icon_16x16@2x.png" >/dev/null
sips -z 32 32 "$ICON_SRC" --out "$ICONSET_DIR/icon_32x32.png" >/dev/null
sips -z 64 64 "$ICON_SRC" --out "$ICONSET_DIR/icon_32x32@2x.png" >/dev/null
sips -z 128 128 "$ICON_SRC" --out "$ICONSET_DIR/icon_128x128.png" >/dev/null
sips -z 256 256 "$ICON_SRC" --out "$ICONSET_DIR/icon_128x128@2x.png" >/dev/null
sips -z 256 256 "$ICON_SRC" --out "$ICONSET_DIR/icon_256x256.png" >/dev/null
sips -z 512 512 "$ICON_SRC" --out "$ICONSET_DIR/icon_256x256@2x.png" >/dev/null
sips -z 512 512 "$ICON_SRC" --out "$ICONSET_DIR/icon_512x512.png" >/dev/null
sips -z 1024 1024 "$ICON_SRC" --out "$ICONSET_DIR/icon_512x512@2x.png" >/dev/null
iconutil -c icns "$ICONSET_DIR" -o "$RES/nexuscore.icns"
rm -rf "$ICONSET_DIR"

# ---- 4. 构建 Tauri 壳并校验 Mach-O 架构 ----
CARGO_ARGS=(build --release --target "$RUST_TARGET" --manifest-path apps/desktop/src-tauri/Cargo.toml --target-dir "$CARGO_TARGET_DIR")
if [ -f "apps/desktop/src-tauri/Cargo.lock" ]; then
  CARGO_ARGS+=(--locked)
fi
if [ "$TAURI_OFFLINE" = "1" ]; then
  log "cargo build --release (offline; TAURI_OFFLINE=1)"
  CARGO_ARGS+=(--offline)
  CARGO_NET_OFFLINE=true cargo "${CARGO_ARGS[@]}"
else
  log "cargo build --release (target=$RUST_TARGET)"
  cargo "${CARGO_ARGS[@]}"
fi
TAURI_BIN="$CARGO_TARGET_DIR/$RUST_TARGET/release/nexuscore-desktop"
[ -f "$TAURI_BIN" ] || die "Tauri shell binary not found: $TAURI_BIN"
BIN_ARCHS="$(lipo -archs "$TAURI_BIN")"
printf ' %s ' "$BIN_ARCHS" | grep -q " $MACHO_ARCH " || die "Tauri binary archs [$BIN_ARCHS] do not include $MACHO_ARCH"
cp "$TAURI_BIN" "$APP_BUNDLE/Contents/MacOS/NexusCore"
chmod 0755 "$APP_BUNDLE/Contents/MacOS/NexusCore"

# ---- 5. 写入 Info.plist ----
cat > "$APP_BUNDLE/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>NexusCore</string>
  <key>CFBundleExecutable</key>
  <string>NexusCore</string>
  <key>CFBundleIconFile</key>
  <string>nexuscore</string>
  <key>CFBundleIdentifier</key>
  <string>com.nexuscore.desktop</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>NexusCore</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>
EOF

# ---- 6. inside-out 签名（有 Developer ID 则正式签，否则 ad-hoc 签） ----
SIGN_MODE="ad-hoc"
SIGN_IDENTITY="-"
CODESIGN_EXTRA=()
if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
  SIGN_MODE="developer-id"
  SIGN_IDENTITY="$APPLE_SIGNING_IDENTITY"
  CODESIGN_EXTRA=(--options runtime --timestamp)
  log "signing with Developer ID identity: $SIGN_IDENTITY"
else
  log "APPLE_SIGNING_IDENTITY not set; performing ad-hoc signing (Gatekeeper will warn on downloaded copies)"
fi

# 先签嵌套 Mach-O 二进制（随包 node 与可能存在的原生模块），再签主程序与 .app 包。
# 使用 ${arr[@]+"${arr[@]}"} 兼容 macOS 自带 bash 3.2 + set -u 的空数组展开。
while IFS= read -r -d '' candidate; do
  if file -b "$candidate" | grep -q "Mach-O"; then
    codesign --force ${CODESIGN_EXTRA[@]+"${CODESIGN_EXTRA[@]}"} --sign "$SIGN_IDENTITY" "$candidate"
  fi
done < <(find "$RES" -type f \( -name "node" -o -name "*.node" -o -name "*.dylib" -o -name "*.so" \) -print0)

codesign --force ${CODESIGN_EXTRA[@]+"${CODESIGN_EXTRA[@]}"} --sign "$SIGN_IDENTITY" "$APP_BUNDLE/Contents/MacOS/NexusCore"
codesign --force ${CODESIGN_EXTRA[@]+"${CODESIGN_EXTRA[@]}"} --sign "$SIGN_IDENTITY" "$APP_BUNDLE"
codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE"

# ---- 7. 打包 .dmg 与 .app.zip ----
mkdir -p "$DMG_STAGE"
cp -R "$APP_BUNDLE" "$DMG_STAGE/NexusCore.app"
ln -s /Applications "$DMG_STAGE/Applications"
if [ "$SIGN_MODE" = "ad-hoc" ]; then
  cat > "$DMG_STAGE/INSTALL-NOTES.txt" <<'NOTES'
NexusCore macOS 安装说明（ad-hoc 签名 / 未公证）

1. 将 NexusCore.app 拖入 Applications 文件夹。
2. 当前包未附带 Apple Developer ID 签名与公证，首次打开可能被 Gatekeeper 拦截
   （提示“无法验证开发者”或“应用已损坏”）。可按以下任一方式放行：
   - 右键点击 NexusCore.app -> 打开 -> 再次确认打开；或
   - 在终端执行：xattr -dr com.apple.quarantine /Applications/NexusCore.app
3. 在终端安装 CLI：
   sh /Applications/NexusCore.app/Contents/Resources/install-cli.sh
4. 用户数据保存在 ~/.nexuscore，卸载应用不会删除。
NOTES
else
  cat > "$DMG_STAGE/INSTALL-NOTES.txt" <<'NOTES'
NexusCore macOS 安装说明

1. 将 NexusCore.app 拖入 Applications 文件夹。
2. 在终端安装 CLI：
   sh /Applications/NexusCore.app/Contents/Resources/install-cli.sh
3. 用户数据保存在 ~/.nexuscore，卸载应用不会删除。
NOTES
fi

log "creating .dmg -> $DMG_FILE"
hdiutil create -volname "NexusCore" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_FILE"
rm -rf "$DMG_STAGE"

log "creating .app.zip -> $ZIP_FILE"
ditto -c -k --sequesterRsrc --keepParent "$APP_BUNDLE" "$ZIP_FILE"

# ---- 8. SHA256SUMS 与 build-info.txt ----
( cd "$OUT_DIR" && shasum -a 256 ./*.dmg ./*.zip | sed 's/ \*/  /' > SHA256SUMS )
{
  echo "NexusCore macOS build info"
  echo "=========================="
  cat "$RES/build-info.json"
  if [ "$SIGN_MODE" = "ad-hoc" ]; then
    echo "signed: ad-hoc (NOT Developer ID signed, NOT notarized; macOS Gatekeeper will warn until signed with an Apple Developer ID Application certificate and notarized via notarytool + stapler)"
  else
    echo "signed: developer-id (notarization status recorded by CI step)"
  fi
  echo "arch: $MACHO_ARCH ($PLATFORM)"
  echo ""
  echo "artifacts:"
  cat "$OUT_DIR/SHA256SUMS"
} > "$OUT_DIR/build-info.txt"

log "done. artifacts in $OUT_DIR"
ls -lh "$DMG_FILE" "$ZIP_FILE"
