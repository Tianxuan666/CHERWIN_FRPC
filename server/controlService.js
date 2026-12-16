'use strict';
/*
 * CHERWIN_FRPC controlService
 * ---------------------------
 * WebUI HTTP API 与 MCP 服务器共用的唯一后端实现。
 * 只暴露白名单内的能力：实例枚举/快照、启停重启、配置读写、日志读取。
 * 不提供任意 shell、任意文件路径读写，也不向 MCP 调用方返回 frp 密钥/token/面板密码。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SH_BIN = fs.existsSync('/system/bin/sh') ? '/system/bin/sh' : 'sh';

const MODDIR = process.env.FRP_MODDIR
  ? path.resolve(process.env.FRP_MODDIR)
  : path.resolve(__dirname, '..');

const CONF_DIR = path.join(MODDIR, 'conf');
const FRPC_CONF_DIR = path.join(CONF_DIR, 'frpc');
const FRPS_CONF_DIR = path.join(CONF_DIR, 'frps');
const TEMPLATES_DIR = path.join(CONF_DIR, 'templates');
const RUN_DIR = path.join(MODDIR, 'run');
const LOG_DIR = path.join(MODDIR, 'log');
const BIN_DIR = path.join(MODDIR, 'bin');
const AUTOSTART_FILE = path.join(CONF_DIR, 'autostart.conf');
const SETTINGS_FILE = path.join(CONF_DIR, 'settings.conf');
const MCP_CONF_FILE = path.join(CONF_DIR, 'mcp.conf');
const FRPCTL = path.join(MODDIR, 'lib', 'frpctl.sh');
const WEBUI_PID_FILE = path.join(RUN_DIR, 'webui.pid');
const WEBUI_LOG = path.join(LOG_DIR, 'webui.log');

const ALL_TOOLS = [
  'list_instances', 'snapshot', 'status', 'get_config', 'get_logs',
  'get_autostart', 'set_autostart',
  'get_proxy_stats', 'list_connections', 'set_proxy_enabled',
  'start', 'stop', 'restart', 'reload',
  'add_config', 'update_config', 'rename_instance', 'delete_config',
  'get_version', 'health', 'verify_config', 'diag', 'backup', 'restore'
];
/* v1.4.1 及更早的默认工具全集（升级时仅当用户配置正好等于该全集才自动补齐新工具，自定义子集保持不变） */
const LEGACY_TOOLS_V141 = [
  'list_instances', 'snapshot', 'status', 'get_config', 'get_logs',
  'start', 'stop', 'restart', 'reload',
  'add_config', 'update_config', 'delete_config'
];
const LEGACY_TOOLS_V142 = [
  'list_instances', 'snapshot', 'status', 'get_config', 'get_logs',
  'get_autostart', 'set_autostart',
  'start', 'stop', 'restart', 'reload',
  'add_config', 'update_config', 'rename_instance', 'delete_config'
];
const DEFAULT_MCP_PORT = 8789;
const DEFAULT_MCP_BIND = '127.0.0.1';
const NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fff]{1,32}$/;
const MAX_CONFIG_BYTES = 128 * 1024;
const MAX_LOG_LINES = 200;
const DEFAULT_LOG_LINES = 80;
const MAX_LOG_BYTES = 32 * 1024;
const REDACTED = '***REDACTED***';
const SENSITIVE_KEY_RE = /^(token|password|passwd|secretkey|httppassword|sk)$/i;

class ControlError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ControlError';
    this.code = code || 'EINVAL';
  }
}

function nowIso() { return new Date().toISOString(); }

function ensureDir(p) {
  try { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); } catch (e) {}
}

function validateType(type) {
  if (type !== 'frpc' && type !== 'frps') {
    throw new ControlError('invalid type: must be "frpc" or "frps"', 'ETYPE');
  }
  return type;
}

function validateName(name) {
  if (typeof name !== 'string' || !name) {
    throw new ControlError('instance name is required', 'ENAME');
  }
  if (name.includes('/') || name.includes('\\') || name.includes('..') || name.startsWith('-')) {
    throw new ControlError('invalid instance name: path separators, ".." and leading "-" are not allowed', 'ENAME');
  }
  if (!NAME_RE.test(name)) {
    throw new ControlError('invalid instance name: only letters, digits, "_", "-" and Chinese characters, 1-32 chars', 'ENAME');
  }
  if (Buffer.byteLength(name, 'utf8') > 96) {
    throw new ControlError('invalid instance name: too long', 'ENAME');
  }
  return name;
}

function confDirFor(type) {
  validateType(type);
  return type === 'frps' ? FRPS_CONF_DIR : FRPC_CONF_DIR;
}

function confPath(type, name) {
  validateType(type);
  validateName(name);
  const dir = confDirFor(type);
  const file = path.join(dir, name + '.toml');
  if (path.dirname(file) !== dir || path.basename(file) !== name + '.toml') {
    throw new ControlError('resolved config path escapes instance directory', 'EPATH');
  }
  const rel = path.relative(CONF_DIR, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ControlError('config path outside module conf directory', 'EPATH');
  }
  return file;
}

function pidPath(id) { return path.join(RUN_DIR, id + '.pid'); }
function logPathForId(id) { return path.join(LOG_DIR, id + '.log'); }

function readPid(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const digits = raw.replace(/[^0-9]/g, '');
    return digits ? parseInt(digits, 10) : 0;
  } catch (e) { return 0; }
}

function pidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function isRunning(type, name) {
  const id = type + '-' + name;
  const pid = readPid(pidPath(id));
  if (!pidAlive(pid)) return { running: false, pid: 0 };
  try {
    const cmdline = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8');
    if (cmdline && !cmdline.includes('/' + type)) return { running: false, pid: 0 };
  } catch (e) { /* /proc 不可读时退回 kill -0 结果 */ }
  return { running: true, pid };
}

/* ---------- 轻量 TOML 读取（仅取标量，够用即可） ---------- */
function stripTomlComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') { i++; continue; }
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function tomlGet(text, key) {
  let section = '';
  const lines = String(text || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const sm = line.match(/^\[\[?\s*([^\]]+?)\s*\]\]?$/);
    if (sm) { section = sm[1].trim(); continue; }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    const full = section ? section + '.' + k : k;
    if (full === key) return v.replace(/^["']|["']$/g, '');
  }
  return '';
}

function parseAutostartIds() {
  if (!fs.existsSync(AUTOSTART_FILE)) return null; // null = 默认全部自启
  const ids = new Set();
  const lines = fs.readFileSync(AUTOSTART_FILE, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const parts = raw.trim().split('|');
    if (parts.length < 2) continue;
    const t = parts[0].trim();
    const n = parts[1].trim();
    if (t !== 'frpc' && t !== 'frps') continue;
    if (!NAME_RE.test(n)) continue;
    if (!fs.existsSync(path.join(confDirFor(t), n + '.toml'))) continue;
    ids.add(t + '-' + n);
  }
  return ids;
}

function readdirToml(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.toml'))
      .map((d) => d.name.slice(0, -5))
      .filter((n) => NAME_RE.test(n))
      .sort();
  } catch (e) { return []; }
}

/* ---------- 脱敏 ---------- */
function isSensitiveKey(key) {
  const parts = key.split('.').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  const last = (parts[parts.length - 1] || '').toLowerCase();
  return SENSITIVE_KEY_RE.test(last) || last.endsWith('token') || last.endsWith('password') || last.endsWith('secretkey');
}

function splitLineValue(rawLine) {
  const eq = rawLine.indexOf('=');
  if (eq < 0) return null;
  const left = rawLine.slice(0, eq);
  if (/^\s*#/.test(left)) return null;
  let rest = rawLine.slice(eq + 1);
  let comment = '';
  let quote = '';
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (quote) {
      if (c === '\\' && quote === '"') { i++; continue; }
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#') {
      comment = rest.slice(i);
      rest = rest.slice(0, i);
      break;
    }
  }
  return { left, valueRaw: rest.trim(), comment };
}

function redactToml(text) {
  const out = [];
  let section = '';
  for (const raw of String(text).split(/\r?\n/)) {
    const trimmed = raw.trim();
    const sm = trimmed.match(/^\[\[?\s*([^\]]+?)\s*\]\]?$/);
    if (sm) { section = sm[1].trim(); out.push(raw); continue; }
    if (!trimmed || trimmed.startsWith('#')) { out.push(raw); continue; }
    const parts = splitLineValue(raw.replace(/\r$/, ''));
    if (!parts) { out.push(raw); continue; }
    const key = parts.left.trim();
    const fullKey = section ? section + '.' + key : key;
    if (!isSensitiveKey(fullKey)) { out.push(raw); continue; }
    const eqIdx = raw.indexOf('=');
    const left = raw.slice(0, eqIdx + 1);
    const sepMatch = raw.slice(eqIdx + 1).match(/^\s*/);
    const sep = sepMatch ? sepMatch[0] : ' ';
    out.push(left + sep + '"' + REDACTED + '"' + (parts.comment ? ' ' + parts.comment : ''));
  }
  return out.join('\n');
}

/* 把 new content 中值为 REDACTED 的敏感行，按顺序用 old content 里的原始值还原 */
function restoreRedactedValues(oldText, newText) {
  const oldValues = new Map();
  {
    let section = '';
    for (const raw of String(oldText).split(/\r?\n/)) {
      const trimmed = raw.trim();
      const sm = trimmed.match(/^\[\[?\s*([^\]]+?)\s*\]\]?$/);
      if (sm) { section = sm[1].trim(); continue; }
      if (!trimmed || trimmed.startsWith('#')) continue;
      const parts = splitLineValue(raw.replace(/\r$/, ''));
      if (!parts) continue;
      const key = parts.left.trim();
      if (!isSensitiveKey(section ? section + '.' + key : key)) continue;
      const mapKey = (section || '') + '|' + key;
      if (!oldValues.has(mapKey)) oldValues.set(mapKey, []);
      oldValues.get(mapKey).push(parts.valueRaw);
    }
  }
  let section = '';
  const out = [];
  for (const raw of String(newText).split(/\r?\n/)) {
    const trimmed = raw.trim();
    const sm = trimmed.match(/^\[\[?\s*([^\]]+?)\s*\]\]?$/);
    if (sm) { section = sm[1].trim(); out.push(raw); continue; }
    if (!trimmed || trimmed.startsWith('#')) { out.push(raw); continue; }
    const parts = splitLineValue(raw.replace(/\r$/, ''));
    if (!parts) { out.push(raw); continue; }
    const key = parts.left.trim();
    if (!isSensitiveKey(section ? section + '.' + key : key)) { out.push(raw); continue; }
    if (!parts.valueRaw.includes(REDACTED)) { out.push(raw); continue; }
    const mapKey = (section || '') + '|' + key;
    const arr = oldValues.get(mapKey);
    if (!arr || !arr.length) {
      throw new ControlError('cannot restore redacted value for ' + key + ': no existing secret found', 'EREDACT');
    }
    const original = arr.shift();
    const eqIdx = raw.indexOf('=');
    const left = raw.slice(0, eqIdx + 1);
    const sepMatch = raw.slice(eqIdx + 1).match(/^\s*/);
    const sep = sepMatch ? sepMatch[0] : ' ';
    out.push(left + sep + original + (parts.comment ? ' ' + parts.comment : ''));
  }
  return out.join('\n');
}

