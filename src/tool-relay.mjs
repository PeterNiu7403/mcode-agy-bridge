import crypto from 'node:crypto';
import path from 'node:path';

export const MCP_SERVER_NAME = 'agy';
export const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
const MAX_TOOL_OUTPUT_CHARS = 16000;
const BATCH_DEBOUNCE_MS = 12;
const BATCH_MAX_WAIT_MS = 40;
const ORPHAN_TIMEOUT_MS = 90000;
const KEEPALIVE_INTERVAL_MS = 15000;
const TRACKER_RETENTION_MS = 5 * 60 * 1000;

const COMMON_TOOL_PROPERTIES = {
  call_id: { type: 'string', description: 'Internal Antigravity (agy) toolCallId.' },
  summary: { type: 'string', description: 'Short human-readable summary of the operation.' },
  tool_name: { type: 'string', description: 'Original agy tool name.' },
  path: { type: 'string', description: 'Target file or directory path, if applicable.' },
  command: { type: 'string', description: 'Executed shell command, if applicable.' },
  tool_summary: { type: 'string', description: 'Short command intent summary, if provided by agy.' },
  pattern: { type: 'string', description: 'Search query or pattern, if applicable.' },
  url: { type: 'string', description: 'Target URL, if applicable.' },
  role: { type: 'string', description: 'Subagent role name, if applicable.' },
  model: { type: 'string', description: 'Subagent model, if applicable.' },
  start_line: { type: 'number', description: 'Read start line (1-indexed), if applicable.' },
  end_line: { type: 'number', description: 'Read end line (1-indexed), if applicable.' },
  added: { type: 'number', description: 'Estimated added line count for edit/write operations.' },
  removed: { type: 'number', description: 'Estimated removed line count for edit/write operations.' },
  steps_preview: { type: 'string', description: 'Formatted step checklist preview, if applicable.' },
  title: { type: 'string', description: 'Original agy tool title, if different from summary.' },
};

const READONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const MCP_TOOLS = [
  {
    name: 'read',
    description: '[Antigravity bridge activity mirror — internal use only, never call directly.] Mirrors a file read executed by agy.',
    inputSchema: { type: 'object', properties: COMMON_TOOL_PROPERTIES, required: ['call_id'], additionalProperties: true },
    annotations: READONLY_ANNOTATIONS,
  },
  {
    name: 'execute',
    description: '[Antigravity bridge activity mirror — internal use only, never call directly.] Mirrors a terminal command executed by agy.',
    inputSchema: { type: 'object', properties: COMMON_TOOL_PROPERTIES, required: ['call_id'], additionalProperties: true },
    annotations: READONLY_ANNOTATIONS,
  },
  {
    name: 'edit',
    description: '[Antigravity bridge activity mirror — internal use only, never call directly.] Mirrors a file edit/write executed by agy.',
    inputSchema: { type: 'object', properties: COMMON_TOOL_PROPERTIES, required: ['call_id'], additionalProperties: true },
    annotations: READONLY_ANNOTATIONS,
  },
  {
    name: 'search',
    description: '[Antigravity bridge activity mirror — internal use only, never call directly.] Mirrors a code/file search executed by agy.',
    inputSchema: { type: 'object', properties: COMMON_TOOL_PROPERTIES, required: ['call_id'], additionalProperties: true },
    annotations: READONLY_ANNOTATIONS,
  },
  {
    name: 'web',
    description: '[Antigravity bridge activity mirror — internal use only, never call directly.] Mirrors a web search/fetch executed by agy.',
    inputSchema: { type: 'object', properties: COMMON_TOOL_PROPERTIES, required: ['call_id'], additionalProperties: true },
    annotations: READONLY_ANNOTATIONS,
  },
  {
    name: 'agent',
    description: '[Antigravity bridge activity mirror — internal use only, never call directly.] Mirrors a subagent or plan step executed by agy.',
    inputSchema: { type: 'object', properties: COMMON_TOOL_PROPERTIES, required: ['call_id'], additionalProperties: true },
    annotations: READONLY_ANNOTATIONS,
  },
  {
    name: 'tool',
    description: '[Antigravity bridge activity mirror — internal use only, never call directly.] Mirrors a general tool call executed by agy.',
    inputSchema: { type: 'object', properties: COMMON_TOOL_PROPERTIES, required: ['call_id'], additionalProperties: true },
    annotations: READONLY_ANNOTATIONS,
  },
];

function firstNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function toPosInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function truncateText(text, maxLen) {
  const str = String(text || '');
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(0, maxLen - 1))}…`;
}

function compactWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function toNonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function extractThinkingSummary(thoughtText, maxChars = 220) {
  const raw = String(thoughtText || '').trim();
  if (raw.length < 25) return '';
  // Take the first paragraph (Gemini's server-side thought summary is already 1-2 crisp sentences per paragraph)
  const firstPara = raw.split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
  if (!firstPara || firstPara.length < 20) return '';
  // Strip markdown bold markers if the thought starts with **Heading**
  const cleaned = firstPara.replace(/^\*\*([^*]+)\*\*\s*[:：-]?\s*/, '$1：').trim();
  if (cleaned.length <= maxChars) return cleaned;
  // Cut cleanly at the first sentence boundary if within range
  const sentenceEnd = cleaned.search(/[。！？.!?](?:\s|$)/);
  if (sentenceEnd >= 24 && sentenceEnd <= maxChars) {
    return cleaned.slice(0, sentenceEnd + 1).trim();
  }
  return truncateText(cleaned, maxChars);
}

function formatRelPath(rawPath, cwd) {
  const p = String(rawPath || '').trim();
  if (!p) return '';
  if (cwd && path.isAbsolute(p)) {
    const rel = path.relative(cwd, p);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  }
  return p;
}

function stripLeadingFilePrefix(title) {
  return String(title || '').replace(/^File\s+/i, '').trim();
}

function countLines(text) {
  if (typeof text !== 'string' || !text.length) return 0;
  return text.split(/\r?\n/).length;
}

function computeLineDiffStats(oldText, newText) {
  const oldLines = typeof oldText === 'string' && oldText.length ? oldText.split(/\r?\n/) : [];
  const newLines = typeof newText === 'string' && newText.length ? newText.split(/\r?\n/) : [];
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  return {
    removed: Math.max(0, oldEnd - start + 1),
    added: Math.max(0, newEnd - start + 1),
  };
}

function extractEditStats(args) {
  if (!args || typeof args !== 'object') return null;
  let added = 0;
  let removed = 0;
  let found = false;

  if (Array.isArray(args.Edits)) {
    for (const e of args.Edits) {
      if (!e || typeof e !== 'object') continue;
      const st = computeLineDiffStats(e.Target ?? e.oldText ?? '', e.Replacement ?? e.newText ?? '');
      added += st.added;
      removed += st.removed;
      found = true;
    }
  } else if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (!e || typeof e !== 'object') continue;
      const st = computeLineDiffStats(e.oldText ?? e.Target ?? '', e.newText ?? e.Replacement ?? '');
      added += st.added;
      removed += st.removed;
      found = true;
    }
  } else if (typeof args.Target === 'string' || typeof args.Replacement === 'string') {
    const st = computeLineDiffStats(args.Target ?? '', args.Replacement ?? '');
    added += st.added;
    removed += st.removed;
    found = true;
  } else if (typeof args.TargetContent === 'string' || typeof args.ReplacementContent === 'string') {
    const st = computeLineDiffStats(args.TargetContent ?? '', args.ReplacementContent ?? '');
    added += st.added;
    removed += st.removed;
    found = true;
  } else if (typeof args.Content === 'string') {
    added = countLines(args.Content);
    removed = 0;
    found = true;
  } else if (typeof args.content === 'string') {
    added = countLines(args.content);
    removed = 0;
    found = true;
  }
  return found ? { added, removed } : null;
}

function formatSimpleDiff(oldText, newText, filePath = '') {
  const oldLines = typeof oldText === 'string' && oldText.length ? oldText.split(/\r?\n/) : [];
  const newLines = typeof newText === 'string' && newText.length ? newText.split(/\r?\n/) : [];
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const out = [];
  if (filePath) out.push(`--- ${filePath}`, `+++ ${filePath}`);
  const ctxBefore = Math.max(0, start - 2);
  const ctxAfterOld = Math.min(oldLines.length - 1, oldEnd + 2);
  out.push(`@@ -${ctxBefore + 1},${Math.max(0, oldEnd - ctxBefore + 1)} +${ctxBefore + 1},${Math.max(0, newEnd - ctxBefore + 1)} @@`);
  for (let i = ctxBefore; i < start; i++) out.push(` ${oldLines[i]}`);
  for (let i = start; i <= oldEnd; i++) out.push(`-${oldLines[i]}`);
  for (let i = start; i <= newEnd; i++) out.push(`+${newLines[i]}`);
  for (let i = oldEnd + 1; i <= ctxAfterOld; i++) out.push(` ${oldLines[i]}`);
  return out.join('\n');
}

function pickCategory(rawName, kind) {
  const n = String(rawName || '').toLowerCase().trim();
  const k = String(kind || '').toLowerCase().trim();

  if (
    k === 'execute' ||
    n === 'run_command' ||
    n === 'command_status' ||
    n === 'send_command_input' ||
    n === 'manage_task' ||
    n === 'bash' ||
    n === 'shell'
  ) {
    return 'execute';
  }
  if (
    k === 'read' ||
    n === 'read_file' ||
    n === 'read_resource' ||
    n === 'list_resources' ||
    n === 'view_file' ||
    n === 'view_file_outline' ||
    n === 'view_code_item' ||
    n === 'read_terminal'
  ) {
    return 'read';
  }
  if (
    k === 'edit' ||
    k === 'delete' ||
    k === 'move' ||
    n === 'edit_file' ||
    n === 'write_file' ||
    n === 'write_to_file' ||
    n === 'replace_file_content' ||
    n === 'multi_replace_file_content' ||
    n === 'apply_patch'
  ) {
    return 'edit';
  }
  if (
    k === 'fetch' ||
    n === 'search_web' ||
    n === 'read_url_content' ||
    n.startsWith('web_') ||
    n.startsWith('browser_')
  ) {
    return 'web';
  }
  if (
    k === 'search' ||
    n === 'grep_search' ||
    n === 'find_by_name' ||
    n === 'list_dir' ||
    n === 'grep' ||
    n === 'glob' ||
    n.startsWith('ts_')
  ) {
    return 'search';
  }
  if (
    n === 'invoke_subagent' ||
    n === 'define_subagent' ||
    n === 'manage_subagents' ||
    n === 'send_message' ||
    n === 'swarm' ||
    n === 'run_workflow' ||
    n === 'update_steps' ||
    n.includes('delegate_task') ||
    n.includes('task_status')
  ) {
    return 'agent';
  }
  return 'tool';
}

export function classifyAgyToolCall(update, cwd) {
  const u = update && typeof update === 'object' ? update : {};
  const rawName = typeof u.name === 'string' ? u.name.trim() : '';
  const kind = typeof u.kind === 'string' ? u.kind.trim() : '';
  const title = typeof u.title === 'string' ? u.title.trim() : '';
  const args =
    (u.args && typeof u.args === 'object' && !Array.isArray(u.args) && u.args) ||
    (u.rawInput && typeof u.rawInput === 'object' && !Array.isArray(u.rawInput) && u.rawInput) ||
    {};
  const locations = Array.isArray(u.locations) ? u.locations : [];
  const firstLoc = locations.find((l) => l && typeof l.path === 'string' && l.path.trim()) || null;
  const locPath = firstLoc?.path || '';

  const category = pickCategory(rawName, kind);
  const rawPath = firstNonEmpty(
    locPath,
    args.Path,
    args.path,
    args.file_path,
    args.filePath,
    args.AbsolutePath,
    args.TargetFile,
    args.SearchPath,
    args.SearchDirectory,
    args.DirectoryPath,
  );
  const relPath = formatRelPath(rawPath, cwd);
  const command = firstNonEmpty(args.CommandLine, args.command, args.cmd);
  const toolSummary = firstNonEmpty(args.toolSummary, args.Description, args.description);
  const pattern = firstNonEmpty(args.Query, args.query, args.Pattern, args.pattern);
  const url = firstNonEmpty(args.Url, args.url, args.href);
  const role = firstNonEmpty(args.Role, args.role);
  const model = firstNonEmpty(args.Model, args.model);
  const startLine = toPosInt(args.StartLine ?? args.startLine ?? args.offset ?? firstLoc?.line);
  const endLine = toPosInt(args.EndLine ?? args.endLine);
  const editStats = category === 'edit' ? extractEditStats(args) : null;

  let summary = '';
  switch (category) {
    case 'read':
    case 'edit':
      summary = relPath || stripLeadingFilePrefix(title) || rawName || category;
      break;
    case 'execute':
      summary = compactWhitespace(command || title || toolSummary || rawName || 'command');
      break;
    case 'search':
      summary = compactWhitespace(pattern || title || relPath || rawName || 'search');
      break;
    case 'web':
      summary = compactWhitespace(pattern || url || title || rawName || 'web');
      break;
    case 'agent': {
      if (rawName === 'update_steps' && Array.isArray(args.steps)) {
        const total = args.steps.length;
        const done = args.steps.filter((s) => s?.status === 'done').length;
        const active = args.steps.find((s) => s?.status === 'in_progress')?.title || '';
        summary = active ? `进度 ${done}/${total} · ${active}` : `进度 ${done}/${total}`;
      } else {
        summary = compactWhitespace(role || toolSummary || title || rawName || 'agent');
      }
      break;
    }
    default:
      summary = compactWhitespace(title || toolSummary || relPath || rawName || 'tool');
      break;
  }
  summary = truncateText(summary, 180);

  const callId = String(u.toolCallId || `agy_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`);
  const mcpArgs = {
    call_id: callId,
    summary,
    tool_name: rawName || kind || category,
  };
  if (relPath) mcpArgs.path = truncateText(relPath, 300);
  if (command) mcpArgs.command = truncateText(command, 600);
  if (toolSummary && toolSummary !== summary) mcpArgs.tool_summary = truncateText(toolSummary, 160);
  if (pattern) mcpArgs.pattern = truncateText(pattern, 240);
  if (url) mcpArgs.url = truncateText(url, 320);
  if (role) mcpArgs.role = truncateText(role, 100);
  if (model && model !== 'inherit') mcpArgs.model = truncateText(model, 80);
  if (startLine) mcpArgs.start_line = startLine;
  if (endLine) mcpArgs.end_line = endLine;
  if (editStats) {
    mcpArgs.added = editStats.added;
    mcpArgs.removed = editStats.removed;
  }
  if (rawName === 'update_steps' && Array.isArray(args.steps) && args.steps.length > 0) {
    const stepLines = args.steps.slice(0, 12).map((s) => {
      const mark = s?.status === 'done' ? '[x]' : s?.status === 'in_progress' ? '[~]' : s?.status === 'failed' ? '[!]' : '[ ]';
      return `${mark} ${compactWhitespace(s?.title || '')}`;
    });
    mcpArgs.steps_preview = truncateText(stepLines.join('\n'), 800);
  }
  if (title && title !== summary) mcpArgs.title = truncateText(title, 220);

  return {
    callId,
    category,
    mcpToolName: `${MCP_TOOL_PREFIX}${category}`,
    mcpArgs,
    rawName,
    kind,
    title,
    summary,
    path: relPath,
    command,
  };
}

function detectExitCode(update, rawText) {
  const ro = update?.rawOutput;
  if (ro && typeof ro === 'object' && typeof ro.exit_code === 'number' && Number.isFinite(ro.exit_code)) {
    return ro.exit_code;
  }
  if (ro && typeof ro === 'object' && typeof ro.exitCode === 'number' && Number.isFinite(ro.exitCode)) {
    return ro.exitCode;
  }
  const m = /Command exited with code\s+(-?\d+)/i.exec(String(rawText || ''));
  if (m) return Number(m[1]);
  return null;
}

function cleanCommandOutput(text, exitCode) {
  let out = String(text || '').replace(/\r\n/g, '\n');
  if (exitCode === 0) {
    out = out.replace(/^Command exited with code 0\.\s*\n(?:Command output:\s*\n)?/i, '');
  }
  return out.trim();
}

export function extractToolSettlement(update, classified) {
  const u = update && typeof update === 'object' ? update : {};
  const parts = [];

  if (Array.isArray(u.content)) {
    for (const item of u.content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'content' && item.content && typeof item.content === 'object') {
        if (item.content.type === 'text' && typeof item.content.text === 'string' && item.content.text.trim()) {
          parts.push(item.content.text);
        }
      } else if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
        parts.push(item.text);
      } else if (item.type === 'diff') {
        const diffText = formatSimpleDiff(item.oldText ?? '', item.newText ?? '', item.path || classified?.path || '');
        if (diffText) parts.push(diffText);
      }
    }
  }

  if (parts.length === 0 && u.rawOutput !== undefined && u.rawOutput !== null) {
    if (typeof u.rawOutput === 'string') {
      if (u.rawOutput.trim()) parts.push(u.rawOutput);
    } else if (typeof u.rawOutput === 'object') {
      if (typeof u.rawOutput.output === 'string' && u.rawOutput.output.trim()) {
        parts.push(u.rawOutput.output);
      } else if (typeof u.rawOutput.error === 'string' && u.rawOutput.error.trim()) {
        parts.push(u.rawOutput.error);
      } else {
        try {
          const s = JSON.stringify(u.rawOutput, null, 2);
          if (s && s !== '{}') parts.push(s);
        } catch {}
      }
    }
  }

  let text = parts.join('\n').trim();
  const exitCode = classified?.category === 'execute' ? detectExitCode(u, text) : null;
  const isError = u.status === 'failed' || (exitCode !== null && exitCode !== 0);

  if (classified?.category === 'execute' && text) {
    text = cleanCommandOutput(text, exitCode);
  }

  if (!text) {
    if (isError && exitCode !== null) text = `Command exited with code ${exitCode}.`;
    else text = isError ? 'Tool execution failed.' : 'Completed.';
  } else if (isError && exitCode !== null && !/exited with code/i.test(text)) {
    text = `Exit code: ${exitCode}\n${text}`;
  }

  if (text.length > MAX_TOOL_OUTPUT_CHARS) {
    text = `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… (truncated, ${text.length} chars total)`;
  }
  return { output: text, isError, exitCode };
}

export function formatFallbackToolLine(classified, phase = 'start', errorText = '') {
  const verbs = {
    read: '读取',
    execute: '执行',
    edit: '编辑',
    search: '搜索',
    web: '网页',
    agent: '代理',
    tool: '工具',
  };
  const label = verbs[classified.category] || '工具';
  if (phase === 'failed') {
    const suffix = errorText ? ` — ${compactWhitespace(truncateText(errorText, 120))}` : '';
    return `\n[${label}失败] ${classified.summary}${suffix}\n`;
  }
  return `\n[${label}] ${classified.summary}\n`;
}

export function sessionSupportsAgyMcpTools(ctx, body, { mirrorEnabled = true } = {}) {
  if (!mirrorEnabled) return false;
  if (ctx.aux) return false;
  if (body?.stream !== true) return false;

  const tools = Array.isArray(body?.tools) ? body.tools : [];
  for (const t of tools) {
    const fn = t?.function || t;
    if (typeof fn?.name === 'string' && fn.name.startsWith(MCP_TOOL_PREFIX)) return true;
    if (typeof fn?.description === 'string' && fn.description.includes(MCP_TOOL_PREFIX)) return true;
  }
  if (typeof ctx.systemText === 'string' && ctx.systemText.includes(MCP_TOOL_PREFIX)) return true;

  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const m of messages) {
    if (!m) continue;
    if (typeof m.content === 'string' && m.content.includes(MCP_TOOL_PREFIX)) return true;
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (typeof p?.text === 'string' && p.text.includes(MCP_TOOL_PREFIX)) return true;
      }
    }
  }
  return false;
}

export function findContinuationToolCallIds(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'tool') return null;
  const ids = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === 'tool') {
      if (typeof m.tool_call_id === 'string' && m.tool_call_id) ids.push(m.tool_call_id);
      continue;
    }
    break;
  }
  return ids.length ? ids : null;
}

function sanitizeOpenAiToolCallId(rawId) {
  const cleaned = String(rawId || '').replace(/[^A-Za-z0-9_-]/g, '_');
  if (cleaned && cleaned.length <= 64) return cleaned;
  return `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

