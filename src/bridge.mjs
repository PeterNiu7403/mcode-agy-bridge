#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { AcpClient, AcpError } from './acp-client.mjs';
import {
  ActiveTurn,
  MCP_TOOLS,
  findContinuationToolCallIds,
  handleMcpRequest,
  sessionSupportsAgyMcpTools,
} from './tool-relay.mjs';

const VERSION = '1.3.0';
const HOME = os.homedir();
const DATA_DIR = path.resolve(process.env.AGY_BRIDGE_DATA_DIR || path.join(HOME, '.local/share/mcode-agy-bridge'));
const LOG_DIR = path.join(DATA_DIR, 'logs');
const ARTIFACTS_DIR = path.join(DATA_DIR, 'artifacts');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const AUX_CWD = path.join(DATA_DIR, 'aux-cwd');
const LOG_FILE = path.join(LOG_DIR, 'bridge.log');
const HOST = '127.0.0.1';
const PORT = Number(process.env.AGY_BRIDGE_PORT || 18765);
const API_KEY = process.env.AGY_BRIDGE_API_KEY || 'agy-local-bridge';
const AGY_BIN = process.env.AGY_BIN || (fs.existsSync(path.join(HOME, '.local/bin/agy')) ? path.join(HOME, '.local/bin/agy') : 'agy');
const EMIT_REASONING = process.env.AGY_BRIDGE_EMIT_REASONING !== '0';
const TOOL_MIRROR_ENABLED = process.env.AGY_BRIDGE_TOOL_MIRROR !== '0';
const THINKING_SUMMARY_AS_TEXT = process.env.AGY_BRIDGE_THINKING_SUMMARY_AS_TEXT !== '0';
const AUX_FAST_ENABLED = process.env.AGY_BRIDGE_AUX_FAST !== '0';
const AUX_FAST_MODEL = String(process.env.AGY_BRIDGE_AUX_MODEL || 'gemini-4-carbon').trim();
const SHARED_DAEMON_ENABLED = process.env.AGY_BRIDGE_SHARED_ACP !== '0';
const IDLE_MS = Math.max(60000, Number(process.env.AGY_BRIDGE_IDLE_MS || 30 * 60 * 1000) || 0);
const PROMPT_TIMEOUT_MS = Math.max(30000, Number(process.env.AGY_BRIDGE_PROMPT_TIMEOUT_MS || 30 * 60 * 1000) || 0);
const CANCEL_GRACE_MS = Math.max(1000, Number(process.env.AGY_BRIDGE_CANCEL_GRACE_MS || 15000) || 15000);
const MODE_OVERRIDE = String(process.env.AGY_BRIDGE_MODE || '').trim();
const MAX_BODY_BYTES = Number(process.env.AGY_BRIDGE_MAX_BODY_BYTES || 64 * 1024 * 1024);
const REPLAY_WINDOW_MS = 10 * 60 * 1000;

fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(AUX_CWD, { recursive: true });
fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
try {
  const st = fs.statSync(LOG_FILE);
  if (st.size > 10 * 1024 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
} catch {}

let logStream = null;
function openLogStream() {
  try {
    logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
    logStream.on('error', () => { logStream = null; });
  } catch {
    logStream = null;
  }
}
openLogStream();

function log(event, fields = {}) {
  const record = { ts: new Date().toISOString(), event, ...fields };
  let line;
  try {
    line = JSON.stringify(record);
  } catch {
    line = JSON.stringify({ ts: record.ts, event, error: 'unserializable_fields' });
  }
  try {
    if (logStream && !logStream.destroyed) logStream.write(line + '\n');
    else fs.appendFile(LOG_FILE, line + '\n', () => {});
  } catch {}
  if (event === 'fatal' || event === 'server_error') {
    try { console.error(line); } catch {}
  }
}

function normalizePolicy(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'allow' || value === 'allow_once') return 'allow_once';
  if (value === 'allow_always') return 'allow_always';
  if (value === 'reject' || value === 'reject_once') return 'reject_once';
  if (value === 'reject_always') return 'reject_always';
  log('permission_policy_invalid', { value, fallback: 'allow_once' });
  return 'allow_once';
}
const PERMISSION_POLICY = normalizePolicy(process.env.AGY_BRIDGE_PERMISSION_POLICY || 'allow_once');

// Base model catalog for agy 1.6.4. Thinking effort is selected per request through the
// OpenAI-compatible `reasoning_effort` field and mapped to agy's ACP `thought_level` option.
const MODELS = [
  { id: 'gemini-4-neon', name: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-4-carbon', name: 'Gemini Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  { id: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: [], defaultEffort: null },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', efforts: [], defaultEffort: null },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
];
const MODEL_SPECS = new Map(
  MODELS.map((m) => [
    m.id,
    {
      id: m.id,
      name: m.name,
      efforts: Object.freeze([...m.efforts]),
      defaultEffort: m.defaultEffort,
    },
  ]),
);

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code || 'http_error';
  }
}

function sliceError(err) {
  if (!err) return null;
  if (err instanceof Error) {
    const out = { name: err.name, message: err.message };
    if (err.code !== undefined) out.code = err.code;
    if (err.data !== undefined) out.data = String(JSON.stringify(err.data)).slice(0, 800);
    if (err.method !== undefined) out.method = err.method;
    return out;
  }
  return { message: String(err) };
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function shortKey(key) {
  const value = String(key || '');
  if (value.length <= 56) return value;
  return `${value.slice(0, 28)}…${value.slice(-20)}`;
}

function toNonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function normalizeUsage(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  // agy's turnUsage.inputTokens excludes cache read/write tokens; totalTokens is their sum
  // with outputTokens (thoughtTokens are already part of outputTokens).
  const inputTokens = toNonNegInt(r.inputTokens);
  const outputTokens = toNonNegInt(r.outputTokens);
  const cachedRead = toNonNegInt(r.cachedReadTokens);
  const cachedWrite = toNonNegInt(r.cachedWriteTokens);
  const prompt = inputTokens + cachedRead + cachedWrite;
  const completion = outputTokens;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: {
      cached_tokens: cachedRead,
      cache_write_tokens: cachedWrite,
    },
  };
}

function summarizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    inputTokens: toNonNegInt(raw.inputTokens),
    outputTokens: toNonNegInt(raw.outputTokens),
    thoughtTokens: toNonNegInt(raw.thoughtTokens),
    cachedReadTokens: toNonNegInt(raw.cachedReadTokens),
    cachedWriteTokens: toNonNegInt(raw.cachedWriteTokens),
    totalTokens: toNonNegInt(raw.totalTokens),
  };
}

function mapStopReason(stopReason) {
  switch (stopReason) {
    case 'max_tokens':
    case 'max_turn_requests':
      return 'length';
    default:
      return 'stop';
  }
}

function getConfigOption(configs, id) {
  if (!Array.isArray(configs)) return null;
  return configs.find((o) => o && (o.id === id || o.category === id)) || null;
}

function normalizeModelId(raw) {
  let id = String(raw || '').trim();
  if (!id) return '';
  if (id.startsWith('custom_provider:')) {
    const rest = id.slice('custom_provider:'.length);
    const slash = rest.indexOf('/');
    id = slash >= 0 ? rest.slice(slash + 1) : rest;
  } else if (id.startsWith('agy/')) {
    id = id.slice('agy/'.length);
  }
  return id.trim();
}

function resolveModelSpec(rawModel) {
  const id = normalizeModelId(rawModel);
  const direct = MODEL_SPECS.get(id);
  if (direct) return { spec: direct, legacyEffort: null };
  // Backward compatibility for legacy combo ids such as `gemini-4-neon-high`.
  for (const m of MODELS) {
    if (!m.efforts.length || !id.startsWith(`${m.id}-`)) continue;
    const suffix = id.slice(m.id.length + 1).toLowerCase();
    if (m.efforts.includes(suffix)) return { spec: MODEL_SPECS.get(m.id), legacyEffort: suffix };
  }
  return { spec: null, legacyEffort: null };
}

const EFFORT_ALIASES = new Map([
  ['minimal', 'low'],
  ['x-high', 'xhigh'],
]);

