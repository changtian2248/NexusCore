#!/bin/sh
# Install the `nexuscore` CLI symlink from a macOS NexusCore.app bundle.
# Uses /usr/local/bin when writable, otherwise ~/.local/bin.
set -eu
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CLI_BIN="$SCRIPT_DIR/bin/nexuscore"
[ -x "$CLI_BIN" ] || { echo "nexuscore shim not found at $CLI_BIN" >&2; exit 1; }

if [ -n "${NEXUSCORE_CLI_INSTALL_DIR:-}" ]; then
  TARGET_DIR="$NEXUSCORE_CLI_INSTALL_DIR"
elif [ -w /usr/local/bin ]; then
  TARGET_DIR="/usr/local/bin"
else
  TARGET_DIR="$HOME/.local/bin"
fi

mkdir -p "$TARGET_DIR"
ln -sf "$CLI_BIN" "$TARGET_DIR/nexuscore"
echo "Installed nexuscore -> $TARGET_DIR/nexuscore"
case ":$PATH:" in
  *":$TARGET_DIR:"*) ;;
  *) echo "Note: add $TARGET_DIR to your PATH (e.g. export PATH=\"$TARGET_DIR:\$PATH\")" ;;
esac