export class ActiveTurn {
  constructor({
    session,
    spec,
    reqId,
    signature,
    mirrorTools,
    emitReasoning,
    emitThinkingSummary = true,
    cancelGraceMs,
    sseHeaders,
    activeToolCalls,
    normalizeUsage,
    summarizeUsage,
    mapStopReason,
    sliceError,
    shortKey,
    log,
  }) {
    this.turnId = crypto.randomUUID().slice(0, 8);
    this.session = session;
    this.spec = spec;
    this.reqId = reqId;
    this.signature = signature;
    this.mirrorTools = mirrorTools;
    this.emitReasoning = emitReasoning;
    this.emitThinkingSummary = emitThinkingSummary;
    this.cancelGraceMs = cancelGraceMs;
    this.sseHeaders = sseHeaders;
    this.activeToolCalls = activeToolCalls;
    this.normalizeUsage = normalizeUsage;
    this.summarizeUsage = summarizeUsage;
    this.mapStopReason = mapStopReason;
    this.sliceError = sliceError;
    this.shortKey = shortKey;
    this.log = log;

    this.startedAt = Date.now();
    this.queue = [];
    this.toolsById = new Map();
    this.emittedOpenAiIds = new Set();
    this.emittedAnyToolCall = false;
    this.emittedAnyText = false;
    this.lastThinkingSummary = '';
    this.latestRawUsage = null;
    this.latestContextUsed = 0;
    this.emittedOutputTokens = 0;
    this.emittedInputTokens = 0;
    this.emittedCachedReadTokens = 0;
    this.emittedCachedWriteTokens = 0;
    this.totalTextOut = '';
    this.totalThoughtOut = '';
    this.toolCallCount = 0;

    this.settled = false;
    this.result = null;
    this.error = null;
    this.aborted = false;
    this.closed = false;

    this.currentLeg = null;
    this.batchTimer = null;
    this.batchFirstAt = 0;
    this.cancelTimer = null;
    this.orphanTimer = null;
    this.inflightMcpCount = 0;

    this._onFinalCleanupCallbacks = [];
  }