function collectSecretValues() {
  const secrets = new Set();
  const files = [];
  for (const dir of [FRPC_CONF_DIR, FRPS_CONF_DIR]) {
    try {
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.toml')) files.push(path.join(dir, f));
    } catch (e) {}
  }
  for (const f of files) {
    try {
      const text = fs.readFileSync(f, 'utf8');
      let section = '';
      for (const raw of text.split(/\r?\n/)) {
        const t = raw.trim();
        const sm = t.match(/^\[\[?\s*([^\]]+?)\s*\]\]?$/);
        if (sm) { section = sm[1].trim(); continue; }
        if (!t || t.startsWith('#')) continue;
        const parts = splitLineValue(raw);
        if (!parts) continue;
        const key = parts.left.trim();
        if (!isSensitiveKey(section ? section + '.' + key : key)) continue;
        const v = parts.valueRaw.replace(/^["']|["']$/g, '');
        if (v && v.length >= 4 && !v.includes(REDACTED)) secrets.add(v);
      }
    } catch (e) {}
  }
  try {
    const mcp = readMcpConfig();
    if (mcp.token && mcp.token.length >= 8) secrets.add(mcp.token);
  } catch (e) {}
  return Array.from(secrets);
}

function redactSecretsInText(text) {
  let out = String(text === undefined || text === null ? '' : text);
  for (const s of collectSecretValues()) {
    if (!s) continue;
    out = out.split(s).join(REDACTED);
  }
  return out;
}

/* ---------- frpctl 调用 ---------- */
function runFrpctl(args, timeout) {
  const res = spawnSync(SH_BIN, [FRPCTL].concat(args), {
    encoding: 'utf8',
    timeout: timeout || 15000,
    maxBuffer: 8 * 1024 * 1024
  });
  if (res.error) throw new ControlError('frpctl error: ' + res.error.message, 'EEXEC');
  return {
    code: res.status === null ? -1 : res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || ''
  };
}

function verifyContent(type, content) {
  validateType(type);
  const bin = path.join(BIN_DIR, type);
  if (!fs.existsSync(bin)) throw new ControlError('frp binary not found: bin/' + type, 'EBIN');
  ensureDir(RUN_DIR);
  const tmp = path.join(RUN_DIR, '.verify-' + process.pid + '-' + crypto.randomBytes(5).toString('hex') + '.toml');
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    const res = spawnSync(bin, ['verify', '-c', tmp], {
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer: 1024 * 1024
    });
    if (res.error) throw new ControlError('verify failed to run: ' + res.error.message, 'EVERIFY');
    if (res.status === 0) return { ok: true };
    const msg = ((res.stderr || '') + '\n' + (res.stdout || '')).trim().split(/\r?\n/).filter(Boolean).pop() || 'invalid config';
    return { ok: false, error: redactSecretsInText(msg) };
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) {}
  }
}

/* ---------- 实例列表 / 快照 ---------- */
function listInstances() {
  const autostart = parseAutostartIds();
  const list = [];
  for (const type of ['frpc', 'frps']) {
    for (const name of readdirToml(confDirFor(type))) {
      const id = type + '-' + name;
      const st = isRunning(type, name);
      const file = path.join(confDirFor(type), name + '.toml');
      let webport = 0;
      try { webport = parseInt(tomlGet(fs.readFileSync(file, 'utf8'), 'webServer.port') || '0', 10) || 0; } catch (e) {}
      list.push({
        id, type, name,
        running: st.running,
        pid: st.pid || null,
        autostart: autostart === null ? true : autostart.has(id),
        webport: webport || null,
        config: 'conf/' + type + '/' + name + '.toml'
      });
    }
  }
  return list;
}

function parseSnapshotText(text) {
  const list = [];
  const byId = {};
  for (const line of String(text || '').split(/\n/)) {
    if (!line) continue;
    const p = line.split('|');
    if (p[0] === 'I' && p.length >= 10) {
      const inst = {
        id: p[1] + '-' + p[2],
        type: p[1], name: p[2],
        running: p[3] === '1',
        pid: p[4] ? parseInt(p[4], 10) || null : null,
        autostart: p[5] === '1',
        conn: p[6], uptime: p[7], mem: p[8],
        webport: p[9] && p[9] !== '0' ? parseInt(p[9], 10) || null : null,
        entries: []
      };
      list.push(inst);
      byId[inst.id] = inst;
    } else if (p[0] === 'P' && p.length >= 7) {
      const host = byId[p[1] + '-' + p[2]];
      if (host) host.entries.push({ kind: p[3], name: p[4], type: p[5], state: p[6] });
    }
  }
  return list;
}

function snapshot() {
  const r = runFrpctl(['snapshot'], 20000);
  if (r.code !== 0) {
    throw new ControlError('snapshot failed: ' + redactSecretsInText((r.stderr || r.stdout || '').trim()), 'ESNAPSHOT');
  }
  return { ts: nowIso(), instances: parseSnapshotText(r.stdout) };
}

function status() {
  const snap = snapshot();
  const instances = snap.instances.map((i) => ({
    id: i.id, type: i.type, name: i.name,
    running: i.running, pid: i.pid, autostart: i.autostart,
    conn: i.conn, uptime: i.uptime, mem_kb: i.mem === '-' ? null : parseInt(i.mem, 10) || null,
    webport: i.webport
  }));
  const running = instances.filter((i) => i.running).length;
  return {
    ts: snap.ts,
    total: instances.length,
    running,
    stopped: instances.length - running,
    instances
  };
}

/* ---------- 生命周期控制 ---------- */
function doAction(cmd, type, name) {
  validateType(type);
  validateName(name);
  const conf = confPath(type, name);
  if (!fs.existsSync(conf)) throw new ControlError('instance not found: ' + type + '/' + name, 'ENOENT');
  if (cmd === 'reload') return reloadInstance(type, name);
  const r = runFrpctl([cmd, type, name], 45000);
  const out = redactSecretsInText((r.stdout || '').trim());
  if (r.code !== 0) {
    throw new ControlError(cmd + ' failed: ' + redactSecretsInText((r.stderr || r.stdout || '').trim()), 'EACTION');
  }
  return { ok: true, action: cmd, instance: type + '-' + name, output: out };
}

function reloadInstance(type, name) {
  const conf = confPath(type, name);
  if (!fs.existsSync(conf)) throw new ControlError('instance not found: ' + type + '/' + name, 'ENOENT');
  if (type === 'frps') {
    throw new ControlError('frps does not support hot reload; use restart', 'EUNSUPPORTED');
  }
  const st = isRunning(type, name);
  if (!st.running) {
    return Object.assign({ ok: true, action: 'reload', scope: 'instance', fallback: 'start', instance: type + '-' + name }, doAction('start', type, name));
  }
  const bin = path.join(BIN_DIR, 'frpc');
  const res = spawnSync(bin, ['reload', '-c', conf], {
    encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024
  });
  if (res.error) throw new ControlError('reload failed to run: ' + res.error.message, 'EEXEC');
  if (res.status !== 0) {
    const msg = redactSecretsInText(((res.stderr || '') + ' ' + (res.stdout || '')).trim());
    throw new ControlError('reload failed (frpc webServer admin API is required): ' + msg + '; use restart', 'ERELOAD');
  }
  return {
    ok: true, action: 'reload', scope: 'instance', instance: type + '-' + name,
    target_conf: 'conf/frpc/' + name + '.toml',
    output: redactSecretsInText((res.stdout || '').trim())
  };
}

/* ---------- 配置 ---------- */
function getConfig(type, name, opts) {
  const redact = !opts || opts.redact !== false;
  const file = confPath(type, name);
  if (!fs.existsSync(file)) throw new ControlError('instance not found: ' + type + '/' + name, 'ENOENT');
  const content = fs.readFileSync(file, 'utf8');
  return {
    type, name,
    path: 'conf/' + type + '/' + name + '.toml',
    redacted: redact,
    content: redact ? redactToml(content) : content
  };
}

