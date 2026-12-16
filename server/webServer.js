'use strict';
/*
 * CHERWIN_FRPC Node WebUI + MCP 服务
 * ----------------------------------
 * - 静态页面：GET / （仅回环地址可访问，避免 0.0.0.0 绑定时把管理面板暴露到局域网）
 * - WebUI API：/api/*（仅回环地址，内部复用 controlService）
 * - MCP 端点：POST /mcp（Streamable HTTP，Bearer Token 强制鉴权，限流 + 白名单工具）
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const svc = require('./controlService');
const mcpMod = require('./mcpServer');

const WEBROOT = path.join(svc.MODDIR, 'webroot');
const INDEX_HTML = path.join(WEBROOT, 'index.html');
const MAX_BODY = 512 * 1024;
const LOG_MAX_BYTES = 1024 * 1024;
const ACCESS_LOG_IP_LIMIT = 500;

let mcpServer = null;
let activeHttpServer = null;
let reloadTimer = null;
let accessLogWrites = 0;

function ensureRuntimeDirs() {
  for (const d of [svc.RUN_DIR, svc.LOG_DIR]) {
    try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); } catch (e) {}
  }
}

function logLine(msg) {
  try {
    ensureRuntimeDirs();
    accessLogWrites++;
    if (accessLogWrites % 25 === 0) {
      try {
        const st = fs.statSync(svc.WEBUI_LOG);
        if (st.size > LOG_MAX_BYTES) {
          try { fs.renameSync(svc.WEBUI_LOG, svc.WEBUI_LOG + '.1'); } catch (e) {}
        }
      } catch (e) {}
    }
    const line = '[' + new Date().toISOString() + '] ' + String(msg).replace(/[\r\n]+/g, ' ').slice(0, 600) + '\n';
    fs.appendFileSync(svc.WEBUI_LOG, line, { mode: 0o600 });
  } catch (e) {}
}

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function sendJson(res, status, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  }, headers || {}));
  res.end(body);
}

function sendText(res, status, text, headers) {
  res.writeHead(status, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text)
  }, headers || {}));
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_BODY) {
        fail(new svc.ControlError('request body too large (max ' + MAX_BODY + ' bytes)', 'ETOOBIG'));
        try { req.destroy(); } catch (e) {}
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (e) => fail(e));
    req.on('aborted', () => fail(new svc.ControlError('request aborted', 'EABORT')));
  });
}

/* ---------- 限流：每 IP 固定 60s 窗口 ---------- */
const rateState = new Map();
function checkRate(ip) {
  const max = parseInt(process.env.FRP_MCP_RATE_MAX || '120', 10) || 120;
  const windowMs = 60 * 1000;
  const now = Date.now();
  let st = rateState.get(ip);
  if (!st || now - st.start >= windowMs) {
    st = { start: now, count: 0 };
    rateState.set(ip, st);
    if (rateState.size > ACCESS_LOG_IP_LIMIT) {
      for (const key of rateState.keys()) {
        if (rateState.size <= ACCESS_LOG_IP_LIMIT / 2) break;
        rateState.delete(key);
      }
    }
  }
  st.count++;
  if (st.count > max) {
    const retry = Math.max(1, Math.ceil((st.start + windowMs - now) / 1000));
    return { ok: false, retry };
  }
  return { ok: true, remaining: max - st.count };
}

/* ---------- 认证 ---------- */
function extractBearer(req) {
  const h = req.headers['authorization'];
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

/* ---------- /mcp ---------- */
async function handleMcp(req, res, cfg, url) {
  if (!cfg.enabled) {
    return sendJson(res, 404, { error: 'MCP server is disabled (conf/mcp.conf enabled=0)' });
  }
  if (req.method !== 'POST') {
    const provided = extractBearer(req);
    if (!provided || !mcpMod.tokenMatches(provided, cfg.token)) {
      return sendJson(res, 401, { error: 'unauthorized: Bearer token required' }, { 'WWW-Authenticate': 'Bearer realm="cherwin-frpc-mcp"' });
    }
    return sendJson(res, 405, { error: 'method not allowed: use POST /mcp (Streamable HTTP, JSON response)' }, { Allow: 'POST' });
  }
  const provided = extractBearer(req);
  if (!provided) {
    logLine('MCP 401 (missing token) ip=' + req.socket.remoteAddress);
    return sendJson(res, 401, { error: 'unauthorized: missing Bearer token' }, { 'WWW-Authenticate': 'Bearer realm="cherwin-frpc-mcp"' });
  }
  if (!mcpMod.tokenMatches(provided, cfg.token)) {
    logLine('MCP 401 (bad token) ip=' + req.socket.remoteAddress);
    return sendJson(res, 401, { error: 'unauthorized: invalid Bearer token' }, { 'WWW-Authenticate': 'Bearer realm="cherwin-frpc-mcp"' });
  }
  const rl = checkRate(req.socket.remoteAddress || 'unknown');
  if (!rl.ok) {
    logLine('MCP 429 rate limited ip=' + req.socket.remoteAddress);
    return sendJson(res, 429, { error: 'rate limit exceeded' }, { 'Retry-After': String(rl.retry) });
  }
  let raw;
  try {
    raw = await readBody(req);
  } catch (e) {
    const status = e.code === 'ETOOBIG' ? 413 : 400;
    return sendJson(res, status, { error: e.message });
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (e) {
    return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  let result;
  try {
    result = await mcpServer.dispatch(payload, cfg);
  } catch (e) {
    logLine('MCP dispatch error: ' + (e && e.message));
    return sendJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
  }
  const batch = Array.isArray(payload) ? payload : [payload];
  const rpcMethods = batch.map((m) => {
    if (m && m.method === 'tools/call' && m.params && m.params.name) return 'tools/call:' + m.params.name;
    return m && m.method ? String(m.method) : 'invalid';
  }).join(',');
  logLine('MCP ' + result.status + ' ' + rpcMethods.slice(0, 200) + ' ip=' + req.socket.remoteAddress);
  const headers = Object.assign({}, result.headers || {});
  if (result.status === 202 || result.body === null || result.body === undefined) {
    res.writeHead(202, Object.assign(headers, { 'Content-Length': 0 }));
    res.end();
    return;
  }
  sendJson(res, result.status, result.body, headers);
}

/* ---------- /api 路由 ---------- */
function needString(obj, key) {
  if (!obj || typeof obj[key] !== 'string') throw new svc.ControlError(key + ' must be a string', 'EARGS');
  return obj[key];
}

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const p = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (method === 'GET' && p === '/api/snapshot') {
      return sendJson(res, 200, { ok: true, snapshot: svc.snapshot() });
    }
    if (method === 'GET' && p === '/api/status') {
      return sendJson(res, 200, { ok: true, status: svc.status() });
    }
    if (method === 'GET' && p === '/api/instances') {
      return sendJson(res, 200, { ok: true, instances: svc.listInstances() });
    }
    if (method === 'GET' && p === '/api/config') {
      const out = svc.getConfig(svc.validateType(url.searchParams.get('type') || ''), url.searchParams.get('name') || '', { redact: false });
      return sendJson(res, 200, { ok: true, config: out });
    }
    if (method === 'GET' && p === '/api/template') {
      const content = svc.readTemplate(svc.validateType(url.searchParams.get('type') || ''));
      return sendJson(res, 200, { ok: true, content });
    }
    if (method === 'GET' && p === '/api/logs') {
      const lines = parseInt(url.searchParams.get('lines') || '80', 10) || 80;
      const out = svc.getLogs({
        target: url.searchParams.get('target') || 'service',
        type: url.searchParams.get('type') || undefined,
        name: url.searchParams.get('name') || undefined,
        lines
      });
      return sendJson(res, 200, { ok: true, logs: out });
    }
    if (method === 'GET' && p === '/api/settings') {
      return sendJson(res, 200, { ok: true, settings: svc.getSettings() });
    }
    if (method === 'GET' && p === '/api/mcp') {
      const cfg = svc.readMcpConfig(true);
      return sendJson(res, 200, { ok: true, config: cfg, all_tools: svc.ALL_TOOLS });
    }
    if (method === 'GET' && p === '/api/about') {
      return sendJson(res, 200, { ok: true, about: svc.getAbout() });
    }

    if (method !== 'POST' && method !== 'PUT') {
      return sendJson(res, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET, POST' });
    }

    let body = {};
    const raw = await readBody(req);
    if (raw.trim()) {
      try { body = JSON.parse(raw); } catch (e) {
        return sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      }
    }

    if (p === '/api/action') {
      const action = needString(body, 'action');
      if (action === 'start-all' || action === 'stop-all' || action === 'restart-all') {
        return sendJson(res, 200, Object.assign({ ok: true }, svc.bulkAction(action)));
      }
      const type = svc.validateType(needString(body, 'type'));
      const name = svc.validateName(needString(body, 'name'));
      let out;
      if (action === 'start') out = svc.startInstance(type, name);
      else if (action === 'stop') out = svc.stopInstance(type, name);
      else if (action === 'restart') out = svc.restartInstance(type, name);
      else if (action === 'reload') out = svc.reloadInstance(type, name);
      else throw new svc.ControlError('invalid action: ' + action, 'EACTION');
      return sendJson(res, 200, Object.assign({ ok: true }, out));
    }
    if (p === '/api/autostart') {
      const type = svc.validateType(needString(body, 'type'));
      const name = svc.validateName(needString(body, 'name'));
      if (typeof body.enabled !== 'boolean') throw new svc.ControlError('enabled must be boolean', 'EARGS');
      return sendJson(res, 200, svc.setAutostart(type, name, body.enabled));
    }
    if (p === '/api/config') {
      const type = svc.validateType(needString(body, 'type'));
      const name = svc.validateName(needString(body, 'name'));
      const content = needString(body, 'content');
      if (body.restart === true) {
        const out = svc.updateConfig(type, name, content, { restart: true, restoreSecrets: false });
        return sendJson(res, 200, out);
      }
      const out = svc.updateConfig(type, name, content, { restart: false, restoreSecrets: false });
      return sendJson(res, 200, out);
    }
    if (p === '/api/create') {
      const type = svc.validateType(needString(body, 'type'));
      const name = svc.validateName(needString(body, 'name'));
      return sendJson(res, 200, svc.createInstance(type, name));
    }
    if (p === '/api/rename') {
      const type = svc.validateType(needString(body, 'type'));
      const name = svc.validateName(needString(body, 'name'));
      const newName = svc.validateName(needString(body, 'new_name'));
      return sendJson(res, 200, svc.renameInstance(type, name, newName));
    }
    if (p === '/api/clear-log') {
      return sendJson(res, 200, svc.clearLog(needString(body, 'target')));
    }
    if (p === '/api/settings') {
      const out = svc.saveSettings(body);
      return sendJson(res, 200, out);
    }
    if (p === '/api/mcp') {
      const saved = svc.saveMcpConfig(body);
      sendJson(res, 200, { ok: true, config: saved, reloading: true });
      scheduleReload();
      return;
    }
    return sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    if (e && e.name === 'ControlError') {
      return sendJson(res, 400, { ok: false, error: svc.redactSecretsInText(e.message), code: e.code || 'EINVAL' });
    }
    logLine('API error ' + method + ' ' + p + ': ' + (e && e.message));
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
  }
}

/* ---------- 路由入口 ---------- */
async function onRequest(req, res, cfgRef) {
  const start = Date.now();
  const url = new URL(req.url, 'http://localhost');
  const ip = req.socket.remoteAddress || '';
  res.on('finish', () => {
    if (url.pathname !== '/mcp') {
      logLine('HTTP ' + req.method + ' ' + url.pathname + ' -> ' + res.statusCode + ' ip=' + ip + ' ' + (Date.now() - start) + 'ms');
    }
  });
  const cfg = cfgRef.get();
  try {
    if (url.pathname === '/mcp') {
      return await handleMcp(req, res, cfg, url);
    }
    if (!isLoopback(ip)) {
      if (url.pathname === '/' || url.pathname.startsWith('/api/')) {
        return sendJson(res, 403, { ok: false, error: 'WebUI/API is local-only; use /mcp with Bearer token for remote access' });
      }
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      try {
        const html = fs.readFileSync(INDEX_HTML, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(html)
        });
        res.end(html);
        return;
      } catch (e) {
        return sendText(res, 500, 'WebUI file missing');
      }
    }
    if (url.pathname.startsWith('/api/')) {
      return await handleApi(req, res, url);
    }
    return sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    logLine('request error: ' + (e && e.message));
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
  }
}

/* ---------- 监听 / 重载 ---------- */
let currentCfg = null;

function startHttpServer(cfg) {
  currentCfg = cfg;
  const server = http.createServer((req, res) => onRequest(req, res, { get: () => currentCfg }));
  server.on('clientError', (err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e) {}
  });
  server.on('error', (e) => {
    logLine('HTTP server error: ' + e.message);
  });
  server.listen(cfg.port, cfg.bind, () => {
    logLine('CHERWIN_FRPC web/MCP server listening on http://' + cfg.bind + ':' + cfg.port +
      ' (mcp=' + (cfg.enabled ? 'enabled' : 'disabled') + ', tools=' + cfg.tools.length + ')');
  });
  activeHttpServer = server;
}

