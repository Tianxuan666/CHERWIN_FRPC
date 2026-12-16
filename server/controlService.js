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
  'start', 'stop', 'restart', 'reload',
  'add_config', 'update_config', 'rename_instance', 'delete_config'
];
/* v1.4.1 及更早的默认工具全集（升级时仅当用户配置正好等于该全集才自动补齐新工具，自定义子集保持不变） */
const LEGACY_TOOLS_V141 = [
  'list_instances', 'snapshot', 'status', 'get_config', 'get_logs',
  'start', 'stop', 'restart', 'reload',
  'add_config', 'update_config', 'delete_config'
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
  if (tools.length === LEGACY_TOOLS_V141.length && LEGACY_TOOLS_V141.every((t) => tools.includes(t))) {
    tools = ALL_TOOLS.slice(); // v1.4.1 默认 12 工具全集 -> 自动升级到 15 工具全集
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
    ui: 'v1.4.2',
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
  redactToml, redactSecretsInText, verifyContent, tomlGet
};
