import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

export class AcpError extends Error {
  constructor(message, { code, data, method } = {}) {
    super(message);
    this.name = 'AcpError';
    if (code !== undefined) this.code = code;
    if (data !== undefined) this.data = data;
    if (method !== undefined) this.method = method;
  }
}

/**
 * Pick an ACP permission option according to policy.
 * Policies: allow_once (default), allow_always, reject_once, reject_always.
 * Allow policies never pick a reject option; reject policies never pick an allow option.
 */
export function pickPermissionOption(options, policy = 'allow_once') {
  const opts = Array.isArray(options) ? options.filter((o) => o && typeof o === 'object') : [];
  if (opts.length === 0) return { option: null, reason: 'no-options' };
  const byKind = (kind) => opts.find((o) => o.kind === kind);
  const looksAllow = (o) => /allow|approve|accept|yes/i.test(`${o.kind || ''} ${o.optionId || ''} ${o.name || ''}`);
  const looksReject = (o) => /reject|deny|decline|no\b/i.test(`${o.kind || ''} ${o.optionId || ''} ${o.name || ''}`);
  const allowOption = () => byKind('allow_once') || byKind('allow_always') || opts.find(looksAllow) || null;
  const rejectOption = () => byKind('reject_once') || byKind('reject_always') || opts.find(looksReject) || null;

  let option = null;
  switch (policy) {
    case 'allow_always':
      option = byKind('allow_always') || allowOption();
      break;
    case 'reject_once':
      option = byKind('reject_once') || byKind('reject_always') || rejectOption();
      break;
    case 'reject_always':
      option = byKind('reject_always') || rejectOption();
      break;
    case 'allow_once':
    default:
      option = byKind('allow_once') || byKind('allow_always') || allowOption();
      break;
  }
  if (!option) return { option: null, reason: 'no-matching-option' };
  return { option, reason: option.kind || 'matched' };
}

export class AcpClient extends EventEmitter {
  constructor({ agyBin, cwd, env = {}, log = () => {}, permissionPolicy = 'allow_once', label = 'agy-acp' }) {
    super();
    this.agyBin = agyBin;
    this.cwd = cwd;
    this.env = env;
    this.log = log;
    this.permissionPolicy = permissionPolicy;
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
    this.proc = null;
    this.rl = null;
    this.exited = false;
    this.exitInfo = null;
    this.agentInfo = null;
    this.sessionId = null;
  }

  start() {
    if (this.proc) throw new Error('AcpClient already started');
    const childEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...this.env };
    const proc = spawn(this.agyBin, ['acp'], {
      cwd: this.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;

    proc.on('error', (err) => {
      const message = String(err?.message || err);
      this.log('acp_spawn_error', { label: this.label, error: message });
      this.exited = true;
      this.exitInfo = { error: message };
      this._failPending(new AcpError(`Failed to start agy acp: ${message}`, { code: 'ACP_SPAWN_FAILED' }));
      this.emit('exit', null, null, err);
    });
    proc.on('exit', (code, signal) => {
      this.exited = true;
      if (!this.exitInfo) this.exitInfo = { code, signal };
      this.log('acp_exit', { label: this.label, code, signal, sessionId: this.sessionId });
      this._failPending(new AcpError(`agy acp exited (code=${code}, signal=${signal})`, { code: 'ACP_EXITED' }));
      this.emit('exit', code, signal);
    });
    proc.stdin.on('error', (err) => {
      this.log('acp_stdin_error', { label: this.label, error: String(err?.message || err) });
    });
    proc.stderr.on('data', (buf) => {
      for (const line of String(buf).split('\n')) {
        const text = line.trim();
        if (text) this.log('acp_stderr', { label: this.label, text: text.slice(0, 2000) });
      }
    });
    this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this._handleLine(line));
  }