function saveConfig(type, name, content, opts) {
  validateType(type);
  validateName(name);
  opts = opts || {};
  if (typeof content !== 'string') throw new ControlError('content must be a string', 'ECONTENT');
  if (content.includes('\u0000')) throw new ControlError('content contains NUL byte', 'ECONTENT');
  if (Buffer.byteLength(content, 'utf8') > MAX_CONFIG_BYTES) {
    throw new ControlError('config too large (max ' + MAX_CONFIG_BYTES + ' bytes)', 'ECONTENT');
  }
  const file = confPath(type, name);
  const exists = fs.existsSync(file);
  if (opts.mustExist && !exists) throw new ControlError('instance not found: ' + type + '/' + name, 'ENOENT');
  if (opts.mustNotExist && exists) throw new ControlError('instance already exists: ' + type + '/' + name, 'EEXIST');

  let toWrite = content.replace(/\r\n/g, '\n');
  if (opts.restoreSecrets && exists) {
    const old = fs.readFileSync(file, 'utf8');
    toWrite = restoreRedactedValues(old, toWrite);
  }
  if (!toWrite.endsWith('\n')) toWrite += '\n';

  const check = verifyContent(type, toWrite);
  if (!check.ok) throw new ControlError('TOML verify failed: ' + check.error, 'EVERIFY');

  ensureDir(path.dirname(file));
  const tmp = path.join(path.dirname(file), '.' + name + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  try {
    fs.writeFileSync(tmp, toWrite, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    throw new ControlError('failed to write config: ' + e.message, 'EWRITE');
  }
  return {
    ok: true,
    type, name,
    path: 'conf/' + type + '/' + name + '.toml',
    bytes: Buffer.byteLength(toWrite, 'utf8'),
    verified: true
  };
}

function addConfig(type, name, content, opts) {
  validateType(type);
  validateName(name);
  opts = opts || {};
  const file = confPath(type, name);
  if (fs.existsSync(file)) throw new ControlError('instance already exists: ' + type + '/' + name, 'EEXIST');

  let usedTemplate = false;
  if (content === undefined || content === null || content === '') {
    const r = runFrpctl(['create', type, name], 15000);
    if (r.code !== 0) {
      throw new ControlError('create failed: ' + redactSecretsInText((r.stderr || r.stdout || '').trim()), 'ECREATE');
    }
    if (!fs.existsSync(file)) throw new ControlError('create did not produce config file', 'ECREATE');
    usedTemplate = true;
  } else {
    saveConfig(type, name, content, { mustNotExist: true });
  }
  if (opts.autostart === true) setAutostart(type, name, true);
  return {
    ok: true, type, name,
    path: 'conf/' + type + '/' + name + '.toml',
    fromTemplate: usedTemplate
  };
}

function updateConfig(type, name, content, opts) {
  validateType(type);
  validateName(name);
  opts = opts || {};
  const res = saveConfig(type, name, content, { mustExist: true, restoreSecrets: opts.restoreSecrets !== false });
  if (opts.restart === true) {
    const act = doAction('restart', type, name);
    res.restarted = true;
    res.action_output = act.output || '';
  }
  return res;
}

function deleteConfig(type, name, opts) {
  validateType(type);
  validateName(name);
  opts = opts || {};
  const file = confPath(type, name);
  if (!fs.existsSync(file)) throw new ControlError('instance not found: ' + type + '/' + name, 'ENOENT');
  let stopped = false;
  if (isRunning(type, name).running) {
    if (opts.stop === false) throw new ControlError('instance is running; stop it first', 'ERUNNING');
    doAction('stop', type, name);
    stopped = true;
  }
  setAutostart(type, name, false);
  fs.unlinkSync(file);
  try { fs.unlinkSync(pidPath(type + '-' + name)); } catch (e) {}
  return { ok: true, type, name, stopped };
}

/* ---------- 自启动 ---------- */
function readAutostartLines() {
  const autostart = parseAutostartIds();
  if (autostart !== null) {
    return Array.from(autostart).map((id) => id.replace('-', '|'));
  }
  return listInstances().map((i) => i.type + '|' + i.name);
}

function setAutostart(type, name, enabled) {
  validateType(type);
  validateName(name);
  if (!fs.existsSync(confPath(type, name))) {
    throw new ControlError('instance not found: ' + type + '/' + name, 'ENOENT');
  }
  const lines = readAutostartLines();
  const target = type + '|' + name;
  const filtered = lines.filter((l) => l !== target);
  if (enabled) filtered.push(target);
  ensureDir(CONF_DIR);
  const tmp = AUTOSTART_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, filtered.concat(filtered.length ? [''] : []).join('\n'), { mode: 0o600 });
  fs.renameSync(tmp, AUTOSTART_FILE);
  return { ok: true, type, name, autostart: !!enabled, autostart_file: 'conf/autostart.conf' };
}

function getAutostart(type, name) {
  const noType = type === undefined || type === null || type === '';
  const noName = name === undefined || name === null || name === '';
  if (noType && noName) {
    const ids = parseAutostartIds();
    return {
      autostart_file: 'conf/autostart.conf',
      default_all: ids === null,
      instances: listInstances().map((i) => ({ id: i.id, type: i.type, name: i.name, autostart: i.autostart }))
    };
  }
  if (noType || noName) {
    throw new ControlError('type and name must be provided together', 'EARGS');
  }
  validateType(type);
  validateName(name);
  if (!fs.existsSync(confPath(type, name))) {
    throw new ControlError('instance not found: ' + type + '/' + name, 'ENOENT');
  }
  const ids = parseAutostartIds();
  return {
    type, name,
    autostart: ids === null ? true : ids.has(type + '-' + name),
    autostart_file: 'conf/autostart.conf'
  };
}

/* ---------- 日志 ---------- */
function resolveLogTarget(target, type, name) {
  let id = target;
  if ((!id || typeof id !== 'string') && type !== undefined && name !== undefined) {
    validateType(type);
    validateName(name);
    id = type + '-' + name;
  }
  if (!id || typeof id !== 'string') id = 'service';
  if (id === 'service' || id === 'service.log') {
    return { id: 'service', file: path.join(LOG_DIR, 'service.log') };
  }
  const m = /^(frpc|frps)-(.+)$/.exec(id);
  if (!m) throw new ControlError('invalid log target: use "service" or "<frpc|frps>-<name>"', 'ETARGET');
  validateType(m[1]);
  validateName(m[2]);
  return { id: m[1] + '-' + m[2], file: logPathForId(m[1] + '-' + m[2]) };
}

function tailFile(file, maxLines, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    const readBytes = Math.min(size, 128 * 1024);
    const buf = Buffer.alloc(readBytes);
    fs.readSync(fd, buf, 0, readBytes, size - readBytes);
    let text = buf.toString('utf8');
    if (size > readBytes) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    let lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const truncated = lines.length > maxLines || size > readBytes;
    if (lines.length > maxLines) lines = lines.slice(-maxLines);
    let out = lines.join('\n');
    if (Buffer.byteLength(out, 'utf8') > maxBytes) {
      const b = Buffer.from(out, 'utf8');
      out = b.slice(b.length - maxBytes).toString('utf8').replace(/^\uFFFD+/, '');
    }
    return { text: out, lines: lines.length, truncated };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { text: '', lines: 0, truncated: false };
    throw new ControlError('failed to read log: ' + e.message, 'ELOG');
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) {} }
  }
}

function getLogs(opts) {
  opts = opts || {};
  const target = resolveLogTarget(opts.target, opts.type, opts.name);
  let lines = opts.lines === undefined || opts.lines === null ? DEFAULT_LOG_LINES : Number(opts.lines);
  if (!Number.isFinite(lines) || lines < 1) lines = DEFAULT_LOG_LINES;
  lines = Math.min(Math.floor(lines), MAX_LOG_LINES);
  const maxBytes = Math.min(
    opts.max_bytes && Number(opts.max_bytes) > 0 ? Math.floor(Number(opts.max_bytes)) : MAX_LOG_BYTES,
    MAX_LOG_BYTES
  );
  const tail = tailFile(target.file, lines, maxBytes);
  return {
    target: target.id,
    lines: tail.lines,
    truncated: tail.truncated,
    text: redactSecretsInText(tail.text)
  };
}

function clearLog(target) {
  const t = resolveLogTarget(target);
  ensureDir(LOG_DIR);
  fs.writeFileSync(t.file, '', { mode: 0o600 });
  return { ok: true, target: t.id };
}

/* ---------- 设置 / MCP 配置 ---------- */
const SETTINGS_DEFAULTS = {
  SCHEDULER_ENABLED: '0', SCHEDULER_START: '08:00', SCHEDULER_END: '22:00',
  CHECK_INTERVAL: '60', SLEEP_MAX: '3600', NETWORK_GUARD: '1',
  FAULT_RESTART: '1', BATTERY_PROTECT: '1', BATTERY_LEVEL: '20'
};

function readSettingsRaw() {
  const out = Object.assign({}, SETTINGS_DEFAULTS);
  try {
    const text = fs.readFileSync(SETTINGS_FILE, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m) out[m[1]] = m[2].trim();
    }
  } catch (e) {}
  return out;
}

function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ControlError('settings must be an object', 'ESETTINGS');
  const out = {};
  for (const k of Object.keys(input)) {
    let raw = input[k];
    if (typeof raw === 'boolean') raw = raw ? '1' : '0';
    const v = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!(k in SETTINGS_DEFAULTS) && k !== 'WATCHDOG_INTERVAL') throw new ControlError('unknown setting: ' + k, 'ESETTINGS');
    switch (k) {
      case 'SCHEDULER_ENABLED': case 'NETWORK_GUARD': case 'FAULT_RESTART': case 'BATTERY_PROTECT':
        if (v !== '0' && v !== '1') throw new ControlError(k + ' must be 0 or 1', 'ESETTINGS');
        break;
      case 'SCHEDULER_START': case 'SCHEDULER_END':
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new ControlError(k + ' must be HH:MM', 'ESETTINGS');
        break;
      case 'CHECK_INTERVAL':
        if (!/^\d+$/.test(v) || +v < 10 || +v > 86400) throw new ControlError(k + ' must be 10..86400', 'ESETTINGS');
        break;
      case 'SLEEP_MAX':
        if (!/^\d+$/.test(v) || +v < 60 || +v > 86400) throw new ControlError(k + ' must be 60..86400', 'ESETTINGS');
        break;
      case 'WATCHDOG_INTERVAL':
        if (!/^\d+$/.test(v) || +v < 5 || +v > 3600) throw new ControlError(k + ' must be 5..3600', 'ESETTINGS');
        break;
      case 'BATTERY_LEVEL':
        if (!/^\d+$/.test(v) || +v < 5 || +v > 50) throw new ControlError(k + ' must be 5..50', 'ESETTINGS');
        break;
    }
    out[k] = v;
  }
  return out;
}

function getSettings() {
  const map = readSettingsRaw();
  return {
    SCHEDULER_ENABLED: map.SCHEDULER_ENABLED === '1',
    SCHEDULER_START: map.SCHEDULER_START,
    SCHEDULER_END: map.SCHEDULER_END,
    CHECK_INTERVAL: map.CHECK_INTERVAL,
    SLEEP_MAX: map.SLEEP_MAX,
    WATCHDOG_INTERVAL: map.WATCHDOG_INTERVAL || '20',
    NETWORK_GUARD: map.NETWORK_GUARD === '1',
    FAULT_RESTART: map.FAULT_RESTART === '1',
    BATTERY_PROTECT: map.BATTERY_PROTECT === '1',
    BATTERY_LEVEL: map.BATTERY_LEVEL
  };
}

