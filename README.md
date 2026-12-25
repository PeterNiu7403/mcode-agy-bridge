<div align="center">

<img src="./assets/hero-banner.png" alt="mcode-agy-bridge — Native-Grade Antigravity (agy) for MiniMax Code" width="100%" />

<h1>mcode-agy-bridge</h1>

<p>
  <strong>Turn Google Antigravity CLI (<code>agy acp</code>) into a native-grade coding agent inside MiniMax Code.</strong><br/>
  Live tool-call activity feed · Shared warm ACP daemon (9ms session open) · Official UI extension plugin · Zero npm dependencies.
</p>

<p>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A520-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/Dependencies-0-06B6D4?style=flat-square" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/Session%20Open-9ms%20(169%C3%97)-8B5CF6?style=flat-square" alt="9ms Warm Session" />
  <img src="https://img.shields.io/badge/MiniMax%20Code-Plugin%20%2B%20MCP-10B981?style=flat-square" alt="MiniMax Code Plugin" />
</p>

<p>
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

</div>

---

## The Problem → The Upgrade

MiniMax Code Desktop drives custom providers through stateless OpenAI-compatible HTTP endpoints, while Google Antigravity CLI (`agy`) runs as a stateful local **Agent Client Protocol (ACP)** agent. With a plain HTTP wrapper, MiniMax Code only shows an endless blank spinner until the entire turn finishes—hiding every command, file read, diff, and thought.

**`mcode-agy-bridge` gives `agy` first-class native UX inside MiniMax Code—without patching `MiniMax Code.app`.**

| Experience | Plain OpenAI Proxy | `mcode-agy-bridge` (`v1.3.0`) |
| --- | --- | --- |
| **Live Agent Workflow** | Blank spinner until final answer (`2m 04s…`) | Real-time tool rows, spinners, clickable code/diff panels & grouped summaries |
| **New Session Cold Start** | ~1,523ms + ~300MB RAM per session | **~9ms** via shared warm `agy acp` daemon (**169× faster**, 1× RAM) |
| **Parallel Tool Batching** | Sequential / hidden | **12ms** sibling batch coalescing with zero double-execution |
| **TPS & Context Window** | Missing / filtered / inflated across steps | Per-leg incremental TPS + true `usage_update.used` context occupancy |
| **Thinking Summaries** | Hidden or blank between tool steps | Auto-extracted concise blockquote summaries (`> …`) before tool batches |
| **Full `agy` CLI Parity** | Chat text only | All 8 models / 23 effort combos, **Plan Mode auto-sync**, multimodal I/O, `additionalDirectories` & **123 `agy` commands** |

---

## Architecture

```mermaid
flowchart LR
    MC["MiniMax Code Desktop"]
    BR["mcode-agy-bridge<br/>(127.0.0.1:18765)<br/>OpenAI SSE + /mcp Mirror"]
    DAEMON["Shared Warm `agy acp` Daemon<br/>(Multiplexed by sessionId)"]
    UI["agy-activity-ui Plugin<br/>(tool-use & tool-group hooks)"]

    MC -- "POST /v1/chat/completions (SSE)" --> BR
    BR -- "JSON-RPC stdio (ACP)" --> DAEMON
    DAEMON -- "tool_call / update / plan / usage" --> BR
    BR -- "delta.tool_calls (mcp__agy__*)" --> MC
    MC -- "POST /mcp tools/call (awaits real update)" --> BR
    MC -. "ui.render (server: agy)" .-> UI
```

1. **Zero Double-Execution**: `agy` owns and executes every tool inside ACP. MiniMax Code mirrors live tool progress through the stateless Streamable HTTP `/mcp` endpoint—never re-running shell commands or file edits locally.
2. **Scoped Official UI Extension (`plugin/agy-activity-ui`)**: Hooks `ui.render` (`tool-use` and `tool-group`) strictly for `server: "agy"`. Renders native category icons (`terminal`, `file`, `edit`, `search`, `globe`, `link`, `user`, `code`, `error`), `+added` / `-removed` diff tags, `exit N` failure badges, and deduplicated summaries without touching other providers or MCP servers.
3. **Fault-Isolated Shared Daemon**: One pre-warmed `agy acp` process serves all concurrent conversations; cancelling or timing out one session cleanly closes only that ACP session (`session/close`).

---

## Quick Start (60 Seconds)