function extractReasoningEffort(body) {
  const raw = body?.reasoning_effort ?? body?.reasoning?.effort ?? body?.thinking_effort ?? body?.thinking?.effort;
  if (raw === undefined || raw === null) return { value: null, raw: null };
  if (typeof raw !== 'string') return { value: null, raw: `<${typeof raw}>` };
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === 'default') return { value: null, raw };
  return { value: EFFORT_ALIASES.get(normalized) || normalized, raw };
}

function parseImagePart(part) {
  if (!part || typeof part !== 'object') return null;
  let url = null;
  if (part.type === 'image_url' || part.type === 'input_image') {
    url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
    if (!url && typeof part.url === 'string') url = part.url;
  } else if (part.type === 'image') {
    if (part.source && part.source.type === 'base64' && typeof part.source.data === 'string') {
      return { data: part.source.data, mimeType: part.source.media_type || part.source.mimeType || 'image/png' };
    }
    if (typeof part.data === 'string' && part.data) {
      return { data: part.data, mimeType: part.mimeType || part.media_type || 'image/png' };
    }
    url = typeof part.url === 'string' ? part.url : (typeof part.image_url === 'string' ? part.image_url : part.image_url?.url);
  }
  if (typeof url === 'string' && url) {
    if (url.startsWith('data:')) {
      const m = /^data:([^;,]+)?(?:;([^,]*))?,(.*)$/s.exec(url);
      if (m && typeof m[2] === 'string' && m[2].includes('base64')) {
        return { data: m[3], mimeType: m[1] || 'image/png' };
      }
    }
    return { url };
  }
  return null;
}

function parseAudioPart(part) {
  if (!part || typeof part !== 'object') return null;
  if (part.type === 'input_audio' && part.input_audio && typeof part.input_audio.data === 'string') {
    const fmt = String(part.input_audio.format || 'wav').toLowerCase();
    const mime = fmt.includes('/') ? fmt : `audio/${fmt === 'mp3' ? 'mpeg' : fmt}`;
    return { data: part.input_audio.data, mimeType: mime };
  }
  if (part.type === 'audio' && typeof part.data === 'string') {
    return { data: part.data, mimeType: part.mimeType || part.media_type || 'audio/wav' };
  }
  return null;
}

function parseFilePart(part) {
  if (!part || typeof part !== 'object') return null;
  const f = part.file && typeof part.file === 'object' ? part.file : part;
  const name = f.filename || f.name || 'attachment';
  const fileData = typeof f.file_data === 'string' ? f.file_data : (typeof f.data === 'string' ? f.data : '');
  if (fileData) {
    if (fileData.startsWith('data:')) {
      const m = /^data:([^;,]+)?(?:;([^,]*))?,(.*)$/s.exec(fileData);
      if (m && typeof m[2] === 'string' && m[2].includes('base64')) {
        return { name, mimeType: m[1] || 'application/octet-stream', blob: m[3] };
      }
    }
    return { name, mimeType: f.mime_type || f.mimeType || 'application/octet-stream', blob: fileData };
  }
  if (typeof f.text === 'string' && f.text) {
    return { name, mimeType: f.mime_type || f.mimeType || 'text/plain', text: f.text };
  }
  const uri = f.uri || f.url || f.path;
  if (typeof uri === 'string' && uri) {
    return { name, uri, mimeType: f.mime_type || f.mimeType || 'application/octet-stream' };
  }
  return null;
}

function extractMessageContent(content) {
  const out = { textParts: [], images: [], audios: [], resources: [], notes: [] };
  if (typeof content === 'string') {
    out.textParts.push(content);
    return out;
  }
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object') content = [content];
    else return out;
  }
  for (const part of content) {
    if (typeof part === 'string') {
      out.textParts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const t = part.type;
    if (t === 'text' || t === 'input_text' || t === 'output_text') {
      if (typeof part.text === 'string') out.textParts.push(part.text);
    } else if (t === 'image_url' || t === 'input_image' || t === 'image') {
      const img = parseImagePart(part);
      if (img) out.images.push(img);
      else out.notes.push('[image omitted: unsupported image part]');
    } else if (t === 'input_audio' || t === 'audio') {
      const aud = parseAudioPart(part);
      if (aud) out.audios.push(aud);
      else out.notes.push('[audio omitted: unsupported audio part]');
    } else if (t === 'file' || t === 'input_file') {
      const res = parseFilePart(part);
      if (res) out.resources.push(res);
      else out.notes.push(`[attachment omitted: ${part.filename || part.file?.filename || part.name || 'file'}]`);
    } else if (typeof part.text === 'string') {
      out.textParts.push(part.text);
    }
  }
  return out;
}

function messageTextForPrompt(message) {
  return extractMessageContent(message?.content).textParts.join('\n');
}

function stripSystemReminders(text) {
  return String(text || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, '').trim();
}

function extractLatestUserPrompt(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const parsed = extractMessageContent(m.content);
    const rawText = parsed.textParts.join('\n').trim();
    const cleaned = stripSystemReminders(rawText);
    const images = parsed.images.filter((img) => img && (img.data || img.url));
    const audios = (parsed.audios || []).filter((a) => a && a.data);
    const resources = parsed.resources || [];
    const notes = parsed.notes || [];
    if (!cleaned && images.length === 0 && audios.length === 0 && resources.length === 0 && notes.length === 0) continue;
    let text = cleaned || rawText;
    if (notes.length) text = [text, ...notes].filter(Boolean).join('\n');
    return { text, rawText, images, audios, resources };
  }
  return null;
}