function saveSettings(input) {
  const updates = validateSettings(input);
  const merged = Object.assign({}, readSettingsRaw(), updates);
  const order = ['SCHEDULER_ENABLED', 'SCHEDULER_START', 'SCHEDULER_END', 'CHECK_INTERVAL', 'SLEEP_MAX',
    'WATCHDOG_INTERVAL', 'NETWORK_GUARD', 'FAULT_RESTART', 'BATTERY_PROTECT', 'BATTERY_LEVEL'];
  const lines = [];
  for (const k of order) if (merged[k] !== undefined) lines.push(k + '=' + merged[k]);
  ensureDir(CONF_DIR);
  const tmp = SETTINGS_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS_FILE);
  try {
    if (fs.existsSync('/data/local/tmp')) fs.writeFileSync('/data/local/tmp/.frpc_settings_backup', lines.join('\n') + '\n');
  } catch (e) {}
  return { ok: true, settings: getSettings() };
}

function defaultMcp() {
  return {
    enabled: true,
    bind: DEFAULT_MCP_BIND,
    port: DEFAULT_MCP_PORT,
    token: crypto.randomBytes(24).toString('hex'),
    tools: ALL_TOOLS.slice()
  };
}

function parseMcpConf(text) {
  const cfg = defaultMcp();
  cfg.token = '';
  let inSection = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^\[mcp\]$/i.test(line)) { inSection = true; continue; }
    if (/^\[/.test(line)) { inSection = false; continue; }
    if (!inSection) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim().toLowerCase();
    const v = line.slice(eq + 1).trim();
    if (k === 'enabled') cfg.enabled = v === '1' || v.toLowerCase() === 'true';
    else if (k === 'bind') cfg.bind = v;
    else if (k === 'port') cfg.port = parseInt(v, 10) || 0;
    else if (k === 'token') cfg.token = v;
    else if (k === 'tools') cfg.tools = v.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return cfg;
}

function normalizeMcp(cfg, autoFixToken) {
  let tools = Array.isArray(cfg.tools) ? cfg.tools.filter((t, i, a) => ALL_TOOLS.includes(t) && a.indexOf(t) === i) : ALL_TOOLS.slice();
  if ((tools.length === LEGACY_TOOLS_V141.length && LEGACY_TOOLS_V141.every((t) => tools.includes(t))) ||
      (tools.length === LEGACY_TOOLS_V142.length && LEGACY_TOOLS_V142.every((t) => tools.includes(t)))) {
    tools = ALL_TOOLS.slice(); // 旧默认全集（v1.4.1 的 12 工具 / v1.4.2 的 15 工具）-> 自动升级到当前全集
  }
  const out = {
    enabled: cfg.enabled !== false,
    bind: cfg.bind === '0.0.0.0' ? '0.0.0.0' : DEFAULT_MCP_BIND,
    port: Number.isInteger(cfg.port) && cfg.port >= 1024 && cfg.port <= 65535 ? cfg.port : DEFAULT_MCP_PORT,
    token: typeof cfg.token === 'string' ? cfg.token.trim() : '',
    tools: tools
  };
  if (!validToken(out.token)) {
    if (!autoFixToken) throw new ControlError('MCP token is required (16-128 chars, no whitespace)', 'ETOKEN');
    out.token = crypto.randomBytes(24).toString('hex');
  }
  return out;
}

function validToken(t) {
  return typeof t === 'string' && t.length >= 16 && t.length <= 128 && !/[\s"'\\]/.test(t);
}

function serializeMcp(cfg) {
  return [
    '# CHERWIN_FRPC MCP 服务配置（由 WebUI 维护，token 强制启用）',
    '[mcp]',
    'enabled=' + (cfg.enabled ? '1' : '0'),
    'bind=' + cfg.bind,
    'port=' + cfg.port,
    'token=' + cfg.token,
    'tools=' + cfg.tools.join(','),
    ''
  ].join('\n');
}

let _mcpCache = null;

function readMcpConfig(force) {
  if (_mcpCache && !force) return _mcpCache;
  let cfg;
  if (!fs.existsSync(MCP_CONF_FILE)) {
    cfg = defaultMcp();
    writeMcpFile(cfg);
  } else {
    const parsed = parseMcpConf(fs.readFileSync(MCP_CONF_FILE, 'utf8'));
    const before = JSON.stringify(parsed);
    cfg = normalizeMcp(parsed, true);
    if (JSON.stringify(cfg) !== before) writeMcpFile(cfg);
  }
  _mcpCache = cfg;
  return cfg;
}

function writeMcpFile(cfg) {
  ensureDir(CONF_DIR);
  const tmp = MCP_CONF_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, serializeMcp(cfg), { mode: 0o600 });
  fs.renameSync(tmp, MCP_CONF_FILE);
}

function saveMcpConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ControlError('mcp config must be an object', 'EMCP');
  const allowedKeys = ['enabled', 'bind', 'port', 'token', 'tools'];
  for (const k of Object.keys(input)) {
    if (!allowedKeys.includes(k)) throw new ControlError('unknown mcp config key: ' + k, 'EMCP');
  }
  const cur = readMcpConfig();
  const merged = {
    enabled: input.enabled === undefined ? cur.enabled : !!input.enabled,
    bind: input.bind === undefined ? cur.bind : String(input.bind),
    port: input.port === undefined ? cur.port : parseInt(input.port, 10),
    token: input.token === undefined ? cur.token : String(input.token).trim(),
    tools: input.tools === undefined ? cur.tools : input.tools
  };
  if (merged.bind !== '127.0.0.1' && merged.bind !== '0.0.0.0') {
    throw new ControlError('bind must be 127.0.0.1 or 0.0.0.0', 'EMCP');
  }
  if (!Number.isInteger(merged.port) || merged.port < 1024 || merged.port > 65535) {
    throw new ControlError('port must be an integer in 1024..65535', 'EMCP');
  }
  if (!validToken(merged.token)) {
    throw new ControlError('token is required: 16-128 chars, no whitespace/quotes', 'EMCP');
  }
  if (!Array.isArray(merged.tools)) throw new ControlError('tools must be an array', 'EMCP');
  for (const t of merged.tools) {
    if (!ALL_TOOLS.includes(t)) throw new ControlError('unknown tool: ' + t, 'EMCP');
  }
  merged.tools = merged.tools.filter((t, i, a) => a.indexOf(t) === i);
  const cfg = normalizeMcp(merged, false);
  writeMcpFile(cfg);
  _mcpCache = cfg;
  return cfg;
}

/* ---------- 其他 WebUI 用接口 ---------- */
function bulkAction(cmd) {
  if (!['start-all', 'stop-all', 'restart-all'].includes(cmd)) {
    throw new ControlError('invalid bulk action', 'EACTION');
  }
  const r = runFrpctl([cmd], 60000);
  if (r.code !== 0) {
    throw new ControlError(cmd + ' failed: ' + redactSecretsInText((r.stderr || r.stdout || '').trim()), 'EACTION');
  }
  return { ok: true, action: cmd, output: redactSecretsInText((r.stdout || '').trim()) };
}

function readTemplate(type) {
  validateType(type);
  const file = path.join(TEMPLATES_DIR, type + '.toml');
  if (!fs.existsSync(file)) throw new ControlError('template not found for ' + type, 'ENOENT');
  return fs.readFileSync(file, 'utf8');
}

function createInstance(type, name) {
  const file = confPath(type, name);
  if (fs.existsSync(file)) throw new ControlError('instance already exists: ' + type + '/' + name, 'EEXIST');
  const r = runFrpctl(['create', type, name], 15000);
  if (r.code !== 0) throw new ControlError(redactSecretsInText((r.stderr || r.stdout || '正在创建失败').trim()), 'ECREATE');
  return { ok: true, id: type + '-' + name };
}

function renameInstance(type, oldName, newName) {
  validateType(type);
  validateName(oldName);
  validateName(newName);
  const r = runFrpctl(['rename', type, oldName, newName], 15000);
  const out = (r.stdout || '').trim().split(/\r?\n/)[0] || '';
  if (r.code !== 0 || !out.startsWith('OK|')) {
    throw new ControlError((out || r.stderr || 'rename failed').replace(/^ERROR:\s*/, ''), 'ERENAME');
  }
  const parts = out.split('|');
  return {
    ok: true, type, from: oldName, to: newName,
    wasRunning: parts[1] === '1',
    id: parts[2] || (type + '-' + newName),
    log: 'log/' + type + '-' + newName + '.log'
  };
}

function getAbout() {
  let moduleVersion = '-';
  try {
    const prop = fs.readFileSync(path.join(MODDIR, 'module.prop'), 'utf8');
    const m = prop.match(/^version=(.+)$/m);
    if (m) moduleVersion = m[1].trim();
  } catch (e) {}
  const ver = (type) => {
    try {
      const res = spawnSync(path.join(BIN_DIR, type), ['-v'], { encoding: 'utf8', timeout: 3000 });
      return ((res.stdout || '') + (res.stderr || '')).trim().split(/\r?\n/)[0] || '-';
    } catch (e) { return '-'; }
  };
  return {
    module: moduleVersion,
    frpc: ver('frpc'),
    frps: ver('frps'),
    ui: 'v1.4.3',
    mcp: (() => {
      const m = readMcpConfig();
      return { enabled: m.enabled, bind: m.bind, port: m.port, toolsCount: m.tools.length };
    })()
  };
}

function reloadServerIfRunning() {
  try {
    const pid = readPid(WEBUI_PID_FILE);
    if (pid && pidAlive(pid) && pid !== process.pid) {
      process.kill(pid, 'SIGHUP');
      return true;
    }
  } catch (e) {}
  return false;
}

/* ================= v1.4.3 扩展工具（frpc admin API 状态 / 连接 / 代理级开关 / 健康 / 诊断 / 快照） ================= */

const http = require('http');
const zlib = require('zlib');

const BACKUP_DIR = path.join(MODDIR, 'backups');
const DIAG_DIR = path.join(LOG_DIR, 'diag');
const MODULE_PROP = path.join(MODDIR, 'module.prop');
const ADMIN_STATUS_TIMEOUT_MS = 1500;
const ADMIN_STATUS_MAX_BYTES = 512 * 1024;
const DIAG_LOG_MAX_BYTES = 64 * 1024;
const DIAG_KEEP_MAX = 10;
const BACKUP_KEEP_MAX = 30;
const PROXY_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fff.]{1,64}$/;
const BACKUP_ID_RE = /^(conf|pre)-\d{8}-\d{6}(?:-\d+)?$/;
const connFirstSeen = new Map();

const STATS_UNAVAILABLE_REASON = 'frp v0.72.1 frpc admin API GET /api/status only exposes proxy runtime status (name/type/status/err/local_addr/remote_addr/plugin/source); it does not expose traffic bytes, connection counts or per-connection lists. Those counters exist only on the frps dashboard, which is out of scope for this frpc-only module.';