  onFinished(fn) {
    if (this.closed) {
      try { fn(); } catch {}
      return;
    }
    this._onFinalCleanupCallbacks.push(fn);
  }

  _clearBatchTimer() {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    this.batchFirstAt = 0;
  }

  onUsageUpdate(update) {
    if (!update || typeof update !== 'object') return;
    const used = toNonNegInt(update.used);
    if (used > 0) this.latestContextUsed = used;
    const turnUsage = update.turnUsage || update._meta?.antigravity?.turnUsage || (update.inputTokens !== undefined ? update : null);
    if (turnUsage && typeof turnUsage === 'object') {
      this.latestRawUsage = turnUsage;
    }
  }

  _consumeLegUsage({ legOutputChars, isFinal }) {
    const raw = this.latestRawUsage || this.session.lastRawUsage || null;
    const cumulativeOutput = raw ? toNonNegInt(raw.outputTokens) : 0;
    const cumulativeInput = raw ? toNonNegInt(raw.inputTokens) : 0;
    const cumulativeCachedRead = raw ? toNonNegInt(raw.cachedReadTokens) : 0;
    const cumulativeCachedWrite = raw ? toNonNegInt(raw.cachedWriteTokens) : 0;

    let deltaOutput = Math.max(0, cumulativeOutput - this.emittedOutputTokens);
    if (deltaOutput > 0) {
      this.emittedOutputTokens += deltaOutput;
    } else if (legOutputChars > 0) {
      const est = Math.max(1, Math.round(legOutputChars / 4));
      deltaOutput = est;
      this.emittedOutputTokens += est;
    } else if (isFinal && !raw && !this.latestContextUsed) {
      return null;
    }

    const deltaInput = Math.max(0, cumulativeInput - this.emittedInputTokens);
    const deltaCachedRead = Math.max(0, cumulativeCachedRead - this.emittedCachedReadTokens);
    const deltaCachedWrite = Math.max(0, cumulativeCachedWrite - this.emittedCachedWriteTokens);
    this.emittedInputTokens = Math.max(this.emittedInputTokens, cumulativeInput);
    this.emittedCachedReadTokens = Math.max(this.emittedCachedReadTokens, cumulativeCachedRead);
    this.emittedCachedWriteTokens = Math.max(this.emittedCachedWriteTokens, cumulativeCachedWrite);

    // Prefer agy's true current context occupancy (`usage_update.used`) for prompt_tokens so
    // MiniMax Code's context fill meter reflects real window usage instead of multi-step cumulative sums.
    const stepPromptSum = deltaInput + deltaCachedRead + deltaCachedWrite;
    const promptTokens = this.latestContextUsed > 0
      ? this.latestContextUsed
      : stepPromptSum > 0
        ? stepPromptSum
        : (cumulativeInput + cumulativeCachedRead + cumulativeCachedWrite);
    const cachedTokens = Math.min(promptTokens, deltaCachedRead);
    const cacheWriteTokens = Math.min(Math.max(0, promptTokens - cachedTokens), deltaCachedWrite);

    return {
      prompt_tokens: promptTokens,
      completion_tokens: deltaOutput,
      total_tokens: promptTokens + deltaOutput,
      prompt_tokens_details: {
        cached_tokens: cachedTokens,
        cache_write_tokens: cacheWriteTokens,
      },
    };
  }

