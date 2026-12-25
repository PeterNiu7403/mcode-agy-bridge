#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="${AGY_BRIDGE_DATA_DIR:-$HOME/.local/share/mcode-agy-bridge}"
PLUGIN_DIR="$HOME/.minimax/plugins/agy-activity-ui"
MCP_JSON="$HOME/.minimax/mcp.json"
PORT="${AGY_BRIDGE_PORT:-18765}"
API_KEY="${AGY_BRIDGE_API_KEY:-agy-local-bridge}"
AGY_BIN="${AGY_BIN:-$(command -v agy || echo "$HOME/.local/bin/agy")}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"

if [[ -z "$NODE_BIN" ]]; then
  echo "Error: node (>= 20) not found in PATH." >&2
  exit 1
fi
if [[ ! -x "$AGY_BIN" ]]; then
  echo "Warning: agy binary not found at $AGY_BIN. Install Antigravity CLI first or set AGY_BIN." >&2
fi

echo "==> Installing bridge to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR/logs" "$INSTALL_DIR/artifacts" "$INSTALL_DIR/aux-cwd"
cp "$ROOT_DIR/src/bridge.mjs" "$ROOT_DIR/src/tool-relay.mjs" "$ROOT_DIR/src/acp-client.mjs" "$INSTALL_DIR/"
cat > "$INSTALL_DIR/package.json" <<'JSON'
{
  "name": "mcode-agy-bridge",
  "version": "1.3.0",
  "private": true,
  "type": "module",
  "main": "bridge.mjs"
}
JSON

echo "==> Installing MiniMax Code UI extension plugin to $PLUGIN_DIR"
mkdir -p "$HOME/.minimax/plugins"
rm -rf "$PLUGIN_DIR"
cp -R "$ROOT_DIR/plugin/agy-activity-ui" "$PLUGIN_DIR"

echo "==> Registering mcpServers.agy in $MCP_JSON"
mkdir -p "$(dirname "$MCP_JSON")"
if [[ -f "$MCP_JSON" && ! -f "${MCP_JSON}.bak-mcode-agy" ]]; then
  cp "$MCP_JSON" "${MCP_JSON}.bak-mcode-agy"
fi
"$NODE_BIN" -e '
const fs = require("fs");
const file = process.argv[1];
const port = process.argv[2];
const apiKey = process.argv[3];
let data = {};
if (fs.existsSync(file)) {
  try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch { data = {}; }
}
if (!data || typeof data !== "object") data = {};
if (!data.mcpServers || typeof data.mcpServers !== "object") data.mcpServers = {};
data.mcpServers.agy = {
  type: "http",
  url: `http://127.0.0.1:${port}/mcp`,
  headers: { Authorization: `Bearer ${apiKey}` },
  timeout: 1800000
};
fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
' "$MCP_JSON" "$PORT" "$API_KEY"

render_template() {
  local tpl="$1"
  local out="$2"
  "$NODE_BIN" -e '
const fs = require("fs");
const [tpl, out, agyBin, port, apiKey, home, nodeBin, installDir] = process.argv.slice(1);
let s = fs.readFileSync(tpl, "utf8");
s = s.replaceAll("__AGY_BIN__", agyBin)
     .replaceAll("__PORT__", port)
     .replaceAll("__API_KEY__", apiKey)
     .replaceAll("__HOME__", home)
     .replaceAll("__NODE_BIN__", nodeBin)
     .replaceAll("__INSTALL_DIR__", installDir);
fs.writeFileSync(out, s);
' "$tpl" "$out" "$AGY_BIN" "$PORT" "$API_KEY" "$HOME" "$NODE_BIN" "$INSTALL_DIR"
}

OS="$(uname -s)"
if [[ "$OS" == "Darwin" ]]; then
  PLIST="$HOME/Library/LaunchAgents/com.mcode-agy-bridge.plist"
  mkdir -p "$(dirname "$PLIST")"
  render_template "$ROOT_DIR/templates/launchd.plist.template" "$PLIST"
  launchctl bootout "gui/$(id -u)/com.mcode-agy-bridge" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  launchctl kickstart -k "gui/$(id -u)/com.mcode-agy-bridge"
  echo "==> Started macOS LaunchAgent: com.mcode-agy-bridge"
elif [[ "$OS" == "Linux" ]] && command -v systemctl >/dev/null 2>&1; then
  UNIT="$HOME/.config/systemd/user/mcode-agy-bridge.service"
  mkdir -p "$(dirname "$UNIT")"
  render_template "$ROOT_DIR/templates/systemd.service.template" "$UNIT"
  systemctl --user daemon-reload
  systemctl --user enable --now mcode-agy-bridge.service
  echo "==> Started systemd user service: mcode-agy-bridge.service"
else
  echo "==> Start manually with: $NODE_BIN $INSTALL_DIR/bridge.mjs"
fi

echo ""
echo "Installation complete!"
echo "Next step: add the custom_provider.agy block from:"
echo "  $ROOT_DIR/templates/minimax-config.snippet.yaml"
echo "into ~/.minimax/config.yaml, then restart MiniMax Code and verify:"
echo "  curl -sS http://127.0.0.1:${PORT}/health"