function readModuleProp() {
  const out = {};
  try {
    for (const line of fs.readFileSync(MODULE_PROP, 'utf8').split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim());
      if (m) out[m[1]] = m[2].trim();
    }
  } catch (e) {}
  return out;
}

function moduleVersionStr() {
  const p = readModuleProp();
  return p.version || 'unknown';
}

function writeAtomic(file, content, mode) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(3).toString('hex');
  fs.writeFileSync(tmp, content, { mode: mode === undefined ? 0o600 : mode });
  fs.renameSync(tmp, file);
}

/* ---------- frpc admin API (v0.72.1: GET /api/status) ---------- */

function adminConfigFromText(text) {
  const port = parseInt(tomlGet(text, 'webServer.port') || '0', 10) || 0;
  let addr = tomlGet(text, 'webServer.addr') || '';
  if (!addr || addr === '0.0.0.0' || addr === '::' || addr === '[::]') addr = '127.0.0.1';
  const user = tomlGet(text, 'webServer.user') || '';
  const pass = tomlGet(text, 'webServer.password') || '';
  return { port, addr, user, pass };
}

function httpAdminGet(addr, port, pathname, user, pass, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (done) return; done = true; resolve(r); };
    let req;
    try {
      req = http.request({
        host: addr,
        port: port,
        path: pathname,
        method: 'GET',
        timeout: timeoutMs || ADMIN_STATUS_TIMEOUT_MS,
        headers: Object.assign({ Accept: 'application/json' },
          user ? { Authorization: 'Basic ' + Buffer.from(user + ':' + pass).toString('base64') } : {})
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > ADMIN_STATUS_MAX_BYTES) {
            try { req.destroy(); } catch (e) {}
            finish({ ok: false, status: res.statusCode, data: null, error: 'admin response too large' });
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try { data = JSON.parse(text); } catch (e) {}
          const ok = res.statusCode >= 200 && res.statusCode < 300 && data !== null;
          finish({
            ok: ok,
            status: res.statusCode || 0,
            data: data,
            error: ok ? '' : (res.statusCode >= 200 && res.statusCode < 300 ? 'invalid JSON from admin API' : 'HTTP ' + res.statusCode)
          });
        });
      });
    } catch (e) {
      finish({ ok: false, status: 0, data: null, error: e.code || e.message });
      return;
    }
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} finish({ ok: false, status: 0, data: null, error: 'timeout' }); });
    req.on('error', (e) => finish({ ok: false, status: 0, data: null, error: e.code || e.message }));
    req.end();
  });
}

function adminStatusList(data) {
  const out = [];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const k of Object.keys(data)) {
      const arr = data[k];
      if (!Array.isArray(arr)) continue;
      for (const p of arr) {
        if (p && typeof p === 'object') out.push(Object.assign({ type: k }, p));
      }
    }
  }
  return out;
}

async function fetchAdminStatus(type, name) {
  const confFile = confPath(type, name);
  if (!fs.existsSync(confFile)) throw new ControlError('instance not found: ' + type + '/' + name, 'ENOENT');
  const text = fs.readFileSync(confFile, 'utf8');
  const ac = adminConfigFromText(text);
  if (!ac.port) return { configured: false, ok: false, endpoint: null, error: 'webServer.port not configured', proxies: [] };
  const ep = 'http://' + ac.addr + ':' + ac.port + '/api/status';
  const r = await httpAdminGet(ac.addr, ac.port, '/api/status', ac.user, ac.pass);
  if (!r.ok) return { configured: true, ok: false, endpoint: ep, status: r.status, error: r.error, proxies: [] };
  return { configured: true, ok: true, endpoint: ep, status: r.status, proxies: adminStatusList(r.data) };
}

/* ---------- TOML [[proxies]] 块解析（保留原文，用于按 proxy 开关） ---------- */

function parseProxyBlocks(text) {
  const hadTrailNl = /\n$/.test(text);
  const rawLines = String(text).split(/\r?\n/);
  if (hadTrailNl && rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const blocks = [];
  let cur = null;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (/^\s*\[\[\s*proxies\s*\]\]\s*(?:#.*)?$/.test(line)) {
      if (cur) { cur.end = i; blocks.push(cur); cur = null; }
      cur = { start: i, end: rawLines.length, lines: [] };
      continue;
    }
    if (!cur) continue;
    if (/^\s*\[/.test(line)) {
      const single = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
      if (single && /^proxies\./i.test(single[1].trim())) {
        cur.lines.push({ i: i, text: line });
        continue;
      }
      cur.end = i;
      blocks.push(cur);
      cur = null;
      continue;
    }
    cur.lines.push({ i: i, text: line });
  }
  if (cur) { cur.end = rawLines.length; blocks.push(cur); }

  for (const b of blocks) {
    b.name = null; b.nameLine = null;
    b.enabled = true; b.enabledLine = null;
    b.type = null; b.localIP = null; b.localPort = null; b.remotePort = null;
    let subtable = false;
    for (const l of b.lines) {
      if (/^\s*\[/.test(l.text)) { subtable = true; continue; }
      if (subtable) continue;
      let m = /^\s*name\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(l.text);
      if (!m) m = /^\s*name\s*=\s*'([^']*)'\s*(?:#.*)?$/.exec(l.text);
      if (m && b.nameLine === null) {
        b.name = m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        b.nameLine = l.i;
      }
      m = /^\s*enabled\s*=\s*(true|false)\s*(?:#.*)?$/.exec(l.text);
      if (m && b.enabledLine === null) {
        b.enabled = m[1] === 'true';
        b.enabledLine = l.i;
      }
      m = /^\s*type\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(?:#.*)?$/.exec(l.text);
      if (m && b.type === null) b.type = m[1] || m[2];
      m = /^\s*localIP\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(l.text);
      if (m && b.localIP === null) b.localIP = m[1] !== undefined ? m[1] : m[2];
      m = /^\s*localPort\s*=\s*(\d+)\s*(?:#.*)?$/.exec(l.text);
      if (m && b.localPort === null) b.localPort = parseInt(m[1], 10);
      m = /^\s*remotePort\s*=\s*(\d+)\s*(?:#.*)?$/.exec(l.text);
      if (m && b.remotePort === null) b.remotePort = parseInt(m[1], 10);
    }
  }
  return { lines: rawLines, blocks: blocks, trailingNewline: hadTrailNl };
}

function serializeLines(lines, trailingNewline) {
  let out = lines.join('\n');
  if (trailingNewline) out += '\n';
  return out;
}

function validateProxyName(name) {
  if (typeof name !== 'string' || !PROXY_NAME_RE.test(name)) {
    throw new ControlError('invalid proxy name: 1-64 chars of letters/digits/_/-/Chinese/dot', 'EARGS');
  }
  return name;
}

function setProxyEnabled(type, name, proxyName, enabled) {
  validateType(type);
  validateName(name);
  validateProxyName(proxyName);
  if (type !== 'frpc') throw new ControlError('set_proxy_enabled supports frpc instances only', 'EUNSUPPORTED');
  if (typeof enabled !== 'boolean') throw new ControlError('enabled must be a boolean', 'EARGS');
  const file = confPath('frpc', name);
  if (!fs.existsSync(file)) throw new ControlError('instance not found: frpc/' + name, 'ENOENT');
  const orig = fs.readFileSync(file, 'utf8');
  const parsed = parseProxyBlocks(orig);
  const matches = parsed.blocks.filter((b) => b.name === proxyName);
  if (matches.length === 0) {
    throw new ControlError('proxy not found in conf/frpc/' + name + '.toml: ' + proxyName, 'ENOENT');
  }
  if (matches.length > 1) throw new ControlError('duplicate proxy name in config: ' + proxyName, 'EAMBIG');
  const b = matches[0];
  const lines = parsed.lines.slice();
  let next = orig;
  if (b.enabledLine !== null) {
    if (b.enabled !== enabled) {
      lines[b.enabledLine] = lines[b.enabledLine].replace(/^(\s*enabled\s*=\s*)(true|false)/, '$1' + (enabled ? 'true' : 'false'));
      next = serializeLines(lines, parsed.trailingNewline);
    }
  } else if (enabled === false) {
    const nameLine = lines[b.nameLine];
    const indent = (/^\s*/.exec(nameLine) || [''])[0];
    lines.splice(b.nameLine + 1, 0, indent + 'enabled = false');
    next = serializeLines(lines, parsed.trailingNewline);
  }
  const changed = next !== orig;
  let reloaded = false;
  if (changed) {
    saveConfig('frpc', name, next, { mustExist: true, restoreSecrets: false });
    if (isRunning('frpc', name).running) {
      try {
        reloadInstance('frpc', name);
        reloaded = true;
      } catch (e) {
        try { saveConfig('frpc', name, orig, { mustExist: true, restoreSecrets: false }); } catch (e2) {}
        throw new ControlError('proxy state changed on disk but reload failed; config rolled back: ' + redactSecretsInText(e.message), 'ERELOAD');
      }
    }
  }
  return {
    ok: true, type: 'frpc', name: name, proxy: proxyName,
    enabled: enabled, changed: changed, reloaded: reloaded,
    mechanism: '[[proxies]] enabled = false/true (frp v0.72.1 ProxyBaseConfig.enabled) + instance reload',
    config: 'conf/frpc/' + name + '.toml',
    note: enabled ? 'proxy re-enabled; running instance reloaded (if running)' : 'proxy disabled in config; running instance reloaded without that proxy (if running)'
  };
}

/* ---------- get_proxy_stats ---------- */

async function getProxyStats(opts) {
  opts = opts || {};
  let filterType = opts.type;
  let filterName = opts.name;
  const filterProxy = opts.proxy;
  const hasT = filterType !== undefined && filterType !== null && filterType !== '';
  const hasN = filterName !== undefined && filterName !== null && filterName !== '';
  if (hasT !== hasN) throw new ControlError('type and name must be provided together', 'EARGS');
  if (hasT) {
    validateType(filterType);
    validateName(filterName);
    if (filterType === 'frps') throw new ControlError('frps admin API is out of scope (frpc-only module)', 'EUNSUPPORTED');
  }
  if (filterProxy !== undefined && filterProxy !== null && filterProxy !== '') validateProxyName(filterProxy);
  const all = listInstances().filter((i) => i.type === 'frpc');
  const targets = hasT ? all.filter((i) => i.type === filterType && i.name === filterName) : all;
  if (hasT && targets.length === 0) throw new ControlError('instance not found: ' + filterType + '/' + filterName, 'ENOENT');

  const instances = [];
  for (const inst of targets) {
    const confFile = confPath('frpc', inst.name);
    let confText = '';
    try { confText = fs.readFileSync(confFile, 'utf8'); } catch (e) {}
    const parsed = parseProxyBlocks(confText);
    let blocks = parsed.blocks.filter((b) => b.name);
    if (filterProxy) blocks = blocks.filter((b) => b.name === filterProxy);
    let admin = { configured: false, ok: false, endpoint: null, error: '', proxies: [] };
    if (inst.running) admin = await fetchAdminStatus('frpc', inst.name);
    else admin = { configured: false, ok: false, endpoint: null, error: 'instance is not running', proxies: [] };
    const rt = new Map();
    for (const p of admin.proxies) rt.set(p.name, p);
    const proxies = blocks.map((b) => {
      const r = rt.get(b.name);
      let status;
      if (!b.enabled) status = 'disabled';
      else if (!inst.running) status = 'stopped';
      else if (r) status = r.status || 'unknown';
      else if (admin.ok) status = 'not_loaded';
      else status = 'unknown';
      return {
        name: b.name,
        type: (b.type || (r && r.type) || null),
        enabled: b.enabled,
        status: status,
        err: r ? (r.err || '') : '',
        local_addr: r ? (r.local_addr || '') : '',
        remote_addr: r ? (r.remote_addr || '') : '',
        plugin: r ? (r.plugin || '') : '',
        source: r ? (r.source || '') : '',
        cur_conns: null,
        traffic_in_bytes: null,
        traffic_out_bytes: null,
        stats_available: false
      };
    });
    // 配置中未列出但 admin API 返回的 proxy（例如 store 代理）
    for (const p of admin.proxies) {
      if (blocks.some((b) => b.name === p.name)) continue;
      if (filterProxy && p.name !== filterProxy) continue;
      proxies.push({
        name: p.name, type: p.type || null, enabled: true, status: p.status || 'unknown',
        err: p.err || '', local_addr: p.local_addr || '', remote_addr: p.remote_addr || '',
        plugin: p.plugin || '', source: p.source || 'store',
        cur_conns: null, traffic_in_bytes: null, traffic_out_bytes: null, stats_available: false
      });
    }
    instances.push({
      id: inst.id, type: 'frpc', name: inst.name, running: !!inst.running, pid: inst.pid || null,
      admin_api: {
        configured: admin.configured, reachable: !!admin.ok, endpoint: admin.endpoint,
        error: admin.ok ? '' : (admin.error || ''),
        note: admin.configured ? '' : 'webServer.port not configured; frpc HTTP admin API unavailable'
      },
      stats_available: false,
      proxies: proxies
    });
  }
  return {
    ok: true, ts: new Date().toISOString(),
    frp_version: '0.72.1',
    admin_api_format: 'frpc v0.72.1 GET /api/status (map<type, ProxyStatusResp[]>)',
    stats_available: false,
    stats_reason: STATS_UNAVAILABLE_REASON,
    instances: instances
  };
}

/* ---------- 连接明细（frpc admin API 无连接列表 -> /proc/net/tcp* 按本地端口 best-effort） ---------- */

function decodeProcAddress(hexAddr) {
  try {
    if (hexAddr.length === 8) {
      const b = Buffer.from(hexAddr, 'hex');
      return b[3] + '.' + b[2] + '.' + b[1] + '.' + b[0];
    }
    if (hexAddr.length === 32) {
      const b = Buffer.from(hexAddr, 'hex');
      const out = Buffer.alloc(16);
      for (let w = 0; w < 4; w++) for (let i = 0; i < 4; i++) out[w * 4 + i] = b[w * 4 + (3 - i)];
      const groups = [];
      for (let i = 0; i < 16; i += 2) groups.push(out.slice(i, i + 2).toString('hex'));
      // compress obvious zero runs for readability (best-effort, no full RFC compression)
      let s = groups.join(':');
      return s;
    }
  } catch (e) {}
  return hexAddr;
}

function readProcNetTcp() {
  const sockets = [];
  let readable = false;
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); readable = true; } catch (e) { continue; }
    const lines = text.split('\n').slice(1);
    for (const line of lines) {
      const p = line.trim().split(/\s+/);
      if (p.length < 10) continue;
      const l = p[1].split(':');
      const r = p[2].split(':');
      if (l.length !== 2 || r.length !== 2) continue;
      sockets.push({
        localAddr: decodeProcAddress(l[0]),
        localPort: parseInt(l[1], 16),
        remoteAddr: decodeProcAddress(r[0]),
        remotePort: parseInt(r[1], 16),
        state: p[3].toUpperCase(),
        inode: p[9]
      });
    }
  }
  return { readable: readable, sockets: sockets };
}

function isPortListening(port) {
  const p = parseInt(port, 10);
  if (!p) return false;
  try {
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
      for (const line of text.split('\n').slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f.length < 4) continue;
        if (f[3].toUpperCase() !== '0A') continue;
        const l = f[1].split(':');
        if (l.length === 2 && parseInt(l[1], 16) === p) return true;
      }
    }
  } catch (e) {}
  return false;
}

