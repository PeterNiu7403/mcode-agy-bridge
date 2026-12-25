<div align="center">

<img src="./assets/hero-banner.png" alt="mcode-agy-bridge — MiniMax Code 原生级 Antigravity (agy) 桥接与 UI 插件" width="100%" />

<h1>mcode-agy-bridge</h1>

<p>
  <strong>让 Google Antigravity CLI（<code>agy acp</code>）在 MiniMax Code 中拥有媲美原生模型的实时 Agent 体验。</strong><br/>
  实时工具调用信息流 · 9ms 预热共享守护进程 · 官方 UI 扩展插件 · 零第三方依赖。
</p>

<p>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A520-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/%E7%AC%AC%E4%B8%89%E6%96%B9%E4%BE%9D%E8%B5%96-0-06B6D4?style=flat-square" alt="零依赖" />
  <img src="https://img.shields.io/badge/%E6%96%B0%E5%BB%BA%E4%BC%9A%E8%AF%9D-9ms%20(169%C3%97)-8B5CF6?style=flat-square" alt="9ms 热启会话" />
  <img src="https://img.shields.io/badge/MiniMax%20Code-%E6%8F%92%E4%BB%B6%20%2B%20MCP-10B981?style=flat-square" alt="MiniMax Code 插件" />
</p>

<p>
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

</div>

---

## 为什么做这个项目？

MiniMax Code 通过无状态 OpenAI HTTP 协议对接自定义模型，而 Google Antigravity CLI（`agy`）是有状态的本地 **Agent Client Protocol（ACP）** 代理。用普通代理接入后，MiniMax Code 在漫长的 Agent 执行过程中只会干等转圈计时，完全看不到读文件、跑命令、改代码 Diff 与思考节奏。

**`mcode-agy-bridge` 无需修改 `MiniMax Code.app`，通过三层协同还原原生级 Agent 工作流体验：**

| 体验维度 | 普通 OpenAI 代理 | `mcode-agy-bridge` (`v1.3.0`) |
| --- | --- | --- |
| **Agent 进行时展示** | 一直转圈计时，直到最后才出答案 | 实时展示文件读取、命令执行、编辑 Diff、网页搜索、状态动画与中文分组摘要 |
| **新建会话启动速度** | 每次冷启进程 ~1,523ms，单会话 ~300MB 内存 | **~9ms**（预热共享 `agy acp` 守护进程，**提速 169×**，多会话共享 1 份内存） |
| **并行工具合批与执行** | 隐藏或串行 | **12ms** 并行合批镜像，绝不在本地重复执行命令或文件写入 |
| **TPS 与上下文进度条** | 不显示 / 异常过滤 / 多步叠加虚高 | 分步增量上报精确 TPS + 锚定 `usage_update.used` 真实上下文占用 |
| **步骤间思考摘要** | 过程断层，无阶段说明 | 工具批次前自动提取精炼引用摘要（`> …`） |
| **`agy` CLI 全功能打通** | 仅纯文本对话 | 8 基础模型 / 23 思考深度、**Plan Mode 自动联动**、多模态输入输出、多目录挂载与 **123 个 `agy` 命令** |

---

## 架构一览

```mermaid
flowchart LR
    MC["MiniMax Code 客户端"]
    BR["mcode-agy-bridge<br/>(127.0.0.1:18765)<br/>OpenAI SSE + /mcp 镜像"]
    DAEMON["预热共享 `agy acp` 守护进程<br/>(按 sessionId 多路复用)"]
    UI["agy-activity-ui 官方 UI 插件<br/>(tool-use & tool-group 扩展)"]

    MC -- "POST /v1/chat/completions (SSE)" --> BR
    BR -- "JSON-RPC stdio (ACP)" --> DAEMON
    DAEMON -- "tool_call / update / plan / usage" --> BR
    BR -- "delta.tool_calls (mcp__agy__*)" --> MC
    MC -- "POST /mcp tools/call (等待真实完成)" --> BR
    MC -. "ui.render (限定 server: agy)" .-> UI
```

- **零重复执行**：全部工具由 `agy` 在 ACP 内实际执行，`/mcp` 仅做实时状态镜像与结果透传。
- **原生级 UI 扩展（`plugin/agy-activity-ui`）**：基于 MiniMax Code 官方扩展点，严格限定 `server: "agy"`，对 MiniMax M4、DeepSeek、Codex 等其他模型与已有 MCP 服务零影响。
- **并发故障隔离**：共享守护进程中若单会话取消超时，仅关闭该会话（`session/close`），不中断其他并发对话。