  _handleLine(line) {
    const text = String(line || '').trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      this.log('acp_nonjson_stdout', { label: this.label, text: text.slice(0, 1000) });
      return;
    }
    this._handleMessage(msg);
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && msg.method) {
      this._handleAgentRequest(msg).catch((err) => {
        this.log('acp_agent_request_error', { label: this.label, method: msg.method, error: String(err?.message || err) });
      });
      return;
    }
    if (hasId && !msg.method) {
      const pending = this.pending.get(msg.id);
      if (!pending) {
        this.log('acp_unmatched_response', { label: this.label, id: msg.id });
        return;
      }
      this.pending.delete(msg.id);
      if (msg.error) {
        const e = msg.error;
        pending.reject(new AcpError(e.message || `ACP error for ${pending.method}`, { code: e.code, data: e.data, method: pending.method }));
      } else {
        pending.resolve(msg.result === undefined ? {} : msg.result);
      }
      return;
    }
    if (msg.method) this.emit('notification', msg.method, msg.params || {});
  }

  async _handleAgentRequest(msg) {
    const method = msg.method;
    const params = msg.params || {};
    if (method === 'session/request_permission') {
      const options = Array.isArray(params.options) ? params.options : [];
      const { option, reason } = pickPermissionOption(options, this.permissionPolicy);
      const toolCall = params.toolCall || {};
      this.log('permission_request', {
        label: this.label,
        sessionId: params.sessionId || null,
        policy: this.permissionPolicy,
        picked: option ? { optionId: option.optionId, kind: option.kind, name: option.name } : null,
        reason,
        tool: {
          name: toolCall.name || toolCall.title || null,
          kind: toolCall.kind || null,
          title: toolCall.title || null,
        },
        optionCount: options.length,
      });
      const result = option
        ? { outcome: { outcome: 'selected', optionId: option.optionId } }
        : { outcome: { outcome: 'cancelled' } };
      this._write({ jsonrpc: '2.0', id: msg.id, result });
      return;
    }
    this.log('agent_request_unsupported', { label: this.label, method });
    this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } });
  }

  _write(obj) {
    if (this.exited || !this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      this.log('acp_write_dropped', { label: this.label, method: obj?.method || null });
      return false;
    }
    try {
      this.proc.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch (err) {
      this.log('acp_write_error', { label: this.label, error: String(err?.message || err) });
      return false;
    }
  }

  request(method, params, { timeoutMs = 0 } = {}) {
    if (this.exited) {
      return Promise.reject(new AcpError(`agy acp is not running (${this.exitInfo ? JSON.stringify(this.exitInfo) : 'not started'})`, { code: 'ACP_EXITED', method }));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      const finish = (fn) => (value) => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (this.pending.has(id)) this.pending.delete(id);
        fn(value);
      };
      const resolveOnce = finish(resolve);
      const rejectOnce = finish(reject);
      this.pending.set(id, { resolve: resolveOnce, reject: rejectOnce, method });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          reject(new AcpError(`Timeout after ${timeoutMs}ms waiting for ${method}`, { code: 'TIMEOUT', method }));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      if (!this._write({ jsonrpc: '2.0', id, method, params })) {
        rejectOnce(new AcpError('Failed to write to agy acp stdin', { code: 'ACP_WRITE_FAILED', method }));
      }
    });
  }

  notify(method, params) {
    return this._write({ jsonrpc: '2.0', method, params });
  }

  async initialize() {
    const result = await this.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'mcode-agy-bridge', version: '1.0.0' },
      },
      { timeoutMs: 30000 },
    );
    this.agentInfo = result?.agentInfo || null;
    return result;
  }

  async newSession(cwd, { additionalDirectories = [], mcpServers = [] } = {}) {
    const params = { cwd, mcpServers };
    if (Array.isArray(additionalDirectories) && additionalDirectories.length > 0) {
      params.additionalDirectories = additionalDirectories;
    }
    const result = await this.request('session/new', params, { timeoutMs: 60000 });
    this.sessionId = result.sessionId;
    return result;
  }

  async loadSession(sessionId, cwd, { additionalDirectories = [], mcpServers = [] } = {}) {
    const params = { sessionId, cwd, mcpServers };
    if (Array.isArray(additionalDirectories) && additionalDirectories.length > 0) {
      params.additionalDirectories = additionalDirectories;
    }
    const result = await this.request('session/load', params, { timeoutMs: 60000 });
    this.sessionId = sessionId;
    return result;
  }

  async closeSession(sessionId) {
    if (!sessionId) return;
    try {
      await this.request('session/close', { sessionId }, { timeoutMs: 5000 });
    } catch {}
  }

  setConfigOption(sessionId, configId, value) {
    return this.request('session/set_config_option', { sessionId, configId, value }, { timeoutMs: 30000 });
  }

  prompt(sessionId, prompt, { timeoutMs = 0 } = {}) {
    return this.request('session/prompt', { sessionId, prompt }, { timeoutMs });
  }

  cancel(sessionId) {
    if (sessionId) this.notify('session/cancel', { sessionId });
  }

  _failPending(err) {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) {
      try { p.reject(err); } catch {}
    }
  }

  async close({ timeoutMs = 2000 } = {}) {
    const proc = this.proc;
    if (!proc || this.exited) return;
    try { this.rl?.close(); } catch {}
    try { proc.stdin?.end(); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(t); resolve(); } };
      const t = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        finish();
      }, timeoutMs);
      if (typeof t.unref === 'function') t.unref();
      proc.once('exit', finish);
      if (this.exited) finish();
    });
  }
}