async function listConnections(opts) {
  opts = opts || {};
  const hasT = opts.type !== undefined && opts.type !== null && opts.type !== '';
  const hasN = opts.name !== undefined && opts.name !== null && opts.name !== '';
  if (hasT !== hasN) throw new ControlError('type and name must be provided together', 'EARGS');
  if (hasT) {
    validateType(opts.type);
    validateName(opts.name);
    if (opts.type === 'frps') throw new ControlError('frps admin API is out of scope (frpc-only module)', 'EUNSUPPORTED');
  }
  if (opts.proxy !== undefined && opts.proxy !== null && opts.proxy !== '') validateProxyName(opts.proxy);
  const all = listInstances().filter((i) => i.type === 'frpc');
  const targets = hasT ? all.filter((i) => i.name === opts.name) : all;
  if (hasT && targets.length === 0) throw new ControlError('instance not found: frpc/' + opts.name, 'ENOENT');
  const proc = readProcNetTcp();
  const now = Date.now();
  const connections = [];
  const instanceInfo = [];
  for (const inst of targets) {
    if (!inst.running) {
      instanceInfo.push({ id: inst.id, running: false, proxies: [], note: 'instance not running' });
      continue;
    }
    let confText = '';
    try { confText = fs.readFileSync(confPath('frpc', inst.name), 'utf8'); } catch (e) {}
    let blocks = parseProxyBlocks(confText).blocks.filter((b) => b.name && b.enabled);
    if (opts.proxy) blocks = blocks.filter((b) => b.name === opts.proxy);
    const byPort = new Map();
    for (const b of blocks) {
      if (!b.localPort) continue;
      if (!byPort.has(b.localPort)) byPort.set(b.localPort, []);
      byPort.get(b.localPort).push(b);
    }
    const matched = [];
    for (const s of proc.sockets) {
      if (s.state !== '01') continue; // ESTABLISHED
      const arr = byPort.get(s.localPort);
      if (!arr) continue;
      const names = arr.map((b) => b.name);
      const types = arr.map((b) => b.type || 'tcp');
      const key = inst.id + '|' + s.localPort + '|' + s.remoteAddr + ':' + s.remotePort + '|' + s.inode;
      let first = connFirstSeen.get(key);
      if (!first) { first = now; connFirstSeen.set(key, now); }
      const duration = Math.max(0, Math.floor((now - first) / 1000));
      matched.push({
        instance: inst.id,
        proxies: names,
        proxy: names[0],
        proxy_types: types,
        shared_local_port: names.length > 1,
        local_addr: s.localAddr,
        local_port: s.localPort,
        remote_addr: s.remoteAddr,
        remote_port: s.remotePort,
        state: 'ESTABLISHED',
        inode: s.inode,
        duration_s: duration,
        duration_is_estimate: true
      });
    }
    if (connFirstSeen.size > 4000) {
      const it = connFirstSeen.keys();
      while (connFirstSeen.size > 3000) connFirstSeen.delete(it.next().value);
    }
    matched.sort((a, b) => (a.proxy + '|' + a.remote_addr + ':' + a.remote_port).localeCompare(b.proxy + '|' + b.remote_addr + ':' + b.remote_port));
    for (const c of matched) connections.push(c);
    instanceInfo.push({ id: inst.id, running: true, proxies: blocks.map((b) => ({ name: b.name, type: b.type || null, local_addr: (b.localIP || '127.0.0.1') + ':' + (b.localPort || 0) })) });
  }
  return {
    ok: true, ts: new Date(now).toISOString(),
    available: proc.readable,
    source: 'frpc v0.72.1 admin API has no per-connection endpoint; TCP ESTABLISHED sockets matched from /proc/net/tcp* by proxy localPort (best-effort)',
    exact: false,
    approximate: true,
    duration_note: 'frpc admin API exposes no connection start timestamp; duration_s is measured from the first time this MCP process observed the socket (0 on first sight)',
    reason_if_unavailable: proc.readable ? '' : 'cannot read /proc/net/tcp*',
    instances: instanceInfo,
    connections: connections
  };
}

/* ---------- get_version ---------- */

function getVersion() {
  const prop = readModuleProp();
  const about = getAbout();
  return {
    ok: true,
    module: {
      id: prop.id || 'CHERWIN_FRPC',
      name: prop.name || '',
      version: prop.version || '-',
      versionCode: prop.versionCode || '-'
    },
    frp: {
      frpc: about.frpc || '-',
      frps: about.frps || '-',
      note: 'frpc/frps binaries from fatedier/frp v0.72.1 android_arm64 in bin/'
    },
    node: {
      version: process.version,
      versions: process.versions,
      arch: process.arch,
      platform: process.platform,
      runtime: 'node/ (bundled Termux nodejs-lts 24.24.0 aarch64)'
    },
    ui: about.ui || '-',
    mcp: {
      server: 'cherwin-frpc',
      serverVersion: SERVER_VERSION_FOR_ABOUT,
      protocol: 'Streamable HTTP (JSON-RPC 2.0)',
      tools: ALL_TOOLS.slice()
    },
    ts: new Date().toISOString()
  };
}

const SERVER_VERSION_FOR_ABOUT = '1.4.3';

/* ---------- health ---------- */

