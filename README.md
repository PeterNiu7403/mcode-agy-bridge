# mcode-agy-bridge

[简体中文](./README.zh-CN.md)

**Native-grade Google Antigravity CLI (`agy acp`) bridge + MCP live tool mirror + UI extension plugin for [MiniMax Code](https://github.com/MiniMax-AI/minimax-code).**

Zero runtime dependencies (Node.js ≥ 20 stdlib only). No patching of `MiniMax Code.app`.

---

## Why This Exists

MiniMax Code Desktop drives custom providers through stateless OpenAI-compatible HTTP APIs, while Google Antigravity CLI (`agy`) runs as a stateful local **Agent Client Protocol (ACP)** agent (`agy acp`). Without a dedicated relay and UI plugin, connecting `agy` to MiniMax Code only shows a blank spinner until the final answer arrives—hiding every file read, command run, edit diff, and thinking step.

`mcode-agy-bridge` solves this cleanly with three cooperating layers:

```text
MiniMax Code Desktop
  ├─ POST /v1/chat/completions ──► mcode-agy-bridge (OpenAI SSE relay + shared warm `agy acp` daemon)
  ├─ POST /mcp (tools/call)    ◄── mirrors live `agy` tool_call / tool_call_update without double execution
  └─ plugin/agy-activity-ui    ──► renders native icons, spinners, +N -M diffs, exit codes & grouped summaries
```

## Highlights

- **Shared Warm ACP Daemon (~169× faster session open)**
  - Pre-warms a single `agy acp` process at startup and multiplexes concurrent MiniMax Code conversations by `sessionId` (`~9ms` to open a new session vs. `~1.5s` cold spawn, and 1× RAM instead of $N \times 300\text{MB}$).
- **Zero-Double-Execution Live Tool Mirror (`/mcp`)**
  - `agy` executes all tools inside ACP; `tool-relay.mjs` coalesces parallel sibling calls (`12ms / 40ms`), emits OpenAI `delta.tool_calls` for `mcp__agy__*`, and blocks `/mcp` `tools/call` until `agy`'s live `tool_call_update` settles.
  - Auto-detects non-zero shell exit codes (`exit N` error badge), strips exit-0 boilerplate, and computes `+added / -removed` diff stats.
- **Native-Style MiniMax Code UI Extension (`plugin/agy-activity-ui`)**
  - Uses MiniMax Code's official `ui.render` (`tool-use` + `tool-group`) extension hooks scoped strictly to `server: "agy"`—zero impact on other models or MCP servers.
  - Renders category icons (`terminal`, `file`, `edit`, `search`, `globe`, `link`, `user`, `code`, `error`), live spinners, structured clickable code/diff/steps detail panels, and deduplicated group summaries.
- **Accurate TPS, Context Fill & Thinking Summaries**
  - Emits per-leg incremental `completion_tokens` (accurate TPS without outlier rejection) and `prompt_tokens` anchored to `usage_update.used` (true context-window occupancy without multi-step inflation).
  - Surfaces concise blockquote thinking summaries (`> …`) before tool batches when `agy` emits thoughts without interim prose.
- **Full `agy` CLI Feature Parity**
  - All 8 base models & 23 `model + thought_level` combinations (`gemini-4-neon`, `gemini-4-carbon`, `gemini-helium`, `gemini-4-hydrogen`, `gemini-pro-orchestrator*`, `claude-opus-5-5`, `claude-sonnet-5-5`).
  - **Plan Mode Auto-Sync**: detects `ExitPlanMode` in MiniMax Code's tool list and switches `agy` to `mode: "plan"` automatically (restoring previous mode on exit).
  - **Multimodal I/O**: forwards inline `image`, `input_audio`/`audio`, and `file`/`input_file` resources; persists generated images to `artifacts/` as `file://` links.
  - **All 123 `agy` slash commands & skills** pass through directly, plus 0ms local control commands:
    - `/agy-status` — inspect model, effort, mode, shared daemon status, attached dirs & command count
    - `/agy-mode <default|accept-edits|auto|plan>` — switch `agy` execution mode for the current session
    - `/agy-commands [keyword]` — search available `agy` slash commands and skills
    - `/agy-add-dir <path>` — attach & persist `additionalDirectories` for the current session

## Prerequisites

- **Node.js** ≥ 20
- **Google Antigravity CLI (`agy`)** installed and authenticated (`agy --version`)
- **MiniMax Code** desktop or CLI

## Quick Start

```bash
git clone https://github.com/PeterNiu7403/mcode-agy-bridge.git
cd mcode-agy-bridge
chmod +x scripts/install.sh scripts/uninstall.sh
./scripts/install.sh
```

The installer:
1. Installs `bridge.mjs`, `tool-relay.mjs`, and `acp-client.mjs` into `~/.local/share/mcode-agy-bridge`.
2. Installs the UI plugin to `~/.minimax/plugins/agy-activity-ui`.
3. Safely merges `mcpServers.agy` into `~/.minimax/mcp.json` (creating a `.bak-mcode-agy` backup first).
4. Registers and starts the background service (`LaunchAgent` on macOS, `systemd --user` on Linux).

Then add the `agy:` block from [`templates/minimax-config.snippet.yaml`](./templates/minimax-config.snippet.yaml) under `custom_provider:` in `~/.minimax/config.yaml`, restart MiniMax Code, and check health:

```bash
curl -sS http://127.0.0.1:18765/health
```

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGY_BIN` | `~/.local/bin/agy` | Path to `agy` executable |
| `AGY_BRIDGE_PORT` | `18765` | Localhost HTTP port (`127.0.0.1` only) |
| `AGY_BRIDGE_API_KEY` | `agy-local-bridge` | Bearer token for `/v1/*` and `/mcp` |
| `AGY_BRIDGE_SHARED_ACP` | `1` | Share one pre-warmed `agy acp` daemon across sessions (`0` = per-session child process) |
| `AGY_BRIDGE_TOOL_MIRROR` | `1` | Mirror `agy` tool calls via `/mcp` (`0` = single-leg fallback) |
| `AGY_BRIDGE_AUX_FAST` | `1` | Route hidden auxiliary calls (e.g. title generation) to `AGY_BRIDGE_AUX_MODEL` at `low` effort |
| `AGY_BRIDGE_AUX_MODEL` | `gemini-4-carbon` | Fast model for auxiliary calls |
| `AGY_BRIDGE_THINKING_SUMMARY_AS_TEXT` | `1` | Emit concise blockquote thinking summary before tool batches |
| `AGY_BRIDGE_EMIT_REASONING` | `1` | Emit `delta.reasoning_content` chunks |
| `AGY_BRIDGE_PERMISSION_POLICY` | `allow_once` | ACP permission policy (`allow_once`, `allow_always`, `reject_once`, `reject_always`) |
| `AGY_BRIDGE_MODE` | unset | Optional default `agy` mode override (`default`, `accept-edits`, `auto`, `plan`) |
| `AGY_BRIDGE_IDLE_MS` | `1800000` | Idle session timeout (ms) |
| `AGY_BRIDGE_PROMPT_TIMEOUT_MS` | `1800000` | Per-turn timeout (ms) |
| `AGY_BRIDGE_CANCEL_GRACE_MS` | `15000` | Grace period before force-closing an unresponsive cancelled session |

## Development & Tests

```bash
npm run check
npm test
```

## Uninstall

```bash
./scripts/uninstall.sh
```

## License

[MIT](./LICENSE) © 2026 PeterNiu7403