---

## 60 秒快速安装

**前置条件**：Node.js ≥ 20、已安装并登录 `agy` CLI、MiniMax Code。

```bash
git clone https://github.com/PeterNiu7403/mcode-agy-bridge.git
cd mcode-agy-bridge
./scripts/install.sh
```

安装脚本会自动完成：
1. 复制零依赖桥接服务（`src/*.mjs`）到 `~/.local/share/mcode-agy-bridge`；
2. 安装官方 UI 插件到 `~/.minimax/plugins/agy-activity-ui`；
3. 自动备份并无损合并 `mcpServers.agy` 到 `~/.minimax/mcp.json`；
4. 注册并启动后台常驻服务（macOS `LaunchAgent` / Linux `systemd --user`）。

随后将 [`templates/minimax-config.snippet.yaml`](./templates/minimax-config.snippet.yaml) 中的 `agy:` 配置块添加到 `~/.minimax/config.yaml` 的 `custom_provider:` 下，重启 MiniMax Code 并验证：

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

## `agy` CLI 全功能支持

- **全量模型与思考深度**：支持 `gemini-4-neon`、`gemini-4-carbon`、`gemini-helium`、`gemini-4-hydrogen`、`gemini-pro-orchestrator*`、`claude-opus-5-5`、`claude-sonnet-5-5`（共 8 个基础模型 × 23 种组合），会话内热切模型保留历史上下文。
- **Plan Mode 自动联动**：在 MiniMax Code 中开启 Plan Mode 时自动检测 `ExitPlanMode` 工具，同步将 `agy` 切入 `plan` 模式，退出后自动还原。
- **多模态与非文本产物**：支持透传 `image`、`audio`、`file` 资源；`agy` 生成的图片自动保存至 `artifacts/` 并以 `![Antigravity Image](file://…)` 渲染。
- **全部 123 个 `agy` 斜杠命令/技能**原生透传，并内置 0ms 本地控制指令：

| 对话指令 | 功能 |
| --- | --- |
| `/agy-status` | 查看当前模型、思考深度、执行模式、守护进程状态、已挂载目录与可用命令数 |
| `/agy-mode <default\|accept-edits\|auto\|plan>` | 切换当前会话的 `agy` 执行模式 |
| `/agy-commands [关键词]` | 检索全部 123 个可用 `agy` 命令与技能 |
| `/agy-add-dir <目录路径>` | 为当前会话挂载并持久化额外工作目录（`additionalDirectories`） |

---

## 常用环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AGY_BIN` | `~/.local/bin/agy` | `agy` 可执行文件路径 |
| `AGY_BRIDGE_PORT` | `18765` | 本地监听端口（仅 `127.0.0.1`） |
| `AGY_BRIDGE_API_KEY` | `agy-local-bridge` | `/v1/*` 与 `/mcp` 鉴权密钥 |
| `AGY_BRIDGE_SHARED_ACP` | `1` | 共享预热常驻 `agy acp` 进程（`0` 回退单会话独立进程） |
| `AGY_BRIDGE_TOOL_MIRROR` | `1` | 启用 `/mcp` 实时工具镜像（`0` 回退单 leg 模式） |
| `AGY_BRIDGE_AUX_FAST` | `1` | 标题生成等辅助调用路由至快速模型 `low` 深度 |
| `AGY_BRIDGE_AUX_MODEL` | `gemini-4-carbon` | 辅助调用使用的快速模型 |
| `AGY_BRIDGE_THINKING_SUMMARY_AS_TEXT` | `1` | 工具调用前自动展示精炼引用思考摘要（`> …`） |
| `AGY_BRIDGE_PERMISSION_POLICY` | `allow_once` | ACP 权限自动应答策略（`allow_once` / `allow_always` / `reject_once` / `reject_always`） |

---

## 校验与卸载

```bash
npm run check
npm test
./scripts/uninstall.sh
```

---

## 开源协议

[MIT License](./LICENSE) © 2026 [PeterNiu7403](https://github.com/PeterNiu7403) — 如果它帮你把 MiniMax Code + Antigravity 的体验拉满，欢迎点个 ⭐ Star！