function healthCheck(opts) {
  opts = opts || {};
  const hasT = opts.type !== undefined && opts.type !== null && opts.type !== '';
  const hasN = opts.name !== undefined && opts.name !== null && opts.name !== '';
  if (hasT !== hasN) throw new ControlError('type and name must be provided together', 'EARGS');
  let filter = null;
  if (hasT) { validateType(opts.type); validateName(opts.name); filter = { type: opts.type, name: opts.name }; }
  const snap = snapshot();
  let list = snap.instances;
  if (filter) {
    list = list.filter((i) => i.type === filter.type && i.name === filter.name);
    if (list.length === 0) throw new ControlError('instance not found: ' + filter.type + '/' + filter.name, 'ENOENT');
  }
  const checks = [];
  const add = (scope, check, level, ok, detail) => checks.push({ scope, check, level, ok: !!ok, detail: detail || '' });

  // global checks
  add('global', 'module.prop', 'fail', fs.existsSync(MODULE_PROP), fs.existsSync(MODULE_PROP) ? 'readable' : 'module.prop missing');
  add('global', 'frpc_binary', 'fail', fs.existsSync(path.join(BIN_DIR, 'frpc')), fs.existsSync(path.join(BIN_DIR, 'frpc')) ? 'bin/frpc present' : 'bin/frpc missing');
  add('global', 'node_runtime', 'info', !!process.version, 'node ' + process.version + ' (' + process.platform + '/' + process.arch + ')');
  const mcpCfg = readMcpConfig();
  if (mcpCfg.enabled) {
    add('global', 'mcp_listener', 'warn', isPortListening(mcpCfg.port), 'MCP endpoint ' + mcpCfg.bind + ':' + mcpCfg.port + (isPortListening(mcpCfg.port) ? ' listening' : ' not listening'));
  } else {
    add('global', 'mcp_listener', 'info', true, 'MCP disabled');
  }

  const instances = [];
  for (const inst of list) {
    const before = checks.length;
    const id = inst.id;
    const confFile = confPath(inst.type, inst.name);
    add(id, 'config_file', 'fail', fs.existsSync(confFile), 'conf/' + inst.type + '/' + inst.name + '.toml');
    if (inst.running) {
      add(id, 'process', 'fail', true, 'running pid ' + inst.pid);
      if (inst.type === 'frpc') {
        const connected = inst.conn === 'connected' || inst.conn === 'running';
        add(id, 'frps_connectivity', 'fail', connected, 'connection state: ' + (inst.conn || 'unknown'));
        if (inst.entries && inst.entries.length) {
          const notOnline = inst.entries.filter((e) => e.state !== 'online');
          add(id, 'proxies', notOnline.length ? 'warn' : 'fail', notOnline.length === 0,
            inst.entries.length + ' entries, online ' + (inst.entries.length - notOnline.length) +
            (notOnline.length ? ', not online: ' + notOnline.map((e) => e.name + '(' + e.state + ')').join(',') : ''));
        }
      }
      if (inst.webport) {
        const listening = isPortListening(inst.webport);
        add(id, 'port_listen', 'fail', listening, (inst.type === 'frpc' ? 'webServer.port ' : 'bindPort ') + inst.webport + (listening ? ' listening' : ' not listening'));
      } else {
        add(id, 'port_listen', 'info', true, inst.type === 'frpc' ? 'webServer.port not configured (optional)' : 'no port info');
      }
    } else if (inst.autostart) {
      add(id, 'process', 'fail', false, 'autostart=true but instance is not running');
    } else {
      add(id, 'process', 'info', true, 'stopped (autostart=false)');
    }
    const mine = checks.slice(before);
    const failed = mine.filter((c) => c.level === 'fail' && !c.ok).length;
    const warned = mine.filter((c) => c.level === 'warn' && !c.ok).length;
    instances.push({
      id: id, type: inst.type, name: inst.name, running: !!inst.running,
      autostart: !!inst.autostart, conn: inst.conn || '',
      status: failed ? 'unhealthy' : (warned ? 'degraded' : 'healthy'),
      checks: mine
    });
  }
  const failed = checks.filter((c) => c.level === 'fail' && !c.ok).length;
  const warned = checks.filter((c) => c.level === 'warn' && !c.ok).length;
  const status = failed ? 'unhealthy' : (warned ? 'degraded' : 'healthy');
  return {
    ok: failed === 0,
    status: status,
    healthy: failed === 0,
    ts: new Date().toISOString(),
    summary: { total_checks: checks.length, failed: failed, warnings: warned },
    global: checks.filter((c) => c.scope === 'global'),
    instances: instances
  };
}

/* ---------- verify_config ---------- */

function verifyConfigInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ControlError('arguments must be an object', 'EARGS');
  const keys = Object.keys(input);
  for (const k of keys) if (!['type', 'content', 'name'].includes(k)) throw new ControlError('unexpected argument: ' + k, 'EARGS');
  const type = validateType(input.type);
  const hasContent = input.content !== undefined && input.content !== null;
  const hasName = input.name !== undefined && input.name !== null && input.name !== '';
  if (hasContent === hasName) throw new ControlError('provide exactly one of content or name', 'EARGS');
  let content, source, name;
  if (hasContent) {
    if (typeof input.content !== 'string') throw new ControlError('content must be a string', 'EARGS');
    if (input.content.includes('\u0000')) throw new ControlError('content contains NUL byte', 'EARGS');
    if (Buffer.byteLength(input.content, 'utf8') > MAX_CONFIG_BYTES) throw new ControlError('config too large (max ' + MAX_CONFIG_BYTES + ' bytes)', 'EARGS');
    content = input.content;
    source = 'content';
  } else {
    name = validateName(input.name);
    source = 'config';
    const file = confPath(type, name);
    if (!fs.existsSync(file)) throw new ControlError('instance not found: ' + type + '/' + name, 'ENOENT');
    content = fs.readFileSync(file, 'utf8');
  }
  const r = verifyContent(type, content);
  return {
    ok: true, type: type, source: source, name: name || undefined,
    valid: !!r.ok, error: r.ok ? '' : redactSecretsInText(r.error || 'invalid config')
  };
}

/* ---------- diag 诊断包 ---------- */

function tarHeader(name, size, mtime) {
  const buf = Buffer.alloc(512);
  const nb = Buffer.from(name, 'utf8');
  nb.copy(buf, 0, 0, Math.min(nb.length, 99));
  buf.write('0000644\u0000', 100, 8, 'ascii');
  buf.write('0000000\u0000', 108, 8, 'ascii');
  buf.write('0000000\u0000', 116, 8, 'ascii');
  buf.write(size.toString(8).padStart(11, '0') + '\u0000', 124, 12, 'ascii');
  buf.write(Math.floor(mtime / 1000).toString(8).padStart(11, '0') + '\u0000', 136, 12, 'ascii');
  buf.fill(0x20, 148, 156);
  buf.write('0', 156, 1, 'ascii');
  buf.write('ustar\u0000', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  buf.write('root', 265, 4, 'ascii');
  buf.write('root', 297, 4, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, '0') + '\u0000 ', 148, 8, 'ascii');
  return buf;
}

function makeTarGz(entries, mtime) {
  const chunks = [];
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    chunks.push(tarHeader(e.name, data.length, mtime));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
}

function pruneOldDirEntries(dir, keep, filterFn) {
  let names = [];
  try { names = fs.readdirSync(dir).filter(filterFn || (() => true)); } catch (e) { return; }
  names.sort();
  while (names.length > keep) {
    const n = names.shift();
    try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); } catch (e) {}
  }
}