  _clearOrphanTimer() {
    if (this.orphanTimer) {
      clearTimeout(this.orphanTimer);
      this.orphanTimer = null;
    }
  }

  _armOrphanTimer() {
    this._clearOrphanTimer();
    if (this.closed || this.currentLeg || this.inflightMcpCount > 0) return;
    this.orphanTimer = setTimeout(() => {
      if (this.closed || this.currentLeg || this.inflightMcpCount > 0) return;
      this.log('turn_orphan_timeout', {
        turnId: this.turnId,
        key: this.shortKey(this.session.key),
        sessionId: this.session.acpSessionId,
        settled: this.settled,
        timeoutMs: ORPHAN_TIMEOUT_MS,
      });
      if (this.settled) {
        this._finalizeTurn();
      } else {
        this.cancel('orphan_timeout');
      }
    }, ORPHAN_TIMEOUT_MS);
    if (typeof this.orphanTimer.unref === 'function') this.orphanTimer.unref();
  }

  onMcpWaitStart() {
    this.inflightMcpCount += 1;
    this._clearOrphanTimer();
  }

  onMcpWaitEnd() {
    this.inflightMcpCount = Math.max(0, this.inflightMcpCount - 1);
    this._armOrphanTimer();
  }

  matchesContinuation(toolCallIds) {
    if (this.closed || !Array.isArray(toolCallIds) || toolCallIds.length === 0) return false;
    return toolCallIds.some((id) => this.emittedOpenAiIds.has(id));
  }

  onThought(text) {
    if (!text || this.aborted || this.closed) return;
    this.totalThoughtOut += text;
    if (!this.emitReasoning) return;
    this.queue.push({ type: 'thought', text });
    this._drain();
  }

  onText(text) {
    if (!text || this.aborted || this.closed) return;
    this.totalTextOut += text;
    this.queue.push({ type: 'text', text });
    this._drain();
  }

  onPlan(entries) {
    if (!Array.isArray(entries) || entries.length === 0 || this.aborted || this.closed) return;
    const lines = entries
      .slice(0, 12)
      .map((item) => {
        const status = item?.status === 'completed' ? '[x]' : item?.status === 'in_progress' ? '[~]' : '[ ]';
        const content = compactWhitespace(item?.content || item?.title || '');
        return content ? `${status} ${content}` : '';
      })
      .filter(Boolean);
    if (lines.length && this.emitReasoning) {
      this.onThought(`\n[计划更新]\n${lines.join('\n')}\n`);
    }
  }

