#!/bin/sh
# Put the NexusCore CLI on your PATH without root.
#
#   sh install-cli.sh [APP_DIR]
#
# APP_DIR defaults to /opt/nexuscore; point it at an unpacked build
# (the directory holding resources/) for a user-level install. The shim
# goes to ~/.local/bin/nexuscore. If that directory is not on your PATH
# yet, this script says so instead of editing your shell profile behind
# your back.
set -eu
APP_DIR="${1:-${NEXUSCORE_APP_DIR:-/opt/nexuscore}}"
case "$APP_DIR" in /*) ;; *) APP_DIR="$(cd "$APP_DIR" && pwd)" ;; esac
if [ ! -f "$APP_DIR/resources/app/runtime/dist/cli/main.js" ]; then
  echo "install-cli: $APP_DIR does not look like a NexusCore install (no resources/app/runtime/dist/cli/main.js)" >&2
  exit 1
fi
if [ ! -x "$APP_DIR/resources/node/node" ]; then
  echo "install-cli: $APP_DIR/resources/node/node is missing or not executable" >&2
  exit 1
fi
BIN_DIR="${XDG_BIN_HOME:-$HOME/.local/bin}"
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/nexuscore" <<SHIM
#!/bin/sh
# NexusCore CLI shim written by install-cli.sh. Re-run that script to move it.
set -eu
export NEXUSCORE_APP_DIR="\${NEXUSCORE_APP_DIR:-$APP_DIR}"
export NEXUSCORE_DATA_DIR="\${NEXUSCORE_DATA_DIR:-\$HOME/.nexuscore}"
exec "\$NEXUSCORE_APP_DIR/resources/node/node" "\$NEXUSCORE_APP_DIR/resources/app/runtime/dist/cli/main.js" "\$@"
SHIM
chmod 0755 "$BIN_DIR/nexuscore"
echo "installed $BIN_DIR/nexuscore -> $APP_DIR"
case ":$PATH:" in
  *":$BIN_DIR:"*) echo "run: nexuscore --help" ;;
  *)
    echo "note: $BIN_DIR is not on your PATH yet. Add this to your shell profile, then open a new terminal:"
    echo "  export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac
