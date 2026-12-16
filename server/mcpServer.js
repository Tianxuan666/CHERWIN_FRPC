'use strict';
/*
 * CHERWIN_FRPC 内嵌 MCP 服务器（Streamable HTTP，JSON 响应模式）
 * ---------------------------------------------------------------
 * 端点：POST /mcp
 * 鉴权：Authorization: Bearer <conf/mcp.conf 中的 token>（强制）
 * 协议：JSON-RPC 2.0；支持 initialize / notifications/initialized / ping /
 *       tools/list / tools/call。只暴露白名单工具，绝不提供任意 shell 或任意文件访问。
 */
const crypto = require('crypto');
const svc = require('./controlService');

const SERVER_NAME = 'cherwin-frpc';
const SERVER_VERSION = '1.4.2';
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const TYPE_SCHEMA = { type: 'string', enum: ['frpc', 'frps'], description: '实例类型：frpc 或 frps' };
const NAME_SCHEMA = {
  type: 'string', minLength: 1, maxLength: 32,
  description: '实例名（仅字母/数字/_/-/中文，1-32 字符；不允许路径分隔符或 ..）'
};

const TOOL_DEFS = {
  list_instances: {
    description: '列出全部 frpc/frps 实例（名称、类型、运行状态、自启、配置相对路径）。不返回配置内容或任何密钥。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  snapshot: {
    description: '获取全部实例的实时快照：运行状态、PID、连接状态、运行时长、内存、webServer 端口、[[proxies]]/[[visitors]] 条目状态。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  status: {
    description: '获取实例状态摘要（总数/运行/停止 + 每个实例状态）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  get_config: {
    description: '读取指定实例的 TOML 配置。敏感字段（auth.token / secretKey / password 等）会脱敏为 ***REDACTED***，不会返回真实密钥。',
    inputSchema: {
      type: 'object',
      properties: { type: TYPE_SCHEMA, name: NAME_SCHEMA },
      required: ['type', 'name'], additionalProperties: false
    }
  },
  get_logs: {
    description: '读取日志尾部（限长：默认 80 行、最多 200 行、最多 32KB）。target 为 "service"（守护日志）或 "<frpc|frps>-<name>"（实例日志），也可用 type+name。日志中的已知密钥会被脱敏。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '"service" 或 "<frpc|frps>-<name>"' },
        type: TYPE_SCHEMA,
        name: NAME_SCHEMA,
        lines: { type: 'integer', minimum: 1, maximum: 200, description: '尾部行数（默认 80，最大 200）' },
        max_bytes: { type: 'integer', minimum: 256, maximum: 32768, description: '输出字节上限（最大 32768）' }
      },
      additionalProperties: false
    }
  },
  get_autostart: {
    description: '读取开机自启（autostart）标志。底层为模块 conf/autostart.conf（每行 frpc|<name> / frps|<name>，文件不存在时默认全部自启）。不传参数返回全部实例；传 type+name 返回单个实例。',
    inputSchema: {
      type: 'object',
      properties: { type: TYPE_SCHEMA, name: NAME_SCHEMA },
      additionalProperties: false
    }
  },
  set_autostart: {
    description: '设置指定实例的开机自启（autostart）标志：enabled=true 加入 conf/autostart.conf，false 从其中移除。实例必须存在；仅修改该实例的条目，不改配置文件内容。',
    inputSchema: {
      type: 'object',
      properties: {
        type: TYPE_SCHEMA, name: NAME_SCHEMA,
        enabled: { type: 'boolean', description: 'true=开机自启，false=取消开机自启' }
      },
      required: ['type', 'name', 'enabled'], additionalProperties: false
    }
  },
  start: {
    description: '启动指定实例（调用模块内 frpctl start，参数经过严格校验）。',
    inputSchema: {
      type: 'object', properties: { type: TYPE_SCHEMA, name: NAME_SCHEMA },
      required: ['type', 'name'], additionalProperties: false
    }
  },
  stop: {
    description: '停止指定实例。',
    inputSchema: {
      type: 'object', properties: { type: TYPE_SCHEMA, name: NAME_SCHEMA },
      required: ['type', 'name'], additionalProperties: false
    }
  },
  restart: {
    description: '重启指定实例。',
    inputSchema: {
      type: 'object', properties: { type: TYPE_SCHEMA, name: NAME_SCHEMA },
      required: ['type', 'name'], additionalProperties: false
    }
  },
  reload: {
    description: '按目标实例热重载：仅对指定的 frpc 实例执行 frpc reload -c conf/frpc/<name>.toml（使用该实例自己的 webServer admin API，不影响其它实例）；frps 不支持热重载请用 restart；未运行时回退为 start。',
    inputSchema: {
      type: 'object', properties: { type: TYPE_SCHEMA, name: NAME_SCHEMA },
      required: ['type', 'name'], additionalProperties: false
    }
  },
  add_config: {
    description: '新建实例配置。name 仅允许字母/数字/_/-/中文且不含路径分隔符或 ..；content 为 TOML，写入前用 frp verify 校验，路径限定在模块 conf/<type>/ 目录。content 省略时使用内置模板。',
    inputSchema: {
      type: 'object',
      properties: {
        type: TYPE_SCHEMA, name: NAME_SCHEMA,
        content: { type: 'string', description: '完整 TOML 配置（≤128KB），由 frp verify 校验' },
        autostart: { type: 'boolean', description: '是否加入开机自启（默认 false）' }
      },
      required: ['type', 'name'], additionalProperties: false
    }
  },
  update_config: {
    description: '更新已有实例的 TOML 配置（写入前 frp verify 校验）。若 content 中敏感字段保持 ***REDACTED***，会自动沿用原密钥，便于 get_config→update_config 往返。',
    inputSchema: {
      type: 'object',
      properties: {
        type: TYPE_SCHEMA, name: NAME_SCHEMA,
        content: { type: 'string', description: '完整 TOML 配置（≤128KB）' },
        restart: { type: 'boolean', description: '保存后是否立即 restart（默认 false）' }
      },
      required: ['type', 'name', 'content'], additionalProperties: false
    }
  },
  rename_instance: {
    description: '重命名指定实例：改 conf/<type>/<name>.toml 文件名、同步 conf/autostart.conf 行、重命名实例日志与 PID 文件；运行中会先停止（返回 was_running=true，需要手动 start）。新名称仅字母/数字/_/-/中文，1-32 字符，禁止路径分隔符与 ..。',
    inputSchema: {
      type: 'object',
      properties: {
        type: TYPE_SCHEMA, name: NAME_SCHEMA,
        new_name: { type: 'string', minLength: 1, maxLength: 32, description: '新实例名（同 NAME_SCHEMA 规则）' }
      },
      required: ['type', 'name', 'new_name'], additionalProperties: false
    }
  },
  delete_config: {
    description: '删除指定实例配置（运行中会先 stop，并移出自启动列表）。',
    inputSchema: {
      type: 'object',
      properties: { type: TYPE_SCHEMA, name: NAME_SCHEMA },
      required: ['type', 'name'], additionalProperties: false
    }
  }
};