**Prerequisites:** Node.js ≥ 20, authenticated [Antigravity CLI (`agy`)](https://antigravity.google/cli), and [MiniMax Code](https://github.com/MiniMax-AI/minimax-code).

```bash
git clone https://github.com/PeterNiu7403/mcode-agy-bridge.git
cd mcode-agy-bridge
./scripts/install.sh
```

The installer automatically:
1. Copies the zero-dependency bridge (`src/*.mjs`) to `~/.local/share/mcode-agy-bridge`.
2. Installs the official UI plugin to `~/.minimax/plugins/agy-activity-ui`.
3. Backs up `~/.minimax/mcp.json` and merges `mcpServers.agy` safely.
4. Registers and starts the background service (macOS `LaunchAgent` or Linux `systemd --user`).

Next, paste the `agy:` block from [`templates/minimax-config.snippet.yaml`](./templates/minimax-config.snippet.yaml) under `custom_provider:` in `~/.minimax/config.yaml`, restart MiniMax Code, and verify:

```bash
curl -sS http://127.0.0.1:18765/health
```

```json
{
  "ok": true,
  "service": "mcode-agy-bridge",
  "version": "1.3.0",
  "sharedDaemon": true,
  "sharedDaemonWarm": true,
  "availableCommands": 123,
  "mcpTools": 7
}
```

---

## Full `agy` CLI Feature Parity

### Supported Models & Thinking Effort
All 8 base models (23 `model + thought_level` presets) with live hot-switching inside the same conversation:
- `gemini-4-neon` · `gemini-4-carbon` · `gemini-helium` · `gemini-4-hydrogen`
- `gemini-pro-orchestrator-neon` · `gemini-pro-orchestrator`
- `claude-opus-5-5` · `claude-sonnet-5-5`

### Plan Mode Auto-Sync
When you toggle **Plan Mode** inside MiniMax Code (`ExitPlanMode` appears in `body.tools`), the bridge automatically switches the active `agy` session to `mode: "plan"`—and restores your previous mode as soon as you exit Plan Mode.

### Built-in Local Control Commands (0ms)
Run directly inside any MiniMax Code conversation using an `agy` model:

| Command | Action |
| --- | --- |
| `/agy-status` | Inspect active model, effort, mode, shared daemon status, attached directories & command count |
| `/agy-mode <default\|accept-edits\|auto\|plan>` | Switch `agy` execution mode for the current session |
| `/agy-commands [keyword]` | Search all 123 `agy` slash commands and skills (any native `/command` passes straight through to `agy`) |
| `/agy-add-dir <path>` | Attach & persist `additionalDirectories` to the current ACP session |

### Multimodal Input & Artifact Output
- **Inputs**: Text, inline base64 `image`, `input_audio`/`audio`, and `file`/`input_file` resources (plus workspace files read directly by `agy`).
- **Outputs**: Generated images from `agy` are saved automatically to `artifacts/` and rendered inline as `![Antigravity Image](file://…)`; `resource` and `resource_link` chunks are preserved.

---

## Configuration (Environment Variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGY_BIN` | `~/.local/bin/agy` | Path to `agy` executable |
| `AGY_BRIDGE_PORT` | `18765` | Localhost HTTP port (`127.0.0.1` only) |
| `AGY_BRIDGE_API_KEY` | `agy-local-bridge` | Bearer token for `/v1/*` and `/mcp` |
| `AGY_BRIDGE_SHARED_ACP` | `1` | Shared pre-warmed `agy acp` daemon (`0` = per-session process) |
| `AGY_BRIDGE_TOOL_MIRROR` | `1` | Live `/mcp` tool mirroring (`0` = single-leg fallback) |
| `AGY_BRIDGE_AUX_FAST` | `1` | Route hidden helper calls (e.g. title gen) to `AGY_BRIDGE_AUX_MODEL` at `low` effort |
| `AGY_BRIDGE_AUX_MODEL` | `gemini-4-carbon` | Fast model for auxiliary calls |
| `AGY_BRIDGE_THINKING_SUMMARY_AS_TEXT` | `1` | Surface concise blockquote thinking summary (`> …`) before tool batches |
| `AGY_BRIDGE_EMIT_REASONING` | `1` | Stream `delta.reasoning_content` chunks |
| `AGY_BRIDGE_PERMISSION_POLICY` | `allow_once` | ACP permission policy (`allow_once`, `allow_always`, `reject_once`, `reject_always`) |
| `AGY_BRIDGE_MODE` | unset | Optional default `agy` mode override (`default`, `accept-edits`, `auto`, `plan`) |

---

## Development & Uninstall

```bash
npm run check      # syntax check all bridge modules
npm test           # zero-dependency Node native unit tests
./scripts/uninstall.sh
```

---

## License

[MIT](./LICENSE) © 2026 [PeterNiu7403](https://github.com/PeterNiu7403) — Star the repo if it upgrades your MiniMax Code + Antigravity workflow!