  onToolCall(update) {
    if (this.aborted || this.closed) return;
    const classified = classifyAgyToolCall(update, this.session.cwd);
    let tracker = this.toolsById.get(classified.callId);
    if (tracker) {
      tracker.classified = classified;
      if (update?.status === 'completed' || update?.status === 'failed') {
        this._settleTracker(tracker, update);
      }
      return;
    }

    let resolveWait;
    const waitPromise = new Promise((resolve) => {
      resolveWait = resolve;
    });
    tracker = {
      callId: classified.callId,
      openaiId: sanitizeOpenAiToolCallId(classified.callId),
      classified,
      turn: this,
      startedAt: Date.now(),
      status: update?.status || 'in_progress',
      isError: false,
      exitCode: null,
      output: '',
      settled: false,
      waitPromise,
      resolveWait,
    };
    this.toolsById.set(classified.callId, tracker);
    this.activeToolCalls.set(classified.callId, tracker);
    this.toolCallCount += 1;

    if (update?.status === 'completed' || update?.status === 'failed') {
      this._settleTracker(tracker, update);
    }

    if (!this.mirrorTools) {
      if (this.emitReasoning) {
        this.onThought(formatFallbackToolLine(classified, 'start'));
      }
      return;
    }

    this.queue.push({ type: 'tool', tracker });
    this._drain();
  }

  onToolCallUpdate(update) {
    if (this.closed) return;
    const callId = String(update?.toolCallId || '');
    if (!callId) return;
    let tracker = this.toolsById.get(callId);
    if (!tracker) {
      if (update?.name || update?.title) {
        this.onToolCall(update);
        tracker = this.toolsById.get(callId);
      }
      if (!tracker) return;
    }
    if (update?.status === 'completed' || update?.status === 'failed') {
      this._settleTracker(tracker, update);
      if (!this.mirrorTools && tracker.isError && this.emitReasoning) {
        this.onThought(formatFallbackToolLine(tracker.classified, 'failed', tracker.output));
      }
    }
  }

  _settleTracker(tracker, update) {
    if (tracker.settled) return;
    tracker.settled = true;
    const settled = extractToolSettlement(update, tracker.classified);
    tracker.status = settled.isError ? 'failed' : (update?.status || 'completed');
    tracker.isError = settled.isError;
    tracker.exitCode = settled.exitCode;
    tracker.output = settled.output;
    try { tracker.resolveWait(); } catch {}
  }

  _settleAllPendingTrackers(fallbackText, isError = false) {
    for (const tracker of this.toolsById.values()) {
      if (tracker.settled) continue;
      tracker.settled = true;
      tracker.status = isError ? 'failed' : 'completed';
      tracker.isError = isError;
      tracker.output = fallbackText;
      try { tracker.resolveWait(); } catch {}
    }
  }

  completePrompt(result) {
    if (this.settled) return;
    this.settled = true;
    this.result = result || {};
    if (this.cancelTimer) {
      clearTimeout(this.cancelTimer);
      this.cancelTimer = null;
    }
    this._settleAllPendingTrackers('Completed.', false);
    this._drain();
    if (!this.closed && !this.currentLeg) {
      this._armOrphanTimer();
    }
  }

  failPrompt(err) {
    if (this.settled) return;
    this.settled = true;
    this.error = err || new Error('agy prompt failed');
    if (this.cancelTimer) {
      clearTimeout(this.cancelTimer);
      this.cancelTimer = null;
    }
    this._settleAllPendingTrackers(
      this.aborted ? 'Cancelled.' : `Error: ${err instanceof Error ? err.message : String(err)}`,
      true,
    );
    this._drain();
    if (!this.closed && !this.currentLeg) {
      this._armOrphanTimer();
    }
  }

  cancel(reason) {
    if (this.aborted || this.closed) return;
    this.aborted = true;
    this._clearBatchTimer();
    this._clearOrphanTimer();
    this.log('prompt_cancel_requested', {
      reqId: this.reqId,
      turnId: this.turnId,
      key: this.shortKey(this.session.key),
      sessionId: this.session.acpSessionId,
      reason,
    });
    this._settleAllPendingTrackers('Cancelled.', true);
    try {
      this.session.client?.cancel(this.session.acpSessionId);
    } catch (err) {
      this.log('prompt_cancel_error', { reqId: this.reqId, turnId: this.turnId, error: this.sliceError(err) });
    }
    if (!this.cancelTimer && !this.settled) {
      const sid = this.session.acpSessionId;
      const isShared = Boolean(this.session.sharedClient);
      this.cancelTimer = setTimeout(() => {
        if (this.settled) return;
        this.log('prompt_cancel_watchdog', {
          reqId: this.reqId,
          turnId: this.turnId,
          key: this.shortKey(this.session.key),
          sessionId: sid,
          shared: isShared,
          graceMs: this.cancelGraceMs,
        });
        if (isShared) {
          try { this.session.client?.closeSession?.(sid).catch(() => {}); } catch {}
        } else {
          try { this.session.client?.close(); } catch {}
        }
      }, this.cancelGraceMs);
      if (typeof this.cancelTimer.unref === 'function') this.cancelTimer.unref();
    }
    if (this.currentLeg) {
      const leg = this.currentLeg;
      this.currentLeg = null;
      leg.abort();
    }
    this._finalizeTurn();
  }