/* ---------- 参数校验 ---------- */
function assertKeys(args, allowed) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new svc.ControlError('arguments must be an object', 'EARGS');
  }
  for (const k of Object.keys(args)) {
    if (!allowed.includes(k)) throw new svc.ControlError('unexpected argument: ' + k, 'EARGS');
  }
}

function reqString(args, key) {
  if (typeof args[key] !== 'string') throw new svc.ControlError(key + ' must be a string', 'EARGS');
  return args[key];
}

function optBoolean(args, key) {
  if (args[key] === undefined) return undefined;
  if (typeof args[key] !== 'boolean') throw new svc.ControlError(key + ' must be a boolean', 'EARGS');
  return args[key];
}

/* ---------- 工具实现 ---------- */
async function callTool(name, args) {
  args = args || {};
  switch (name) {
    case 'list_instances': {
      assertKeys(args, []);
      return { instances: svc.listInstances() };
    }
    case 'snapshot': {
      assertKeys(args, []);
      return svc.snapshot();
    }
    case 'status': {
      assertKeys(args, []);
      return svc.status();
    }
    case 'get_config': {
      assertKeys(args, ['type', 'name']);
      const type = svc.validateType(reqString(args, 'type'));
      const nm = svc.validateName(reqString(args, 'name'));
      return svc.getConfig(type, nm, { redact: true });
    }
    case 'get_logs': {
      assertKeys(args, ['target', 'type', 'name', 'lines', 'max_bytes']);
      if (args.target !== undefined && typeof args.target !== 'string') {
        throw new svc.ControlError('target must be a string', 'EARGS');
      }
      if (args.type !== undefined) svc.validateType(reqString(args, 'type'));
      if (args.name !== undefined) svc.validateName(reqString(args, 'name'));
      if (args.lines !== undefined && (!Number.isInteger(args.lines) || args.lines < 1)) {
        throw new svc.ControlError('lines must be a positive integer', 'EARGS');
      }
      if (args.max_bytes !== undefined && (!Number.isInteger(args.max_bytes) || args.max_bytes < 256)) {
        throw new svc.ControlError('max_bytes must be an integer >= 256', 'EARGS');
      }
      return svc.getLogs({
        target: args.target, type: args.type, name: args.name,
        lines: args.lines, max_bytes: args.max_bytes
      });
    }
    case 'get_autostart': {
      assertKeys(args, ['type', 'name']);
      return svc.getAutostart(args.type, args.name);
    }
    case 'set_autostart': {
      assertKeys(args, ['type', 'name', 'enabled']);
      const type = svc.validateType(reqString(args, 'type'));
      const nm = svc.validateName(reqString(args, 'name'));
      if (typeof args.enabled !== 'boolean') throw new svc.ControlError('enabled must be a boolean', 'EARGS');
      return svc.setAutostart(type, nm, args.enabled);
    }
    case 'start': case 'stop': case 'restart': case 'reload': {
      assertKeys(args, ['type', 'name']);
      const type = svc.validateType(reqString(args, 'type'));
      const nm = svc.validateName(reqString(args, 'name'));
      if (name === 'start') return svc.startInstance(type, nm);
      if (name === 'stop') return svc.stopInstance(type, nm);
      if (name === 'restart') return svc.restartInstance(type, nm);
      return svc.reloadInstance(type, nm);
    }
    case 'add_config': {
      assertKeys(args, ['type', 'name', 'content', 'autostart']);
      const type = svc.validateType(reqString(args, 'type'));
      const nm = svc.validateName(reqString(args, 'name'));
      if (args.content !== undefined && typeof args.content !== 'string') {
        throw new svc.ControlError('content must be a string', 'EARGS');
      }
      const autostart = optBoolean(args, 'autostart');
      return svc.addConfig(type, nm, args.content, { autostart: autostart === true });
    }
    case 'update_config': {
      assertKeys(args, ['type', 'name', 'content', 'restart']);
      const type = svc.validateType(reqString(args, 'type'));
      const nm = svc.validateName(reqString(args, 'name'));
      const content = reqString(args, 'content');
      const restart = optBoolean(args, 'restart');
      return svc.updateConfig(type, nm, content, { restart: restart === true, restoreSecrets: true });
    }
    case 'rename_instance': {
      assertKeys(args, ['type', 'name', 'new_name']);
      const type = svc.validateType(reqString(args, 'type'));
      const nm = svc.validateName(reqString(args, 'name'));
      const newName = svc.validateName(reqString(args, 'new_name'));
      const r = svc.renameInstance(type, nm, newName);
      return {
        ok: r.ok, type: r.type, from: r.from, to: r.to,
        was_running: r.wasRunning, id: r.id, log: r.log
      };
    }
    case 'delete_config': {
      assertKeys(args, ['type', 'name']);
      const type = svc.validateType(reqString(args, 'type'));
      const nm = svc.validateName(reqString(args, 'name'));
      return svc.deleteConfig(type, nm);
    }
    default:
      throw new svc.ControlError('unknown or disallowed tool: ' + name, 'ETOOL');
  }
}

