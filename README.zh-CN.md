# mcode-agy-bridge

[English](./README.md)

**面向 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) 的 Google Antigravity CLI（`agy acp`）原生级桥接服务 + MCP 实时工具镜像 + 官方 UI 扩展插件。**

零第三方运行时依赖（纯 Node.js ≥ 20 标准库），无需修改 `MiniMax Code.app`。

---

## 项目背景

MiniMax Code 通过无状态 OpenAI 兼容 HTTP 协议对接自定义模型，而 Google Antigravity CLI（`agy`）是有状态的本地 **Agent Client Protocol（ACP）** 代理（`agy acp`）。如果只做普通 HTTP 代理，MiniMax Code 在 `agy` 执行期间只会一直显示转圈计时，看不到文件读取、命令执行、代码 Diff 与思考进展。

`mcode-agy-bridge` 通过三层协同还原接近原生的 Agent 工作流体验：

```text
MiniMax Code Desktop
  ├─ POST /v1/chat/completions ──► mcode-agy-bridge（OpenAI SSE 中继 + 预热共享 `agy acp` 常驻进程）
  ├─ POST /mcp (tools/call)    ◄── 实时镜像 `agy` 工具调用与状态更新（绝不本地重复执行）
  └─ plugin/agy-activity-ui    ──► 渲染原生风格图标、运行中动画、+N -M Diff、错误码与中文分组摘要
```

## 核心特性

- **预热共享 ACP 守护进程（新建会话提速 ~169×）**
  - 启动时预热单个 `agy acp` 进程，按 `sessionId` 多路复用所有并发会话：新建会话从 ~1.5s 降至 **~9ms**，内存从 $N \times 300\text{MB}$ 降为 1 份；单会话取消超时仅隔离关闭该会话，不影响其他并发对话。
- **零重复执行的实时工具镜像（`/mcp`）**
  - 所有工具仍由 `agy` 在 ACP 内执行；`tool-relay.mjs` 以 `12ms / 40ms` 高速合批并行工具调用，通过 OpenAI `delta.tool_calls` 推给 MiniMax Code，并在 `/mcp` 挂起等待真实 `tool_call_update` 完成后返回结果。
  - 自动识别非零 shell `exit_code` 并标红失败、剥离 exit-0 样板头、计算编辑增删行数。
- **原生风格 MiniMax Code UI 扩展（`plugin/agy-activity-ui`）**
  - 基于 MiniMax Code 官方 `ui.render`（`tool-use` + `tool-group`）扩展机制，严格限定 `server: "agy"`，对其他模型和 MCP 服务零影响。
  - 支持分类图标、运行态 Spinner、可展开代码/Diff/步骤清单面板与中文去重分组摘要（如 `编辑 2 个文件，查看 4 个文件，执行 3 条命令`）。
- **准确的 TPS、上下文窗口占用与思考摘要**
  - 每个 SSE leg 增量上报 `completion_tokens`（TPS 实时准确），`prompt_tokens` 锚定 `usage_update.used`（真实上下文占用不虚高）。
  - 当 `agy` 在工具调用前只输出思考块而无过渡正文时，自动提取精炼引用摘要（`> …`）呈现在工具批次前。
- **`agy` CLI 全功能完整打通**
  - 完整支持 8 个基础模型 × 23 种 `model + thought_level` 组合，会话内热切模型保留上下文。
  - **Plan Mode 自动联动**：检测 MiniMax Code `ExitPlanMode` 工具，自动切换 `agy` 到 `plan` 模式，退出后自动还原。
  - **多模态与产物**：透传 `image`、`audio`、`file` 资源；`agy` 生成的图片自动保存到 `artifacts/` 并以 `file://` 链接展示。
  - **全部 123 个 `agy` 斜杠命令/技能**原生透传，并内置 0ms 本地控制指令：
    - `/agy-status`：查看当前模型、思考深度、执行模式、守护进程状态、已挂载目录与可用命令数
    - `/agy-mode <default|accept-edits|auto|plan>`：切换当前会话 `agy` 执行模式
    - `/agy-commands [关键词]`：检索全部可用 `agy` 命令与技能
    - `/agy-add-dir <目录路径>`：挂载并持久化多目录工作区（`additionalDirectories`）

## 快速安装

前置条件：Node.js ≥ 20、已安装并登录 `agy` CLI、MiniMax Code。

```bash
git clone https://github.com/PeterNiu7403/mcode-agy-bridge.git
cd mcode-agy-bridge
chmod +x scripts/install.sh scripts/uninstall.sh
./scripts/install.sh
```

安装脚本会自动完成：
1. 复制桥接服务到 `~/.local/share/mcode-agy-bridge`；
2. 安装 UI 插件到 `~/.minimax/plugins/agy-activity-ui`；
3. 备份并合并 `mcpServers.agy` 到 `~/.minimax/mcp.json`；
4. 注册并启动后台服务（macOS `LaunchAgent` / Linux `systemd --user`）。

随后将 [`templates/minimax-config.snippet.yaml`](./templates/minimax-config.snippet.yaml) 中的 `agy:` 片段添加到 `~/.minimax/config.yaml` 的 `custom_provider:` 下，重启 MiniMax Code 后验证：

```bash
curl -sS http://127.0.0.1:18765/health
```

## 常用环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AGY_BIN` | `~/.local/bin/agy` | `agy` 可执行文件路径 |
| `AGY_BRIDGE_PORT` | `18765` | 本地监听端口（仅 `127.0.0.1`） |
| `AGY_BRIDGE_API_KEY` | `agy-local-bridge` | `/v1/*` 与 `/mcp` 鉴权密钥 |
| `AGY_BRIDGE_SHARED_ACP` | `1` | 共享预热常驻 `agy acp` 进程（`0` 回退单会话独立进程） |
| `AGY_BRIDGE_TOOL_MIRROR` | `1` | 启用 `/mcp` 实时工具镜像（`0` 回退单 leg 模式） |
| `AGY_BRIDGE_AUX_FAST` | `1` | 辅助请求（如标题生成）走快速模型 `low` 思考深度 |
| `AGY_BRIDGE_AUX_MODEL` | `gemini-4-carbon` | 辅助请求使用的快速模型 |
| `AGY_BRIDGE_THINKING_SUMMARY_AS_TEXT` | `1` | 工具调用前自动展示精炼思考摘要 |
| `AGY_BRIDGE_PERMISSION_POLICY` | `allow_once` | ACP 权限自动应答策略（`allow_once` / `allow_always` / `reject_once` / `reject_always`） |

## 校验与测试

```bash
npm run check
npm test
```

## 卸载

```bash
./scripts/uninstall.sh
```

## 开源协议

[MIT License](./LICENSE) © 2026 PeterNiu7403