function outerCfg() { return currentCfg || svc.readMcpConfig(true); }

function scheduleReload() {
  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    reloadListeners();
  }, 120);
}

function reloadListeners() {
  const cfg = svc.readMcpConfig(true);
  const old = activeHttpServer;
  const startNew = () => startHttpServer(cfg);
  if (!old) { startNew(); return; }
  logLine('reloading listeners -> ' + cfg.bind + ':' + cfg.port + ' (mcp=' + (cfg.enabled ? 'enabled' : 'disabled') + ')');
  try { old.close(() => startNew()); } catch (e) { startNew(); }
  setTimeout(() => {
    try { if (old.closeAllConnections) old.closeAllConnections(); } catch (e) {}
  }, 50);
}

function main() {
  ensureRuntimeDirs();
  const initial = svc.readMcpConfig(true);
  mcpServer = mcpMod.createMcpServer();
  try {
    fs.writeFileSync(svc.WEBUI_PID_FILE, String(process.pid) + '\n', { mode: 0o600 });
  } catch (e) {}
  startHttpServer(initial);
  process.on('SIGHUP', () => { logLine('SIGHUP received, reloading config'); reloadListeners(); });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('uncaughtException', (e) => { logLine('uncaughtException: ' + (e && e.stack || e)); });
  process.on('unhandledRejection', (e) => { logLine('unhandledRejection: ' + (e && e.stack || e)); });
}

function shutdown(sig) {
  logLine('shutting down (' + sig + ')');
  try { fs.unlinkSync(svc.WEBUI_PID_FILE); } catch (e) {}
  try { if (activeHttpServer) activeHttpServer.close(); } catch (e) {}
  setTimeout(() => process.exit(0), 100);
  process.exit(0);
}

if (require.main === module) main();

module.exports = { isLoopback, checkRate, main, scheduleReload, reloadListeners };