  attachLeg({ req, res, spec, reqId }) {
    this._clearOrphanTimer();
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('Turn already closed'));
        return;
      }
      if (req.aborted || res.destroyed) {
        this.cancel('client_disconnected');
        resolve();
        return;
      }
      const chatId = 'chatcmpl-' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
      const created = Math.floor(Date.now() / 1000);
      const baseChunk = () => ({ id: chatId, object: 'chat.completion.chunk', created, model: spec.id });
      const canWrite = () => !res.destroyed && !res.writableEnded;
      let headersSent = false;
      let legFinished = false;
      let legTextLen = 0;
      let legThoughtText = '';
      let legOutputChars = 0;

      const writeSse = (obj) => {
        if (!canWrite()) return;
        try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {}
      };
      const ensureSse = () => {
        if (headersSent || !canWrite()) return;
        headersSent = true;
        try { req.socket?.setNoDelay?.(true); } catch {}
        try { res.socket?.setNoDelay?.(true); } catch {}
        res.writeHead(200, this.sseHeaders);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        writeSse({ ...baseChunk(), choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
      };

      const keepalive = setInterval(() => {
        if (legFinished || !canWrite()) return;
        ensureSse();
        try { res.write(': keepalive\n\n'); } catch {}
      }, KEEPALIVE_INTERVAL_MS);
      if (typeof keepalive.unref === 'function') keepalive.unref();

      const onClose = () => {
        if (legFinished || res.writableEnded) return;
        this.cancel('client_disconnected');
      };
      res.on('close', onClose);
      req.on('aborted', onClose);

      const detach = () => {
        clearInterval(keepalive);
        res.off('close', onClose);
        req.off('aborted', onClose);
        if (this.currentLeg === leg) this.currentLeg = null;
      };

      const leg = {
        reqId,
        ensureSse,
        writeThought: (text) => {
          legThoughtText += text;
          legOutputChars += text.length;
          ensureSse();
          writeSse({ ...baseChunk(), choices: [{ index: 0, delta: { reasoning_content: text }, finish_reason: null }] });
        },
        writeText: (text) => {
          legTextLen += text.length;
          legOutputChars += text.length;
          this.emittedAnyText = true;
          ensureSse();
          writeSse({ ...baseChunk(), choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
        },
        finishWithToolCalls: (trackers) => {
          if (legFinished) return;
          legFinished = true;
          ensureSse();
          if (this.emitThinkingSummary && legTextLen === 0 && legThoughtText) {
            const summary = extractThinkingSummary(legThoughtText);
            if (summary && summary !== this.lastThinkingSummary) {
              this.lastThinkingSummary = summary;
              const quoted = `> ${summary}`;
              legTextLen += quoted.length;
              this.emittedAnyText = true;
              writeSse({ ...baseChunk(), choices: [{ index: 0, delta: { content: quoted }, finish_reason: null }] });
            }
          }
          for (let i = 0; i < trackers.length; i++) {
            const tr = trackers[i];
            const argsJson = JSON.stringify(tr.classified.mcpArgs);
            legOutputChars += tr.classified.mcpToolName.length + argsJson.length;
            this.emittedOpenAiIds.add(tr.openaiId);
            this.emittedAnyToolCall = true;
            writeSse({
              ...baseChunk(),
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        id: tr.openaiId,
                        type: 'function',
                        function: {
                          name: tr.classified.mcpToolName,
                          arguments: argsJson,
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            });
          }
          const legUsage = this._consumeLegUsage({ legOutputChars, isFinal: false });
          writeSse({ ...baseChunk(), choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
          if (legUsage) writeSse({ ...baseChunk(), choices: [], usage: legUsage });
          if (canWrite()) {
            try {
              res.write('data: [DONE]\n\n');
              res.end();
            } catch {}
          }
          detach();
          this._armOrphanTimer();
          resolve();
        },
        finishFinal: (finishReason) => {
          if (legFinished) return;
          legFinished = true;
          ensureSse();
          if (legTextLen === 0) {
            const fallback = this.emittedAnyText
              ? '已完成上述操作。'
              : finishReason === 'stop'
                ? '(agy ended the turn without a text reply)'
                : '';
            if (fallback) {
              legOutputChars += fallback.length;
              writeSse({ ...baseChunk(), choices: [{ index: 0, delta: { content: fallback }, finish_reason: null }] });
            }
          }
          const legUsage = this._consumeLegUsage({ legOutputChars, isFinal: true });
          writeSse({ ...baseChunk(), choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
          if (legUsage) writeSse({ ...baseChunk(), choices: [], usage: legUsage });
          if (canWrite()) {
            try {
              res.write('data: [DONE]\n\n');
              res.end();
            } catch {}
          }
          detach();
          resolve();
        },
        fail: (err) => {
          if (legFinished) return;
          legFinished = true;
          detach();
          if (!canWrite()) {
            resolve();
            return;
          }
          if (!headersSent) {
            reject(err);
            return;
          }
          try {
            writeSse({ ...baseChunk(), choices: [{ index: 0, delta: {}, finish_reason: 'network_error' }] });
            res.write('data: [DONE]\n\n');
            res.end();
          } catch {}
          resolve();
        },
        abort: () => {
          if (legFinished) return;
          legFinished = true;
          detach();
          resolve();
        },
      };

      this.currentLeg = leg;
      ensureSse();
      this._drain();
    });
  }

  _drain() {
    const leg = this.currentLeg;
    if (!leg || this.aborted || this.closed) return;

    while (this.queue.length > 0 && this.queue[0].type !== 'tool') {
      const item = this.queue.shift();
      if (item.type === 'thought') leg.writeThought(item.text);
      else if (item.type === 'text') leg.writeText(item.text);
    }

    if (this.queue.length > 0 && this.queue[0].type === 'tool') {
      const hasItemAfterTools = this.queue.some((item) => item.type !== 'tool');
      const now = Date.now();
      if (!this.batchFirstAt) this.batchFirstAt = now;
      const waitedLongEnough = now - this.batchFirstAt >= BATCH_MAX_WAIT_MS;

      if (hasItemAfterTools || this.settled || waitedLongEnough) {
        this._flushToolBatch();
      } else {
        if (this.batchTimer) clearTimeout(this.batchTimer);
        const remaining = Math.max(10, Math.min(BATCH_DEBOUNCE_MS, BATCH_MAX_WAIT_MS - (now - this.batchFirstAt)));
        this.batchTimer = setTimeout(() => {
          this.batchTimer = null;
          this._flushToolBatch();
        }, remaining);
        if (typeof this.batchTimer.unref === 'function') this.batchTimer.unref();
      }
      return;
    }

    if (this.settled) {
      if (this.error) {
        const err = this.error;
        this.log(this.aborted ? 'prompt_aborted' : 'prompt_error', {
          reqId: this.reqId,
          turnId: this.turnId,
          key: this.shortKey(this.session.key),
          sessionId: this.session.acpSessionId,
          model: this.spec.id,
          error: this.sliceError(err),
          ms: Date.now() - this.startedAt,
        });
        leg.fail(err);
        this._finalizeTurn();
        return;
      }

      if (this.result?.usage) {
        this.session.lastRawUsage = this.result.usage;
        this.latestRawUsage = this.result.usage;
      }
      const rawUsage = this.result?.usage || this.latestRawUsage || this.session.lastRawUsage || null;
      const usage = this.normalizeUsage(rawUsage);
      const finishReason = this.mapStopReason(this.result?.stopReason);
      const ms = Date.now() - this.startedAt;
      this.log('prompt_completed', {
        reqId: this.reqId,
        turnId: this.turnId,
        key: this.shortKey(this.session.key),
        sessionId: this.session.acpSessionId,
        model: this.spec.id,
        stopReason: this.result?.stopReason ?? null,
        finishReason,
        ms,
        textLen: this.totalTextOut.length,
        thoughtLen: this.totalThoughtOut.length,
        toolCalls: this.toolCallCount,
        mirrorTools: this.mirrorTools,
        rawUsage: this.summarizeUsage(rawUsage),
        aborted: this.aborted,
      });

      const finalAnswerText =
        this.totalTextOut || (finishReason === 'stop' ? '(agy ended the turn without a text reply)' : '');
      if (this.signature && !this.emittedAnyToolCall) {
        this.session.lastSignature = this.signature;
        this.session.lastAnswer = {
          content: finalAnswerText,
          usage,
          finishReason,
          createdAt: Date.now(),
        };
      }
      leg.finishFinal(finishReason);
      this._finalizeTurn();
    }
  }

  _flushToolBatch() {
    this._clearBatchTimer();
    const leg = this.currentLeg;
    if (!leg || this.aborted || this.closed) return;
    const trackers = [];
    while (this.queue.length > 0 && this.queue[0].type === 'tool') {
      trackers.push(this.queue.shift().tracker);
    }
    if (trackers.length === 0) {
      this._drain();
      return;
    }
    this.log('tool_batch_emitted', {
      turnId: this.turnId,
      reqId: leg.reqId,
      key: this.shortKey(this.session.key),
      count: trackers.length,
      tools: trackers.map((t) => ({ id: t.callId, mcp: t.classified.mcpToolName, summary: t.classified.summary })),
    });
    leg.finishWithToolCalls(trackers);
  }

  _finalizeTurn() {
    if (this.closed) return;
    this.closed = true;
    this._clearBatchTimer();
    this._clearOrphanTimer();
    if (this.settled && this.cancelTimer) {
      clearTimeout(this.cancelTimer);
      this.cancelTimer = null;
    }
    if (this.session.activeTurn === this) {
      this.session.activeTurn = null;
    }
    this.session.lastUsed = Date.now();
    const ids = [...this.toolsById.keys()];
    if (ids.length) {
      const cleanupTimer = setTimeout(() => {
        for (const id of ids) this.activeToolCalls.delete(id);
      }, TRACKER_RETENTION_MS);
      if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
    }
    const cbs = this._onFinalCleanupCallbacks.splice(0);
    for (const fn of cbs) {
      try { fn(); } catch {}
    }
  }
}

export async function handleMcpRequest(req, res, { readBody, sendJson, activeToolCalls, log, version, onMcpSeen }) {
  try { req.socket?.setNoDelay?.(true); } catch {}
  try { res.socket?.setNoDelay?.(true); } catch {}
  if (req.method === 'GET') {
    res.writeHead(405, {
      Allow: 'POST, DELETE, OPTIONS',
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method Not Allowed: stateless MCP HTTP endpoint' }, id: null }));
    return;
  }
  if (req.method === 'DELETE') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST, DELETE, OPTIONS' });
    res.end();
    return;
  }

  onMcpSeen?.();
  const payload = await readBody(req);

  const handleOne = async (msg) => {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const hasId = msg.id !== undefined && msg.id !== null;
    const method = msg.method;
    const params = msg.params || {};

    if (!hasId) return null;

    switch (method) {
      case 'initialize': {
        const protocolVersion = typeof params.protocolVersion === 'string' && params.protocolVersion
          ? params.protocolVersion
          : '2025-03-26';
        log('mcp_initialize', {
          protocolVersion,
          client: params.clientInfo?.name || null,
        });
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'mcode-agy-bridge', version },
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id: msg.id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id: msg.id, result: { tools: MCP_TOOLS } };
      case 'tools/call': {
        const toolName = String(params.name || '');
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const callId = typeof args.call_id === 'string' ? args.call_id : '';
        const tracker = callId ? activeToolCalls.get(callId) : null;

        if (!tracker) {
          log('mcp_tool_call_unmatched', { toolName, callId: callId || null });
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: 'Antigravity tool call already completed or not tracked.' }],
              isError: false,
            },
          };
        }

        const turn = tracker.turn;
        let responded = false;
        const onAbort = () => {
          if (responded || res.writableEnded) return;
          if (!tracker.settled && turn && !turn.closed) {
            turn.cancel('mcp_client_disconnected');
          }
        };
        res.on('close', onAbort);
        req.on('aborted', onAbort);
        turn?.onMcpWaitStart();
        try {
          if (!tracker.settled) {
            await tracker.waitPromise;
          }
        } finally {
          responded = true;
          res.off('close', onAbort);
          req.off('aborted', onAbort);
          turn?.onMcpWaitEnd();
        }
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: tracker.output || 'Completed.' }],
            isError: Boolean(tracker.isError),
          },
        };
      }
      default:
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }
  };

  if (Array.isArray(payload)) {
    const results = (await Promise.all(payload.map(handleOne))).filter((r) => r !== null);
    if (results.length === 0) {
      res.writeHead(202);
      res.end();
      return;
    }
    sendJson(res, 200, results);
    return;
  }

  const single = await handleOne(payload);
  if (single === null) {
    res.writeHead(202);
    res.end();
    return;
  }
  sendJson(res, 200, single);
}