function createDiagBundle() {
  const now = new Date();
  const ts = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const mv = moduleVersionStr().replace(/^v/, '');
  const entries = [];
  const add = (name, data) => entries.push({ name: name, data: Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8') });

  const ver = getVersion();
  add('info.json', JSON.stringify({ created_at: now.toISOString(), version: ver, module_dir: MODDIR }, null, 2) + '\n');
  for (const f of ['module.prop', 'update.json']) {
    try { add(f, fs.readFileSync(path.join(MODDIR, f), 'utf8')); } catch (e) {}
  }
  for (const rel of ['conf/settings.conf', 'conf/autostart.conf']) {
    try { add(rel, redactSecretsInText(fs.readFileSync(path.join(MODDIR, rel), 'utf8'))); } catch (e) {}
  }
  try {
    let mcpTxt = fs.readFileSync(MCP_CONF_FILE, 'utf8');
    const mcpCfg = readMcpConfig();
    if (mcpCfg.token) mcpTxt = mcpTxt.split(mcpCfg.token).join(REDACTED);
    mcpTxt = mcpTxt.replace(/^token=.*$/m, 'token=' + REDACTED);
    add('conf/mcp.conf', redactSecretsInText(mcpTxt));
  } catch (e) {}
  for (const [type, dir] of [['frpc', FRPC_CONF_DIR], ['frps', FRPS_CONF_DIR]]) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.toml')).sort(); } catch (e) {}
    for (const n of names) {
      try {
        const txt = fs.readFileSync(path.join(dir, n), 'utf8');
        add('conf/' + type + '/' + n, redactSecretsInText(redactToml(txt)));
      } catch (e) {}
    }
  }
  try {
    const snap = snapshot();
    add('state/snapshot.json', JSON.stringify(snap, null, 2) + '\n');
  } catch (e) {
    add('state/snapshot.json', JSON.stringify({ error: redactSecretsInText(String(e.message || e)) }) + '\n');
  }
  // logs (tail capped each, redacted)
  const logFiles = [];
  try {
    for (const n of fs.readdirSync(LOG_DIR)) {
      if (!n.endsWith('.log')) continue;
      logFiles.push(n);
    }
  } catch (e) {}
  logFiles.sort((a, b) => (a === 'service.log' ? -1 : b === 'service.log' ? 1 : a === 'webui.log' ? -1 : b === 'webui.log' ? 1 : a.localeCompare(b)));
  for (const n of logFiles) {
    try {
      const t = tailFile(path.join(LOG_DIR, n), 400, DIAG_LOG_MAX_BYTES);
      add('logs/' + n, redactSecretsInText(t.text) + '\n');
    } catch (e) {}
  }
  const tgz = makeTarGz(entries, now.getTime());
  ensureDir(DIAG_DIR);
  try { fs.chmodSync(DIAG_DIR, 0o700); } catch (e) {}
  let fname = 'diag-v' + mv + '-' + ts + '.tar.gz';
  let dest = path.join(DIAG_DIR, fname);
  let n = 1;
  while (fs.existsSync(dest)) { n++; fname = 'diag-v' + mv + '-' + ts + '-' + n + '.tar.gz'; dest = path.join(DIAG_DIR, fname); }
  fs.writeFileSync(dest, tgz, { mode: 0o600 });
  try { fs.chmodSync(dest, 0o600); } catch (e) {}
  pruneOldDirEntries(DIAG_DIR, DIAG_KEEP_MAX, (x) => /^diag-.*\.tar\.gz$/.test(x));
  const manifest = entries.map((e) => ({ name: e.name, bytes: Buffer.isBuffer(e.data) ? e.data.length : Buffer.byteLength(String(e.data), 'utf8') }));
  return {
    ok: true,
    file: path.relative(MODDIR, dest).split(path.sep).join('/'),
    bytes: tgz.length,
    sha256: crypto.createHash('sha256').update(tgz).digest('hex'),
    created_at: now.toISOString(),
    entries: manifest,
    redaction: 'frp auth.token/secretKey/password/httpPassword and MCP token are replaced with ' + REDACTED + ' in configs and logs',
    note: 'diagnostic bundle stays inside the module directory; logs are tail-capped at ' + DIAG_LOG_MAX_BYTES + ' bytes each'
  };
}

/* ---------- backup / restore ---------- */

function timestampIdPrefix() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function configFileList() {
  const rels = [];
  for (const type of ['frpc', 'frps']) {
    const dir = type === 'frpc' ? FRPC_CONF_DIR : FRPS_CONF_DIR;
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.toml')).sort(); } catch (e) {}
    for (const n of names) {
      const base = n.slice(0, -5);
      if (!NAME_RE.test(base)) continue;
      rels.push('conf/' + type + '/' + n);
    }
  }
  for (const f of ['conf/autostart.conf', 'conf/settings.conf']) {
    if (fs.existsSync(path.join(MODDIR, f))) rels.push(f);
  }
  return rels;
}

function backupConfigs(prefix) {
  prefix = prefix === 'pre' ? 'pre' : 'conf';
  const ts = timestampIdPrefix();
  ensureDir(BACKUP_DIR);
  try { fs.chmodSync(BACKUP_DIR, 0o700); } catch (e) {}
  let id = prefix + '-' + ts;
  let n = 1;
  while (fs.existsSync(path.join(BACKUP_DIR, id))) { n++; id = prefix + '-' + ts + '-' + n; }
  const base = path.join(BACKUP_DIR, id);
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const files = [];
  const rels = configFileList();
  for (const rel of rels) {
    const src = path.join(MODDIR, rel);
    let buf;
    try { buf = fs.readFileSync(src); } catch (e) { continue; }
    const dst = path.join(base, rel);
    ensureDir(path.dirname(dst));
    fs.writeFileSync(dst, buf, { mode: 0o600 });
    files.push({ path: rel, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
  }
  const manifest = {
    id: id,
    created_at: new Date().toISOString(),
    prefix: prefix,
    files: files,
    excluded: ['conf/mcp.conf (MCP token/config intentionally excluded from snapshots to avoid token rollback lockout)']
  };
  fs.writeFileSync(path.join(base, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  pruneOldDirEntries(BACKUP_DIR, BACKUP_KEEP_MAX, (x) => /^(conf|pre)-\d{8}-\d{6}(?:-\d+)?$/.test(x));
  return {
    ok: true, id: id, path: 'backups/' + id, created_at: manifest.created_at,
    count: files.length, files: files,
    excluded: manifest.excluded
  };
}

function isValidBackupRel(rel) {
  if (typeof rel !== 'string') return false;
  if (/^conf\/(frpc|frps)\/[A-Za-z0-9_\-\u4e00-\u9fff]{1,32}\.toml$/.test(rel)) return true;
  return rel === 'conf/autostart.conf' || rel === 'conf/settings.conf';
}

function readBackup(id) {
  if (typeof id !== 'string' || !BACKUP_ID_RE.test(id)) {
    throw new ControlError('invalid backup id (expected conf-YYYYMMDD-HHMMSS or pre-YYYYMMDD-HHMMSS)', 'EARGS');
  }
  const base = path.join(BACKUP_DIR, id);
  const manifestFile = path.join(base, 'manifest.json');
  if (!fs.existsSync(manifestFile)) throw new ControlError('backup not found: ' + id, 'ENOENT');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch (e) {
    throw new ControlError('backup manifest invalid: ' + id, 'EBACKUP');
  }
  if (!manifest || manifest.id !== id || !Array.isArray(manifest.files)) {
    throw new ControlError('backup manifest corrupted: ' + id, 'EBACKUP');
  }
  const files = [];
  for (const f of manifest.files) {
    if (!f || !isValidBackupRel(f.path)) throw new ControlError('backup contains disallowed path: ' + (f && f.path), 'EBACKUP');
    const src = path.join(base, f.path);
    const rel = path.relative(base, src);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new ControlError('backup path escapes snapshot dir', 'EBACKUP');
    if (!fs.existsSync(src)) throw new ControlError('backup file missing: ' + f.path, 'EBACKUP');
    files.push({ path: f.path, content: fs.readFileSync(src) });
  }
  return { id: id, manifest: manifest, base: base, files: files };
}

function availableBackupIds() {
  try {
    return fs.readdirSync(BACKUP_DIR).filter((n) => BACKUP_ID_RE.test(n)).sort().slice(-10);
  } catch (e) { return []; }
}

function restoreBackup(id, opts) {
  opts = opts || {};
  const restart = opts.restart === true;
  const snap = readBackup(id);

  // pre-validate all TOML entries before touching anything
  for (const f of snap.files) {
    const m = /^conf\/(frpc|frps)\/([A-Za-z0-9_\-\u4e00-\u9fff]{1,32})\.toml$/.exec(f.path);
    if (!m) continue;
    const text = f.content.toString('utf8');
    const r = verifyContent(m[1], text);
    if (!r.ok) throw new ControlError('snapshot contains invalid TOML: ' + f.path + ': ' + redactSecretsInText(r.error), 'EINVALID_BACKUP');
  }

  const target = new Map();
  for (const f of snap.files) target.set(f.path, f.content);

  const currentRels = [];
  for (const type of ['frpc', 'frps']) {
    const dir = type === 'frpc' ? FRPC_CONF_DIR : FRPS_CONF_DIR;
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.toml')); } catch (e) {}
    for (const n of names) currentRels.push('conf/' + type + '/' + n);
  }
  for (const f of ['conf/autostart.conf', 'conf/settings.conf']) {
    if (fs.existsSync(path.join(MODDIR, f))) currentRels.push(f);
  }

  const toRemove = currentRels.filter((rel) => !target.has(rel));
  const restored = [];
  for (const f of snap.files) {
    const cur = fs.existsSync(path.join(MODDIR, f.path)) ? fs.readFileSync(path.join(MODDIR, f.path)) : null;
    if (!cur || !cur.equals(f.content)) restored.push(f.path);
  }

  // affected running instances: config changed or removed
  const running = listInstances().filter((i) => i.running);
  const stopped = [];
  const restartCandidates = [];
  const changedSet = new Set(restored.concat(toRemove));
  for (const inst of running) {
    const rel = 'conf/' + inst.type + '/' + inst.name + '.toml';
    if (changedSet.has(rel) || target.has(rel)) {
      if (changedSet.has(rel)) {
        try {
          doAction('stop', inst.type, inst.name);
          stopped.push(inst.id);
          if (target.has(rel)) restartCandidates.push({ type: inst.type, name: inst.name });
        } catch (e) {}
      }
    }
  }

  // safety backup of current state before writing
  const pre = backupConfigs('pre');

  for (const f of snap.files) {
    const dst = path.join(MODDIR, f.path);
    writeAtomic(dst, f.content, 0o600);
  }
  const removed = [];
  for (const rel of toRemove) {
    const abs = path.join(MODDIR, rel);
    try { fs.unlinkSync(abs); removed.push(rel); } catch (e) {}
    const m = /^conf\/(frpc|frps)\/([A-Za-z0-9_\-\u4e00-\u9fff]{1,32})\.toml$/.exec(rel);
    if (m) { try { fs.unlinkSync(path.join(RUN_DIR, m[1] + '-' + m[2] + '.pid')); } catch (e) {} }
  }

  const restarted = [];
  const restartErrors = [];
  if (restart) {
    for (const c of restartCandidates) {
      try {
        doAction('start', c.type, c.name);
        restarted.push(c.type + '-' + c.name);
      } catch (e) {
        restartErrors.push({ instance: c.type + '-' + c.name, error: redactSecretsInText(e.message) });
      }
    }
  }

  return {
    ok: true,
    restored_from: snap.id,
    pre_restore_backup: pre.id,
    restored_files: restored,
    removed_files: removed,
    stopped: stopped,
    restarted: restarted,
    restart_errors: restartErrors,
    restarted_requested: restart,
    note: 'mcp.conf is not part of snapshots/restore; affected running instances were stopped' +
      (restart ? '; instances with restored configs restarted' : '; pass restart:true to restart them automatically')
  };
}

module.exports = {
  MODDIR, CONF_DIR, FRPC_CONF_DIR, FRPS_CONF_DIR, RUN_DIR, LOG_DIR, BIN_DIR,
  AUTOSTART_FILE, SETTINGS_FILE, MCP_CONF_FILE, WEBUI_PID_FILE, WEBUI_LOG,
  ALL_TOOLS, DEFAULT_MCP_PORT, DEFAULT_MCP_BIND, MAX_CONFIG_BYTES,
  ControlError, validateType, validateName, confPath,
  listInstances, snapshot, status, isRunning,
  startInstance: (t, n) => doAction('start', t, n),
  stopInstance: (t, n) => doAction('stop', t, n),
  restartInstance: (t, n) => doAction('restart', t, n),
  reloadInstance,
  getConfig, saveConfig, addConfig, updateConfig, deleteConfig,
  setAutostart, getAutostart, bulkAction, readTemplate, createInstance, renameInstance,
  getLogs, clearLog,
  getSettings, saveSettings,
  readMcpConfig, saveMcpConfig, validToken,
  getAbout, reloadServerIfRunning,
  getProxyStats, listConnections, setProxyEnabled, getVersion, healthCheck, verifyConfigInput,
  createDiagBundle, backupConfigs, restoreBackup, parseProxyBlocks,
  redactToml, redactSecretsInText, verifyContent, tomlGet
};