function parseSessionContext(messages, body) {
  const systemParts = [];
  for (const m of messages) {
    if (!m || (m.role !== 'system' && m.role !== 'developer')) continue;
    const parsed = extractMessageContent(m.content);
    if (parsed.textParts.length) systemParts.push(parsed.textParts.join('\n'));
  }
  const systemText = systemParts.join('\n');
  let cwd = null;
  const lineMatch = systemText.match(/(?:Primary\s+)?working directory:\s*([^\r\n]+)/i);
  if (lineMatch) {
    let value = lineMatch[1].trim().replace(/^[`"'“”]+|[`"'“”]+$/g, '').trim();
    if (value) cwd = value;
  }
  if (!cwd) {
    const pathMatch = systemText.match(/(\/[^\s`"'<>]*\/sessions\/mvs_[A-Za-z0-9_-]+\/workspace)/);
    if (pathMatch) cwd = pathMatch[1];
  }
  let sessionId = null;
  const sysSid = systemText.match(/\/sessions\/(mvs_[A-Za-z0-9_-]+)/) || systemText.match(/\b(mvs_[A-Za-z0-9_-]{8,})\b/);
  if (sysSid) sessionId = sysSid[1];
  if (!sessionId) {
    for (const m of messages) {
      const txt = messageTextForPrompt(m);
      const mSid = txt.match(/sessionId:\s*(mvs_[A-Za-z0-9_-]+)/) || txt.match(/\/sessions\/(mvs_[A-Za-z0-9_-]+)\//);
      if (mSid) { sessionId = mSid[1]; break; }
    }
  }
  const sysHash = sha256(systemText);
  const sig = sha256(systemText.slice(0, 200)).slice(0, 8);
  const key = cwd ? `${sessionId || 'sess'}:${cwd}:${sig}` : `aux:${sysHash.slice(0, 16)}`;
  return { systemText, cwd, sessionId, key, aux: !cwd };
}

function resolveWorkspaceDir(cwd) {
  try {
    const resolved = fs.realpathSync(cwd);
    if (!fs.statSync(resolved).isDirectory()) throw new Error('not a directory');
    return resolved;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const resolved = path.resolve(cwd);
      const allowedRoot = path.join(HOME, '.minimax');
      if (path.basename(resolved) === 'workspace' && (resolved === allowedRoot || resolved.startsWith(allowedRoot + path.sep))) {
        try {
          fs.mkdirSync(resolved, { recursive: true });
          return fs.realpathSync(resolved);
        } catch (mkdirErr) {
          throw new HttpError(400, `Workspace directory cannot be created: ${cwd} (${mkdirErr.message})`, 'invalid_workspace');
        }
      }
    }
    throw new HttpError(400, `Workspace directory is not accessible: ${cwd} (${err.message})`, 'invalid_workspace');
  }
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const sessions = parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {};
    return { version: 1, sessions };
  } catch (err) {
    if (err && err.code !== 'ENOENT') log('state_load_error', { error: sliceError(err) });
    return { version: 1, sessions: {} };
  }
}

const state = loadState();
const sessions = new Map();
const sessionsByAcpId = new Map();
const activeToolCalls = new Map();
let lastMcpSeenAt = null;
let sharedAcp = {
  client: null,
  initPromise: null,
  startedAt: 0,
  availableCommands: [],
};

function saveState() {
  try {
    const entries = Object.entries(state.sessions).sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    if (entries.length > 300) state.sessions = Object.fromEntries(entries.slice(0, 300));
    const tmp = `${STATE_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) {
    log('state_save_error', { error: sliceError(err) });
  }
}

function getSession(key, cwd) {
  let session = sessions.get(key);
  if (!session) {
    session = {
      key,
      cwd,
      chain: Promise.resolve(),
      queued: 0,
      client: null,
      acpSessionId: null,
      configOptions: null,
      availableModels: null,
      modelBase: null,
      effort: null,
      currentMode: null,
      explicitMode: null,
      additionalDirectories: [],
      availableCommands: [],
      lastRawUsage: null,
      lastContextUsed: 0,
      lastUsed: Date.now(),
      activePrompt: null,
      activeTurn: null,
      lastPromptPromise: null,
      lastSignature: null,
      lastAnswer: null,
    };
    sessions.set(key, session);
  }
  session.cwd = cwd;
  return session;
}

function enqueue(session, task) {
  session.queued = (session.queued || 0) + 1;
  const run = session.chain.then(() => task(), () => task());
  session.chain = run.then(() => {}, () => {}).finally(() => {
    session.queued = Math.max(0, (session.queued || 1) - 1);
  });
  return run;
}

function saveArtifactImage(data, mimeType) {
  try {
    const ext = String(mimeType || 'image/png').split('/').pop()?.replace(/[^a-z0-9]/gi, '') || 'png';
    const filePath = path.join(ARTIFACTS_DIR, `agy-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`);
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
    return filePath;
  } catch {
    return null;
  }
}

function handleNotification(session, method, params) {
  if (method !== 'session/update') {
    log('acp_notification_other', { key: shortKey(session.key), method });
    return;
  }
  if (params.sessionId && session.acpSessionId && params.sessionId !== session.acpSessionId) return;
  const u = params.update || {};
  const emitText = (txt) => {
    if (!txt) return;
    if (session.activeTurn) session.activeTurn.onText(txt);
    else session.activePrompt?.onText(txt);
  };
  switch (u.sessionUpdate) {
    case 'agent_message_chunk':
      if (u.content && u.content.type === 'text' && typeof u.content.text === 'string') {
        emitText(u.content.text);
      } else if (u.content && u.content.type === 'image' && typeof u.content.data === 'string') {
        const saved = saveArtifactImage(u.content.data, u.content.mimeType);
        emitText(saved ? `\n![Antigravity Image](file://${saved})\n` : '\n[Antigravity emitted an image]\n');
      } else if (u.content && u.content.type === 'resource_link' && u.content.uri) {
        emitText(`\n[${u.content.name || u.content.uri}](${u.content.uri})\n`);
      } else if (u.content && u.content.type === 'resource' && u.content.resource) {
        const r = u.content.resource;
        if (typeof r.text === 'string' && r.text) emitText(`\n${r.text}\n`);
        else if (r.uri) emitText(`\n[${r.uri}](${r.uri})\n`);
      } else {
        log('agent_chunk_other', { key: shortKey(session.key), contentType: u.content?.type || null });
      }
      break;
    case 'agent_thought_chunk':
      if (u.content && u.content.type === 'text' && typeof u.content.text === 'string') {
        if (session.activeTurn) session.activeTurn.onThought(u.content.text);
        else session.activePrompt?.onThought(u.content.text);
      }
      break;
    case 'tool_call':
      log('tool_call', {
        key: shortKey(session.key),
        toolCallId: u.toolCallId || null,
        name: u.name || null,
        title: u.title || null,
        kind: u.kind || null,
        status: u.status || null,
        locations: Array.isArray(u.locations) ? u.locations.length : 0,
      });
      if (session.activeTurn) session.activeTurn.onToolCall(u);
      break;
    case 'tool_call_update':
      if (u.status === 'completed' || u.status === 'failed') {
        log('tool_call_update', { key: shortKey(session.key), toolCallId: u.toolCallId || null, status: u.status });
      }
      if (session.activeTurn) session.activeTurn.onToolCallUpdate(u);
      break;
    case 'plan':
      if (session.activeTurn && Array.isArray(u.entries)) {
        session.activeTurn.onPlan(u.entries);
      }
      break;
    case 'usage_update':
      if (Number.isFinite(Number(u.used)) && Number(u.used) > 0) {
        session.lastContextUsed = Math.floor(Number(u.used));
      }
      if (u._meta?.antigravity?.turnUsage) {
        session.lastRawUsage = u._meta.antigravity.turnUsage;
      }
      session.activeTurn?.onUsageUpdate(u);
      break;
    case 'config_option_update':
      if (Array.isArray(u.configOptions)) {
        session.configOptions = u.configOptions;
        const m = getConfigOption(session.configOptions, 'model');
        if (m?.currentValue) session.modelBase = m.currentValue;
        const t = getConfigOption(session.configOptions, 'thought_level');
        if (t?.currentValue) session.effort = t.currentValue;
        const modeOpt = getConfigOption(session.configOptions, 'mode');
        if (modeOpt?.currentValue) session.currentMode = modeOpt.currentValue;
      }
      break;
    case 'current_mode_update':
      session.currentMode = u.currentModeId ?? u.currentMode ?? session.currentMode;
      break;
    case 'available_commands_update':
      if (Array.isArray(u.availableCommands)) {
        session.availableCommands = u.availableCommands;
        if (u.availableCommands.length > sharedAcp.availableCommands.length) {
          sharedAcp.availableCommands = u.availableCommands;
        }
      }
      break;
    case 'session_info_update':
      log('session_info_update', { key: shortKey(session.key), title: u.title || null });
      break;
    default:
      log('session_update_other', { key: shortKey(session.key), kind: u.sessionUpdate || null });
  }
}

async function ensureSharedAcpClient() {
  if (sharedAcp.client && !sharedAcp.client.exited) return sharedAcp.client;
  if (sharedAcp.initPromise) return sharedAcp.initPromise;
  sharedAcp.initPromise = (async () => {
    if (sharedAcp.client) {
      try { await sharedAcp.client.close(); } catch {}
      sharedAcp.client = null;
    }
    const client = new AcpClient({
      agyBin: AGY_BIN,
      cwd: AUX_CWD,
      permissionPolicy: PERMISSION_POLICY,
      label: 'shared-acp',
      log,
    });
    client.on('notification', (method, params) => {
      const sid = params?.sessionId;
      if (sid) {
        const target = sessionsByAcpId.get(sid);
        if (target) {
          handleNotification(target, method, params);
          return;
        }
      }
      const u = params?.update;
      if (u?.sessionUpdate === 'available_commands_update' && Array.isArray(u.availableCommands)) {
        sharedAcp.availableCommands = u.availableCommands;
      }
    });
    client.on('exit', () => {
      if (sharedAcp.client === client) {
        sharedAcp.client = null;
        sharedAcp.startedAt = 0;
        for (const s of sessions.values()) {
          if (s.client === client) {
            if (s.acpSessionId) sessionsByAcpId.delete(s.acpSessionId);
            s.client = null;
            s.acpSessionId = null;
          }
        }
      }
    });
    const t0 = Date.now();
    client.start();
    await client.initialize();
    // Warm up the Antigravity server inside the shared process once so every real session opens in ~10ms.
    try {
      const warm = await client.newSession(AUX_CWD);
      if (warm?.sessionId) await client.closeSession(warm.sessionId);
    } catch {}
    sharedAcp.client = client;
    sharedAcp.startedAt = Date.now();
    log('shared_acp_ready', { ms: Date.now() - t0 });
    return client;
  })();
  try {
    return await sharedAcp.initPromise;
  } finally {
    sharedAcp.initPromise = null;
  }
}

async function openAcpSession(session) {
  const client = session.client;
  let loaded = null;
  const record = state.sessions[session.key];
  const extraDirs = session.additionalDirectories.length
    ? session.additionalDirectories
    : (Array.isArray(record?.additionalDirectories) ? record.additionalDirectories : []);
  session.additionalDirectories = [...extraDirs];
  if (record && record.cwd === session.cwd && record.acpSessionId) {
    try {
      const res = await client.loadSession(record.acpSessionId, session.cwd, { additionalDirectories: extraDirs });
      loaded = res;
      session.acpSessionId = record.acpSessionId;
      sessionsByAcpId.set(session.acpSessionId, session);
      log('acp_session_loaded', {
        key: shortKey(session.key),
        sessionId: record.acpSessionId,
        cwd: session.cwd,
        models: Array.isArray(res?.models?.availableModels) ? res.models.availableModels.length : null,
      });
    } catch (err) {
      log('acp_session_load_failed', { key: shortKey(session.key), sessionId: record.acpSessionId, error: sliceError(err) });
      if (client.exited) throw err;
    }
  }
  if (!session.acpSessionId) {
    const res = await client.newSession(session.cwd, { additionalDirectories: extraDirs });
    session.acpSessionId = res.sessionId;
    sessionsByAcpId.set(session.acpSessionId, session);
    loaded = res;
    session.lastSignature = null;
    session.lastAnswer = null;
    log('acp_session_created', {
      key: shortKey(session.key),
      sessionId: session.acpSessionId,
      cwd: session.cwd,
      additionalDirectories: extraDirs.length || undefined,
      models: Array.isArray(res?.models?.availableModels) ? res.models.availableModels.length : null,
    });
  }
  session.configOptions = Array.isArray(loaded?.configOptions) ? loaded.configOptions : null;
  session.availableModels = Array.isArray(loaded?.models?.availableModels) ? loaded.models.availableModels : session.availableModels;
  const modelOpt = getConfigOption(session.configOptions, 'model');
  session.modelBase = modelOpt?.currentValue ?? null;
  const thoughtOpt = getConfigOption(session.configOptions, 'thought_level');
  session.effort = thoughtOpt?.currentValue ?? null;
  const modeOpt = getConfigOption(session.configOptions, 'mode');
  session.currentMode = modeOpt?.currentValue ?? session.currentMode;
  const prev = state.sessions[session.key];
  if (!prev || prev.acpSessionId !== session.acpSessionId || prev.cwd !== session.cwd) {
    state.sessions[session.key] = {
      ...(prev || {}),
      acpSessionId: session.acpSessionId,
      cwd: session.cwd,
      additionalDirectories: extraDirs,
      updatedAt: Date.now(),
    };
    saveState();
  }
}

async function ensureReady(session, spec) {
  if (session.client && !session.client.exited) {
    if (!session.acpSessionId) await openAcpSession(session);
    return;
  }
  if (session.acpSessionId) {
    sessionsByAcpId.delete(session.acpSessionId);
  }
  session.acpSessionId = null;
  session.configOptions = null;
  session.modelBase = null;
  session.effort = null;
  session.activePrompt = null;

  if (SHARED_DAEMON_ENABLED) {
    session.sharedClient = true;
    session.client = await ensureSharedAcpClient();
    await openAcpSession(session);
    log('acp_client_ready', { key: shortKey(session.key), shared: true, sessionId: session.acpSessionId, modelBase: session.modelBase, effort: session.effort });
    void spec;
    return;
  }

  if (session.client) {
    try { await session.client.close(); } catch {}
    session.client = null;
  }
  const client = new AcpClient({
    agyBin: AGY_BIN,
    cwd: session.cwd,
    permissionPolicy: PERMISSION_POLICY,
    label: `session:${shortKey(session.key)}`,
    log,
  });
  session.sharedClient = false;
  session.client = client;
  client.on('notification', (method, params) => handleNotification(session, method, params));
  client.on('exit', () => {
    if (session.client === client) session.client = null;
  });
  client.start();
  await client.initialize();
  await openAcpSession(session);
  log('acp_client_ready', { key: shortKey(session.key), shared: false, sessionId: session.acpSessionId, modelBase: session.modelBase, effort: session.effort });
  void spec;
}

async function applyModelSelection(session, spec) {
  const client = session.client;
  if (!client || client.exited) throw new AcpError('agy acp is not running', { code: 'ACP_EXITED', method: 'session/set_config_option' });
  let configs = session.configOptions;
  const requestedEffort = spec.requestedEffort ?? null;
  const beforeModel = getConfigOption(configs, 'model')?.currentValue ?? session.modelBase ?? null;
  const beforeEffort = getConfigOption(configs, 'thought_level')?.currentValue ?? session.effort ?? null;
  const currentBase = getConfigOption(configs, 'model')?.currentValue ?? session.modelBase;
  if (currentBase !== spec.id) {
    const res = await client.setConfigOption(session.acpSessionId, 'model', spec.id);
    if (Array.isArray(res?.configOptions)) { configs = res.configOptions; session.configOptions = configs; }
    session.modelBase = spec.id;
  }
  const thoughtOpt = getConfigOption(configs, 'thought_level');
  const allowed = Array.isArray(thoughtOpt?.options)
    ? thoughtOpt.options.map((o) => o && (o.value ?? o.id ?? o)).filter((v) => typeof v === 'string' && v)
    : [];
  let appliedEffort = null;
  let effortNote = null;
  if (thoughtOpt && allowed.length) {
    let desired = null;
    if (requestedEffort && allowed.includes(requestedEffort)) {
      desired = requestedEffort;
    } else if (requestedEffort) {
      effortNote = 'unsupported_requested_effort';
      log('effort_unsupported', {
        key: shortKey(session.key),
        model: spec.id,
        requestedEffort,
        allowed,
        fallback: spec.defaultEffort && allowed.includes(spec.defaultEffort) ? spec.defaultEffort : null,
      });
    }
    if (!desired) {
      if (spec.defaultEffort && allowed.includes(spec.defaultEffort)) desired = spec.defaultEffort;
      else if (allowed.includes(thoughtOpt.currentValue)) desired = thoughtOpt.currentValue;
      else if (allowed.includes('high')) desired = 'high';
      else desired = allowed[Math.floor(allowed.length / 2)];
    }
    if (thoughtOpt.currentValue !== desired) {
      const res = await client.setConfigOption(session.acpSessionId, 'thought_level', desired);
      if (Array.isArray(res?.configOptions)) { configs = res.configOptions; session.configOptions = configs; }
    }
    const t = getConfigOption(configs, 'thought_level');
    appliedEffort = t?.currentValue ?? desired;
    session.effort = appliedEffort;
  } else {
    // Models such as gemini-pro-orchestrator expose no thought_level in agy; any
    // reasoning_effort from the caller is ignored instead of failing the request.
    session.effort = null;
    appliedEffort = null;
    if (requestedEffort) {
      effortNote = spec.efforts.length ? 'thought_level_option_missing' : 'no_thought_level_ignored';
      log(spec.efforts.length ? 'effort_option_missing' : 'effort_ignored', {
        key: shortKey(session.key),
        model: spec.id,
        requestedEffort,
        reason: effortNote,
      });
    }
  }
  const desiredMode = spec.desiredMode || session.explicitMode || MODE_OVERRIDE || 'default';
  if (desiredMode) {
    const modeOpt = getConfigOption(configs, 'mode');
    const modeAllowed = Array.isArray(modeOpt?.options) ? modeOpt.options.map((o) => o && o.value).filter(Boolean) : [];
    if (modeOpt && modeOpt.currentValue !== desiredMode && modeAllowed.includes(desiredMode)) {
      const res = await client.setConfigOption(session.acpSessionId, 'mode', desiredMode);
      if (Array.isArray(res?.configOptions)) { configs = res.configOptions; session.configOptions = configs; }
      session.currentMode = desiredMode;
    }
  }
  session.configOptions = configs;
  spec.effort = appliedEffort;
  const record = state.sessions[session.key];
  if (record) {
    record.model = spec.id;
    record.effort = appliedEffort;
    record.updatedAt = Date.now();
  }
  log('config_applied', {
    key: shortKey(session.key),
    sessionId: session.acpSessionId,
    requested: spec.id,
    requestedEffort,
    supportedEfforts: spec.efforts,
    effortApplied: appliedEffort,
    effortNote,
    before: { model: beforeModel, effort: beforeEffort },
    after: {
      model: getConfigOption(session.configOptions, 'model')?.currentValue ?? session.modelBase ?? null,
      effort: getConfigOption(session.configOptions, 'thought_level')?.currentValue ?? session.effort ?? null,
    },
  });
}

function buildPromptBlocks(promptInfo) {
  let text = promptInfo.text || '';
  const extra = [];
  const blocks = [];
  for (const img of promptInfo.images || []) {
    if (img.data) blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType || 'image/png' });
    else if (img.url) extra.push(`[image URL: ${img.url}]`);
  }
  for (const aud of promptInfo.audios || []) {
    if (aud.data) blocks.push({ type: 'audio', data: aud.data, mimeType: aud.mimeType || 'audio/wav' });
  }
  for (const r of promptInfo.resources || []) {
    if (r.blob) {
      blocks.push({
        type: 'resource',
        resource: { uri: `attachment://${encodeURIComponent(r.name)}`, mimeType: r.mimeType, blob: r.blob },
      });
    } else if (r.text) {
      blocks.push({
        type: 'resource',
        resource: { uri: `attachment://${encodeURIComponent(r.name)}`, mimeType: r.mimeType, text: r.text },
      });
    } else if (r.uri) {
      blocks.push({ type: 'resource_link', uri: r.uri, name: r.name, mimeType: r.mimeType });
    }
  }
  if (extra.length) text = [text, ...extra].filter(Boolean).join('\n');
  if (text) blocks.unshift({ type: 'text', text });
  if (!blocks.length) blocks.push({ type: 'text', text: '(empty message)' });
  return blocks;
}

function buildAuxPromptBlocks(promptInfo, ctx) {
  const parts = [];
  const sys = String(ctx.systemText || '').trim();
  if (sys && sys.length <= 8000) parts.push(`[Instructions from the calling application]\n${sys}`);
  let text = promptInfo.text || '';
  const extra = [];
  const blocks = [];
  for (const img of promptInfo.images) {
    if (img.data) blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType || 'image/png' });
    else if (img.url) extra.push(`[image URL: ${img.url}]`);
  }
  if (extra.length) text = [text, ...extra].filter(Boolean).join('\n');
  if (text) parts.push(text);
  blocks.unshift({ type: 'text', text: parts.join('\n\n') || '(empty request)' });
  return blocks;
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'Connection': 'keep-alive',
  'X-Accel-Buffering': 'no',
};

function sendJson(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function replayCachedResponse({ res, spec, answer, stream }) {
  const chatId = 'chatcmpl-' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
  const created = Math.floor(Date.now() / 1000);
  if (!stream) {
    sendJson(res, 200, {
      id: chatId,
      object: 'chat.completion',
      created,
      model: spec.id,
      choices: [{ index: 0, message: { role: 'assistant', content: answer.content }, finish_reason: answer.finishReason }],
      usage: answer.usage,
    });
    return;
  }
  res.writeHead(200, SSE_HEADERS);
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const base = { id: chatId, object: 'chat.completion.chunk', created, model: spec.id };
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
  if (answer.content) send({ ...base, choices: [{ index: 0, delta: { content: answer.content }, finish_reason: null }] });
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: answer.finishReason }] });
  if (answer.usage) send({ ...base, choices: [], usage: answer.usage });
  res.write('data: [DONE]\n\n');
  res.end();
}

