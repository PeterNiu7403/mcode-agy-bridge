#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${AGY_BRIDGE_DATA_DIR:-$HOME/.local/share/mcode-agy-bridge}"
PLUGIN_DIR="$HOME/.minimax/plugins/agy-activity-ui"
MCP_JSON="$HOME/.minimax/mcp.json"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"

OS="$(uname -s)"
if [[ "$OS" == "Darwin" ]]; then
  launchctl bootout "gui/$(id -u)/com.mcode-agy-bridge" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/com.mcode-agy-bridge.plist"
elif [[ "$OS" == "Linux" ]] && command -v systemctl >/dev/null 2>&1; then
  systemctl --user disable --now mcode-agy-bridge.service 2>/dev/null || true
  rm -f "$HOME/.config/systemd/user/mcode-agy-bridge.service"
  systemctl --user daemon-reload 2>/dev/null || true
fi

rm -rf "$PLUGIN_DIR"

if [[ -f "$MCP_JSON" && -n "$NODE_BIN" ]]; then
  "$NODE_BIN" -e '
const fs = require("fs");
const file = process.argv[1];
try {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (data?.mcpServers?.agy) {
    delete data.mcpServers.agy;
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  }
} catch {}
' "$MCP_JSON"
fi

echo "Removed service, UI plugin ($PLUGIN_DIR), and mcpServers.agy entry."
echo "Note: ~/.minimax/config.yaml and $INSTALL_DIR were preserved; remove them manually if no longer needed."