/* ---------- JSON-RPC ---------- */
function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } }; }

function pickProtocol(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOLS.includes(requested)) return requested;
  return '2025-03-26';
}

function createMcpServer(opts) {
  opts = opts || {};
  const sessions = new Map();

  function allowedTools(mcpCfg) {
    const allow = new Set(Array.isArray(mcpCfg.tools) ? mcpCfg.tools : svc.ALL_TOOLS);
    return Object.keys(TOOL_DEFS).filter((n) => allow.has(n));
  }

  async function handleMessage(msg, mcpCfg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return { error: rpcError(msg && msg.id, -32600, 'Invalid Request') };
    }
    const id = msg.id;
    const isNotification = id === undefined || id === null;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (isNotification) {
      // notifications/initialized, notifications/cancelled 等：异步通知，不需要响应体
      return { notification: true };
    }

    switch (msg.method) {
      case 'initialize': {
        const sid = crypto.randomUUID();
        sessions.set(sid, { created: Date.now(), protocolVersion: pickProtocol(params.protocolVersion) });
        if (sessions.size > 200) {
          const first = sessions.keys().next().value;
          sessions.delete(first);
        }
        return {
          sessionId: sid,
          response: rpcResult(id, {
            protocolVersion: pickProtocol(params.protocolVersion),
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            instructions: 'CHERWIN_FRPC 管理服务器：仅暴露白名单工具（状态/启停/配置/日志）。配置密钥与 token 已脱敏。'
          })
        };
      }
      case 'ping':
        return { response: rpcResult(id, {}) };
      case 'tools/list': {
        const tools = allowedTools(mcpCfg).map((n) => ({
          name: n,
          description: TOOL_DEFS[n].description,
          inputSchema: TOOL_DEFS[n].inputSchema
        }));
        return { response: rpcResult(id, { tools }) };
      }
      case 'tools/call': {
        const toolName = params.name;
        if (typeof toolName !== 'string' || !TOOL_DEFS[toolName]) {
          return { response: rpcError(id, -32602, 'Unknown tool') };
        }
        if (!allowedTools(mcpCfg).includes(toolName)) {
          return {
            response: rpcResult(id, {
              content: [{ type: 'text', text: 'Error: tool not enabled in conf/mcp.conf: ' + toolName }],
              isError: true
            })
          };
        }
        try {
          const result = await callTool(toolName, params.arguments || {});
          const text = JSON.stringify(result, null, 2);
          return { response: rpcResult(id, { content: [{ type: 'text', text }], isError: false }) };
        } catch (e) {
          const message = e && e.message ? e.message : String(e);
          const safe = svc.redactSecretsInText(message);
          return {
            response: rpcResult(id, {
              content: [{ type: 'text', text: 'Error: ' + safe }],
              isError: true
            })
          };
        }
      }
      default:
        return { response: rpcError(id, -32601, 'Method not found: ' + msg.method) };
    }
  }

  /* 处理已解析的 JSON-RPC 负载；返回 {status, headers, body} */
  async function dispatch(payload, mcpCfg) {
    if (Array.isArray(payload)) {
      if (!payload.length) return { status: 400, body: rpcError(null, -32600, 'Invalid Request') };
      const responses = [];
      let sessionId = null;
      for (const item of payload) {
        const r = await handleMessage(item, mcpCfg);
        if (r.sessionId) sessionId = r.sessionId;
        if (r.response) responses.push(r.response);
      }
      const headers = {};
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      if (!responses.length) return { status: 202, headers, body: null };
      return { status: 200, headers, body: responses };
    }
    const r = await handleMessage(payload, mcpCfg);
    if (r.notification) return { status: 202, headers: {}, body: null };
    const headers = {};
    if (r.sessionId) headers['Mcp-Session-Id'] = r.sessionId;
    return { status: 200, headers, body: r.response };
  }

  return { dispatch, handleMessage, allowedTools };
}

/* 常量时间 token 比较 */
function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

module.exports = { TOOL_DEFS, createMcpServer, callTool, tokenMatches, SUPPORTED_PROTOCOLS, SERVER_NAME, SERVER_VERSION };