async function performPromptExchange({ req, res, session, spec, promptBlocks, stream, reqId, signature, isAux }) {
  let finished = false;
  let aborted = false;
  let headersSent = false;
  let cancelTimer = null;
  let textOut = '';
  let thoughtOut = '';
  const chatId = 'chatcmpl-' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
  const created = Math.floor(Date.now() / 1000);
  const t0 = Date.now();
  const baseChunk = () => ({ id: chatId, object: 'chat.completion.chunk', created, model: spec.id });
  const canWrite = () => !res.destroyed && !res.writableEnded;
  function writeSse(obj) {
    if (!canWrite()) return;
    try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {}
  }
  function ensureSse() {
    if (!stream || headersSent || !canWrite()) return;
    headersSent = true;
    res.writeHead(200, SSE_HEADERS);
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    writeSse({ ...baseChunk(), choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
  }
  function triggerCancel(reason) {
    if (aborted || finished) return;
    aborted = true;
    log('prompt_cancel_requested', { reqId, key: shortKey(session.key), sessionId: session.acpSessionId, reason });
    try { session.client?.cancel(session.acpSessionId); } catch (err) { log('prompt_cancel_error', { reqId, error: sliceError(err) }); }
    if (!cancelTimer) {
      cancelTimer = setTimeout(() => {
        if (finished) return;
        log('prompt_cancel_watchdog', { reqId, key: shortKey(session.key), sessionId: session.acpSessionId, graceMs: CANCEL_GRACE_MS });
        try { session.client?.close(); } catch {}
      }, CANCEL_GRACE_MS);
      if (typeof cancelTimer.unref === 'function') cancelTimer.unref();
    }
  }
  function onClose() {
    if (finished || res.writableEnded) return;
    triggerCancel('client_disconnected');
  }
  res.on('close', onClose);
  req.on('aborted', onClose);
  let handler = null;
  try {
    if (req.aborted || res.destroyed) { aborted = true; return; }
    handler = {
      onText(text) {
        textOut += text;
        if (!stream || aborted || !canWrite()) return;
        ensureSse();
        writeSse({ ...baseChunk(), choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
      },
      onThought(text) {
        thoughtOut += text;
        if (!stream || aborted || !EMIT_REASONING || !canWrite()) return;
        ensureSse();
        writeSse({ ...baseChunk(), choices: [{ index: 0, delta: { reasoning_content: text }, finish_reason: null }] });
      },
    };
    session.activePrompt = handler;
    log('prompt_started', {
      reqId,
      key: shortKey(session.key),
      sessionId: session.acpSessionId,
      model: spec.id,
      effort: spec.effort ?? null,
      requestedEffort: spec.requestedEffort ?? null,
      stream,
      isAux,
      textLen: promptBlocks[0]?.type === 'text' ? promptBlocks[0].text.length : 0,
      images: promptBlocks.filter((b) => b.type === 'image').length,
    });
    let result;
    try {
      result = await session.client.prompt(session.acpSessionId, promptBlocks, { timeoutMs: PROMPT_TIMEOUT_MS });
    } catch (err) {
      if (err && err.code === 'TIMEOUT') {
        try { session.client.cancel(session.acpSessionId); } catch {}
      }
      throw err;
    }
    if (result?.usage) session.lastRawUsage = result.usage;
    const rawUsage = result?.usage || session.lastRawUsage || null;
    const usage = normalizeUsage(rawUsage);
    const finishReason = mapStopReason(result?.stopReason);
    const ms = Date.now() - t0;
    log('prompt_completed', {
      reqId,
      key: shortKey(session.key),
      sessionId: session.acpSessionId,
      model: spec.id,
      stopReason: result?.stopReason ?? null,
      finishReason,
      ms,
      textLen: textOut.length,
      thoughtLen: thoughtOut.length,
      rawUsage: summarizeUsage(rawUsage),
      aborted,
    });
    if (aborted || req.aborted || res.destroyed) return;
    const outputText = textOut || (finishReason === 'stop' ? '(agy ended the turn without a text reply)' : '');
    if (!isAux) {
      session.lastSignature = signature;
      session.lastAnswer = { content: outputText, usage, finishReason, createdAt: Date.now() };
    }
    if (stream) {
      ensureSse();
      if (!textOut && outputText) {
        writeSse({ ...baseChunk(), choices: [{ index: 0, delta: { content: outputText }, finish_reason: null }] });
      }
      writeSse({ ...baseChunk(), choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
      if (usage) writeSse({ ...baseChunk(), choices: [], usage });
      if (canWrite()) {
        res.write('data: [DONE]\n\n');
        finished = true;
        res.end();
      } else {
        finished = true;
      }
    } else {
      finished = true;
      if (canWrite()) {
        sendJson(res, 200, {
          id: chatId,
          object: 'chat.completion',
          created,
          model: spec.id,
          choices: [{ index: 0, message: { role: 'assistant', content: outputText }, finish_reason: finishReason }],
          usage,
        });
      }
    }
  } catch (err) {
    const wasAborted = aborted || req.aborted || res.destroyed;
    log(wasAborted ? 'prompt_aborted' : 'prompt_error', {
      reqId,
      key: shortKey(session.key),
      sessionId: session.acpSessionId,
      model: spec.id,
      error: sliceError(err),
      ms: Date.now() - t0,
    });
    if (res.destroyed || res.writableEnded) { finished = true; return; }
    if (!headersSent) throw err;
    finished = true;
    try {
      writeSse({ ...baseChunk(), choices: [{ index: 0, delta: {}, finish_reason: 'network_error' }] });
      if (canWrite()) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
    } catch {}
  } finally {
    if (cancelTimer) { clearTimeout(cancelTimer); cancelTimer = null; }
    res.off('close', onClose);
    req.off('aborted', onClose);
    if (session.activePrompt === handler) session.activePrompt = null;
    finished = true;
  }
}

async function processSessionTurn({ req, res, session, spec, promptInfo, stream, signature, reqId, mirrorTools }) {
  if (req.aborted || res.destroyed) return;
  if (session.activeTurn && !session.activeTurn.closed) {
    session.activeTurn.cancel('superseded_by_new_turn');
  }
  if (session.lastPromptPromise) {
    await Promise.race([
      session.lastPromptPromise.catch(() => {}),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
  }
  if (req.aborted || res.destroyed) return;
  if (session.lastSignature === signature && session.lastAnswer && Date.now() - session.lastAnswer.createdAt < REPLAY_WINDOW_MS) {
    log('replaying_cached_answer', { reqId, key: shortKey(session.key), model: spec.id, requestedEffort: spec.requestedEffort ?? null });
    replayCachedResponse({ res, spec, answer: session.lastAnswer, stream });
    return;
  }
  await ensureReady(session, spec);
  await applyModelSelection(session, spec);
  if (req.aborted || res.destroyed) {
    log('queued_request_aborted', { reqId, key: shortKey(session.key) });
    return;
  }
  const promptBlocks = buildPromptBlocks(promptInfo);
  if (!stream) {
    await performPromptExchange({ req, res, session, spec, promptBlocks, stream, reqId, signature, isAux: false });
    session.lastUsed = Date.now();
    return;
  }

  const turn = new ActiveTurn({
    session,
    spec,
    reqId,
    signature,
    mirrorTools,
    emitReasoning: EMIT_REASONING,
    emitThinkingSummary: THINKING_SUMMARY_AS_TEXT,
    cancelGraceMs: CANCEL_GRACE_MS,
    sseHeaders: SSE_HEADERS,
    activeToolCalls,
    normalizeUsage,
    summarizeUsage,
    mapStopReason,
    sliceError,
    shortKey,
    log,
  });
  session.activeTurn = turn;
  log('prompt_started', {
    reqId,
    turnId: turn.turnId,
    key: shortKey(session.key),
    sessionId: session.acpSessionId,
    model: spec.id,
    effort: spec.effort ?? null,
    requestedEffort: spec.requestedEffort ?? null,
    stream: true,
    isAux: false,
    mirrorTools,
    textLen: promptBlocks[0]?.type === 'text' ? promptBlocks[0].text.length : 0,
    images: promptBlocks.filter((b) => b.type === 'image').length,
  });

  const promptPromise = session.client
    .prompt(session.acpSessionId, promptBlocks, { timeoutMs: PROMPT_TIMEOUT_MS })
    .then(
      (result) => {
        turn.completePrompt(result);
      },
      (err) => {
        if (err && err.code === 'TIMEOUT') {
          try { session.client?.cancel(session.acpSessionId); } catch {}
        }
        turn.failPrompt(err);
      },
    )
    .finally(() => {
      if (session.lastPromptPromise === promptPromise) session.lastPromptPromise = null;
    });
  session.lastPromptPromise = promptPromise;

  await turn.attachLeg({ req, res, spec, reqId });
  session.lastUsed = Date.now();
}

let auxPool = {
  client: null,
  chain: Promise.resolve(),
  lastUsed: 0,
  activeTmp: null,
};

async function ensureAuxClient() {
  if (auxPool.client && !auxPool.client.exited) return auxPool.client;
  if (auxPool.client) {
    try { await auxPool.client.close(); } catch {}
    auxPool.client = null;
  }
  const client = new AcpClient({
    agyBin: AGY_BIN,
    cwd: AUX_CWD,
    permissionPolicy: PERMISSION_POLICY,
    label: 'aux:pool',
    log,
  });
  auxPool.client = client;
  client.on('notification', (method, params) => {
    if (auxPool.activeTmp) handleNotification(auxPool.activeTmp, method, params);
  });
  client.on('exit', () => {
    if (auxPool.client === client) auxPool.client = null;
  });
  client.start();
  await client.initialize();
  log('aux_pool_ready', { cwd: AUX_CWD });
  return client;
}

function enqueueAux(task) {
  const run = auxPool.chain.then(() => task(), () => task());
  auxPool.chain = run.then(() => {}, () => {});
  return run;
}

async function tryHandleBridgeControlCommand({ res, session, spec, promptInfo, stream }) {
  const raw = String(promptInfo?.text || '').trim();
  if (!raw.startsWith('/agy-')) return false;
  const [cmd, ...restParts] = raw.split(/\s+/);
  const arg = restParts.join(' ').trim();
  const reply = (content) => {
    replayCachedResponse({ res, spec, stream, answer: { content, finishReason: 'stop', usage: null } });
    return true;
  };

  if (cmd === '/agy-status') {
    const cmds = session.availableCommands?.length ? session.availableCommands : sharedAcp.availableCommands;
    const lines = [
      `**Antigravity (agy) 桥接状态** (\`v${VERSION}\`)`,
      `- **模型**：\`${session.modelBase || spec.id}\` · 推理强度：\`${session.effort || spec.requestedEffort || 'default'}\``,
      `- **执行模式**：\`${session.currentMode || session.explicitMode || MODE_OVERRIDE || 'default'}\``,
      `- **共享守护进程**：${SHARED_DAEMON_ENABLED ? '已启用（极速复用）' : '独立进程模式'}`,
      `- **ACP 会话 ID**：\`${session.acpSessionId || '(尚未创建)'}\``,
      `- **工作目录**：\`${session.cwd}\``,
      session.additionalDirectories?.length ? `- **附加目录**：${session.additionalDirectories.map((d) => `\`${d}\``).join('、')}` : null,
      session.lastContextUsed ? `- **当前上下文占用**：\`${session.lastContextUsed.toLocaleString()} / 1,048,576\`` : null,
      `- **已发现 agy 斜杠命令 / 技能**：\`${cmds.length}\` 个（输入 \`/agy-commands [关键词]\` 查询）`,
    ].filter(Boolean);
    return reply(lines.join('\n'));
  }

  if (cmd === '/agy-mode') {
    const allowed = ['default', 'accept-edits', 'auto', 'plan'];
    if (!allowed.includes(arg)) {
      return reply(`用法：\`/agy-mode <default|accept-edits|auto|plan>\`\n当前模式：\`${session.currentMode || session.explicitMode || 'default'}\``);
    }
    session.explicitMode = arg;
    if (session.client && !session.client.exited && session.acpSessionId) {
      await session.client.setConfigOption(session.acpSessionId, 'mode', arg);
      session.currentMode = arg;
    }
    return reply(`已将当前会话的 \`agy\` 执行模式切换为 \`${arg}\`。`);
  }

  if (cmd === '/agy-commands') {
    if (!sharedAcp.availableCommands.length && SHARED_DAEMON_ENABLED) {
      try { await ensureReady(session, spec); } catch {}
    }
    const cmds = session.availableCommands?.length ? session.availableCommands : sharedAcp.availableCommands;
    const kw = arg.toLowerCase();
    const matched = kw
      ? cmds.filter((c) => `${c.name} ${c.description || ''}`.toLowerCase().includes(kw))
      : cmds;
    const preview = matched.slice(0, 40).map((c) => `- \`/${c.name}\`${c.description ? ` — ${c.description.slice(0, 72)}` : ''}`);
    const header = kw
      ? `匹配 \`${arg}\` 的 \`agy\` 命令/技能（${matched.length} 个）：`
      : `当前 \`agy\` 可用命令与技能（共 ${cmds.length} 个，显示前 ${preview.length} 个，可用 \`/agy-commands 关键词\` 过滤）：`;
    return reply([header, ...preview].join('\n'));
  }

  if (cmd === '/agy-add-dir') {
    if (!arg) return reply('用法：`/agy-add-dir /绝对路径`');
    const resolved = resolveWorkspaceDir(arg);
    if (!session.additionalDirectories.includes(resolved)) {
      session.additionalDirectories.push(resolved);
      // Re-open/reload session so agy picks up additionalDirectories immediately
      if (session.client && !session.client.exited && session.acpSessionId) {
        try {
          await session.client.loadSession(session.acpSessionId, session.cwd, {
            additionalDirectories: session.additionalDirectories,
          });
        } catch {}
      }
      if (state.sessions[session.key]) {
        state.sessions[session.key].additionalDirectories = [...session.additionalDirectories];
        saveState();
      }
    }
    return reply(`已为当前 \`agy\` 会话添加工作目录：\`${resolved}\``);
  }

  return false;
}

async function handleAuxChat({ req, res, spec, promptInfo, ctx, stream, reqId }) {
  if (req.aborted || res.destroyed) return;
  const effectiveSpec =
    AUX_FAST_ENABLED && MODEL_SPECS.has(AUX_FAST_MODEL) && (spec.requestedEffort === 'low' || !spec.requestedEffort)
      ? { ...MODEL_SPECS.get(AUX_FAST_MODEL), requestedEffort: 'low', effort: null }
      : spec;
  const client = SHARED_DAEMON_ENABLED ? await ensureSharedAcpClient() : await ensureAuxClient();
  if (req.aborted || res.destroyed) return;
  const tmp = {
    key: `aux:${reqId}`,
    cwd: AUX_CWD,
    client,
    acpSessionId: null,
    configOptions: null,
    availableModels: null,
    modelBase: null,
    effort: null,
    currentMode: null,
    explicitMode: null,
    additionalDirectories: [],
    availableCommands: [],
    lastRawUsage: null,
    lastContextUsed: 0,
    activePrompt: null,
    lastSignature: null,
    lastAnswer: null,
  };
  if (!SHARED_DAEMON_ENABLED) auxPool.activeTmp = tmp;
  try {
    const created = await client.newSession(AUX_CWD);
    tmp.acpSessionId = created.sessionId;
    if (SHARED_DAEMON_ENABLED) sessionsByAcpId.set(tmp.acpSessionId, tmp);
    tmp.configOptions = Array.isArray(created?.configOptions) ? created.configOptions : null;
    tmp.availableModels = Array.isArray(created?.models?.availableModels) ? created.models.availableModels : null;
    const modelOpt = getConfigOption(tmp.configOptions, 'model');
    tmp.modelBase = modelOpt?.currentValue ?? null;
    const thoughtOpt = getConfigOption(tmp.configOptions, 'thought_level');
    tmp.effort = thoughtOpt?.currentValue ?? null;
    await applyModelSelection(tmp, effectiveSpec);
    const promptBlocks = buildAuxPromptBlocks(promptInfo, ctx);
    log('aux_request', {
      reqId,
      model: effectiveSpec.id,
      requestedModel: spec.id,
      effort: effectiveSpec.effort ?? null,
      requestedEffort: effectiveSpec.requestedEffort ?? null,
      stream,
      shared: SHARED_DAEMON_ENABLED,
      systemLen: ctx.systemText.length,
      systemHead: ctx.systemText.slice(0, 200).replace(/\s+/g, ' '),
      userLen: (promptInfo.text || '').length,
    });
    await performPromptExchange({ req, res, session: tmp, spec: effectiveSpec, promptBlocks, stream, reqId, signature: null, isAux: true });
    auxPool.lastUsed = Date.now();
  } finally {
    if (tmp.acpSessionId) {
      sessionsByAcpId.delete(tmp.acpSessionId);
      await client.closeSession(tmp.acpSessionId);
    }
    if (!SHARED_DAEMON_ENABLED && auxPool.activeTmp === tmp) auxPool.activeTmp = null;
  }
}

function checkAuth(req) {
  const header = String(req.headers.authorization || '');
  return header === `Bearer ${API_KEY}` || header === API_KEY;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        done = true;
        reject(new HttpError(413, 'Request body too large', 'body_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new HttpError(400, `Invalid JSON body: ${err.message}`, 'invalid_json'));
      }
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
    req.on('aborted', () => {
      if (done) return;
      done = true;
      reject(new HttpError(499, 'Client closed request', 'client_aborted'));
    });
  });
}

async function handleChat(req, res, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request body must be a JSON object', 'invalid_body');
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) throw new HttpError(400, 'messages must be a non-empty array', 'invalid_messages');
  const { spec: baseSpec, legacyEffort } = resolveModelSpec(body.model);
  if (!baseSpec) {
    throw new HttpError(400, `Unsupported model: ${body.model || '(missing)'}. Available: ${MODELS.map((m) => m.id).join(', ')}`, 'model_not_found');
  }
  const effortInfo = extractReasoningEffort(body);
  const requestedEffort = effortInfo.value ?? legacyEffort ?? null;
  const isMiniMaxPlanMode = Array.isArray(body.tools) && body.tools.some((t) => (t?.function?.name || t?.name) === 'ExitPlanMode');
  // Request-local copy: applyModelSelection stores the agy-confirmed effort on it.
  const spec = { ...baseSpec, requestedEffort, effort: null, desiredMode: isMiniMaxPlanMode ? 'plan' : null };
  const stream = body.stream === true;
  const ctx = parseSessionContext(messages, body);
  const continuationIds = !ctx.aux && stream ? findContinuationToolCallIds(messages) : null;
  const promptInfo = extractLatestUserPrompt(messages);
  if (!promptInfo && !continuationIds) throw new HttpError(400, 'No user message with text or image content found', 'no_user_message');
  const reqId = crypto.randomUUID().slice(0, 8);
  const mirrorTools = sessionSupportsAgyMcpTools(ctx, body, { mirrorEnabled: TOOL_MIRROR_ENABLED });
  const signature = sha256(JSON.stringify({ model: spec.id, effort: requestedEffort, messages })).slice(0, 32);
  const roleCounts = {};
  for (const m of messages) roleCounts[m?.role || 'unknown'] = (roleCounts[m?.role || 'unknown'] || 0) + 1;
  log('chat_request', {
    reqId,
    model: spec.id,
    rawModel: typeof body.model === 'string' ? body.model.slice(0, 120) : null,
    reasoningEffort: requestedEffort,
    rawReasoningEffort: effortInfo.raw,
    legacyEffort: legacyEffort ?? undefined,
    stream,
    continuation: Boolean(continuationIds),
    mirrorTools,
    messageCount: messages.length,
    roleCounts,
    systemLen: ctx.systemText.length,
    userLen: (promptInfo?.text || '').length,
    images: promptInfo?.images?.length || 0,
    tools: Array.isArray(body.tools) ? body.tools.length : 0,
    maxTokens: body.max_completion_tokens ?? body.max_tokens ?? null,
    cwd: ctx.cwd,
    sessionId: ctx.sessionId,
    aux: ctx.aux,
    key: shortKey(ctx.key),
    systemHeadAux: ctx.aux ? ctx.systemText.slice(0, 200).replace(/\s+/g, ' ') : undefined,
  });
  if (ctx.aux) {
    await handleAuxChat({ req, res, spec, promptInfo, ctx, stream, reqId });
    return;
  }
  const cwd = resolveWorkspaceDir(ctx.cwd);
  const session = getSession(ctx.key, cwd);

  if (continuationIds) {
    const turn = session.activeTurn;
    if (turn && turn.matchesContinuation(continuationIds)) {
      log('turn_continuation_attached', {
        reqId,
        turnId: turn.turnId,
        key: shortKey(session.key),
        toolCallIds: continuationIds,
      });
      try {
        await turn.attachLeg({ req, res, spec, reqId });
      } catch (err) {
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) {
          log('chat_error_after_headers', { reqId, error: sliceError(err) });
          try { res.end(); } catch {}
          return;
        }
        sendJson(res, 500, {
          error: {
            message: err instanceof Error ? err.message : String(err),
            type: 'agy_bridge_error',
            code: err?.code || 'agy_error',
          },
        });
      }
      return;
    }
    log('turn_continuation_stale', {
      reqId,
      key: shortKey(session.key),
      toolCallIds: continuationIds,
      hasActiveTurn: Boolean(turn),
    });
    replayCachedResponse({
      res,
      spec,
      stream,
      answer: {
        content: '上一个 Antigravity 执行会话已结束，请重新发送你的指令。',
        finishReason: 'stop',
        usage: null,
      },
    });
    return;
  }

  if (await tryHandleBridgeControlCommand({ res, session, spec, promptInfo, stream })) {
    return;
  }

  try {
    await enqueue(session, () => processSessionTurn({ req, res, session, spec, promptInfo, stream, signature, reqId, mirrorTools }));
  } catch (err) {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) {
      log('chat_error_after_headers', { reqId, error: sliceError(err) });
      try { res.end(); } catch {}
      return;
    }
    log('chat_error', { reqId, key: shortKey(session.key), model: spec.id, error: sliceError(err) });
    sendJson(res, err instanceof HttpError ? err.status : 500, {
      error: {
        message: err instanceof Error ? err.message : String(err),
        type: err instanceof HttpError ? 'invalid_request_error' : 'agy_bridge_error',
        code: err?.code || 'agy_error',
      },
    });
  }
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  } catch {
    sendJson(res, 400, { error: { message: 'Bad request URL', type: 'invalid_request_error', code: 'bad_url' } });
    return;
  }
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': 'http://127.0.0.1',
        'Access-Control-Allow-Headers': 'authorization, content-type, accept, mcp-session-id, mcp-protocol-version',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      });
      res.end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      let activeTurns = 0;
      for (const s of sessions.values()) {
        if (s.activeTurn && !s.activeTurn.closed) activeTurns += 1;
      }
      sendJson(res, 200, {
        ok: true,
        service: 'mcode-agy-bridge',
        version: VERSION,
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        models: MODELS.length,
        mcpTools: MCP_TOOLS.length,
        toolMirror: TOOL_MIRROR_ENABLED,
        sharedDaemon: SHARED_DAEMON_ENABLED,
        sharedDaemonWarm: Boolean(sharedAcp.client && !sharedAcp.client.exited),
        availableCommands: sharedAcp.availableCommands.length,
        mcpSeen: lastMcpSeenAt !== null,
        activeTurns,
        permissionPolicy: PERMISSION_POLICY,
        agyBin: AGY_BIN,
      });
      return;
    }
    if (url.pathname === '/mcp') {
      if (req.headers.authorization && !checkAuth(req)) {
        sendJson(res, 401, { error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } });
        return;
      }
      await handleMcpRequest(req, res, {
        readBody,
        sendJson,
        activeToolCalls,
        log,
        version: VERSION,
        onMcpSeen: () => { lastMcpSeenAt = Date.now(); },
      });
      return;
    }
    if (url.pathname === '/v1/models' && req.method === 'GET') {
      if (!checkAuth(req)) {
        sendJson(res, 401, { error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } });
        return;
      }
      sendJson(res, 200, {
        object: 'list',
        data: MODELS.map((m) => ({ id: m.id, object: 'model', created: 1700000000, owned_by: 'agy', name: m.name })),
      });
      return;
    }
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      if (!checkAuth(req)) {
        sendJson(res, 401, { error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } });
        return;
      }
      const body = await readBody(req);
      await handleChat(req, res, body);
      return;
    }
    sendJson(res, 404, { error: { message: `Not found: ${req.method} ${url.pathname}`, type: 'invalid_request_error', code: 'not_found' } });
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    const code = err?.code || (err instanceof HttpError ? err.code : 'internal_error');
    log('http_error', { path: url.pathname, method: req.method, status, code, error: sliceError(err) });
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      sendJson(res, status, {
        error: {
          message: err instanceof Error ? err.message : String(err),
          type: err instanceof HttpError ? 'invalid_request_error' : 'agy_bridge_error',
          code,
        },
      });
    } else {
      try { res.end(); } catch {}
    }
  }
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('bridge_stopping', { signal, pid: process.pid });
  clearInterval(idleTimer);
  try { server.close(); } catch {}
  const clients = new Set();
  for (const session of sessions.values()) {
    if (session.client) clients.add(session.client);
  }
  if (sharedAcp.client) clients.add(sharedAcp.client);
  if (auxPool.client) clients.add(auxPool.client);
  await Promise.allSettled([...clients].map((c) => c.close({ timeoutMs: 1500 })));
  log('bridge_stopped', { signal, pid: process.pid });
  try { logStream?.end(); } catch {}
  process.exit(0);
}

function idleSweep() {
  const now = Date.now();
  if (auxPool.client && !auxPool.activeTmp && now - auxPool.lastUsed > IDLE_MS) {
    const auxClient = auxPool.client;
    auxPool.client = null;
    log('aux_pool_idle_close', {});
    auxClient.close().catch(() => {});
  }
  for (const [key, session] of sessions.entries()) {
    if (session.queued > 0 || session.activePrompt || (session.activeTurn && !session.activeTurn.closed)) continue;
    if (now - session.lastUsed <= IDLE_MS) continue;
    sessions.delete(key);
    const client = session.client;
    const acpSid = session.acpSessionId;
    session.client = null;
    session.acpSessionId = null;
    if (acpSid) sessionsByAcpId.delete(acpSid);
    log('session_idle_close', { key: shortKey(key), sessionId: acpSid });
    if (client) {
      if (client === sharedAcp.client) {
        if (acpSid) client.closeSession(acpSid).catch(() => {});
      } else {
        client.close().catch(() => {});
      }
    }
  }
}
const idleTimer = setInterval(idleSweep, 60000);
if (typeof idleTimer.unref === 'function') idleTimer.unref();

process.on('SIGTERM', () => { shutdown('SIGTERM').catch(() => process.exit(0)); });
process.on('SIGINT', () => { shutdown('SIGINT').catch(() => process.exit(0)); });
process.on('uncaughtException', (err) => {
  log('fatal', { error: sliceError(err), stack: String(err?.stack || '').slice(0, 2000) });
  shutdown('uncaughtException').catch(() => process.exit(1));
});
process.on('unhandledRejection', (reason) => {
  log('unhandled_rejection', { error: sliceError(reason), stack: String(reason?.stack || '').slice(0, 2000) });
});

server.on('error', (err) => {
  log('server_error', { error: sliceError(err), host: HOST, port: PORT });
  console.error(`mcode-agy-bridge failed to listen on ${HOST}:${PORT}: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  log('bridge_started', {
    version: VERSION,
    pid: process.pid,
    host: HOST,
    port: PORT,
    agyBin: AGY_BIN,
    models: MODELS.length,
    permissionPolicy: PERMISSION_POLICY,
    emitReasoning: EMIT_REASONING,
    sharedDaemon: SHARED_DAEMON_ENABLED,
    idleMs: IDLE_MS,
    promptTimeoutMs: PROMPT_TIMEOUT_MS,
    modeOverride: MODE_OVERRIDE || null,
  });
  if (SHARED_DAEMON_ENABLED) {
    ensureSharedAcpClient().catch((err) => {
      log('shared_acp_prewarm_error', { error: sliceError(err) });
    });
  }
});
