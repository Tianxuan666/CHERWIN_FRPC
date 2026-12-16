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
const SERVER_VERSION = '1.4.3';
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
  },
  get_proxy_stats: {
    description: '查询 frpc 实例经 webServer admin API（frp v0.72.1 GET /api/status）返回的每个代理运行状态（status/err/local_addr/remote_addr），合并配置中 [[proxies]] 的 enabled 标志。注意：v0.72.1 frpc admin API 不提供流量字节/连接数计数器（仅 frps dashboard 有，超出本 frpc-only 模块范围），cur_conns/traffic_in_bytes/traffic_out_bytes 恒为 null 并在 stats_reason 说明。可选 type+name 限定实例、proxy 限定代理名。',
    inputSchema: {
      type: 'object',
      properties: {
        type: TYPE_SCHEMA, name: NAME_SCHEMA,
        proxy: { type: 'string', description: '可选：只返回指定代理名的条目' }
      },
      additionalProperties: false
    }
  },
  list_connections: {
    description: '列出每个启用代理当前的活动连接（best-effort）：frp v0.72.1 frpc admin API 无连接列表端点，本工具读取 /proc/net/tcp* 的 ESTABLISHED 套接字并按代理 localPort 匹配，返回来源 IP/端口、承载代理、duration_s（首次被本进程观察到起算的近似值，非真实建立时间）。共享端口的多个代理会在 proxies[] 同时列出；属近似数据（exact=false）。可选 type+name / proxy 过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        type: TYPE_SCHEMA, name: NAME_SCHEMA,
        proxy: { type: 'string', description: '可选：只列出指定代理名的连接' }
      },
      additionalProperties: false
    }
  },
  set_proxy_enabled: {
    description: '隧道级启用/停用单个 [[proxies]] 条目（仅 frpc）：利用 frp v0.72.1 ProxyBaseConfig 原生 enabled 字段（enabled=false 表示停用该代理），TOML 块内写入 enabled=… → frpc verify → 原子保存；若实例运行中则执行该实例 reload 生效，reload 失败会回滚配置文件。不影响实例进程与其它代理。副作用：修改实例 TOML 内容（多一行 enabled = false/true），需实例启用 webServer 才能热重载。',
    inputSchema: {
      type: 'object',
      properties: {
        type: TYPE_SCHEMA, name: NAME_SCHEMA,
        proxy: { type: 'string', minLength: 1, maxLength: 64, description: '[[proxies]] 条目的 name 值' },
        enabled: { type: 'boolean', description: 'true=启用该代理，false=停用该代理' }
      },
      required: ['type', 'name', 'proxy', 'enabled'], additionalProperties: false
    }
  },
  get_version: {
    description: '返回模块版本（module.prop）、frpc/frps 二进制版本（bin/frpc -v、bin/frps -v）、Node 运行时版本与架构、MCP server 版本与工具总数，排障用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  health: {
    description: '一键健康自检：检查模块文件、frpc 二进制、MCP 监听端口，以及每个实例的配置文件、进程存活（autostart=true 但未运行判 fail）、frpc→frps 连接状态、代理条目是否 online、webServer/bind 端口是否在监听。返回逐项 checks + 每实例 status（healthy/degraded/unhealthy）+ 总体 status；只读。可选 type+name 只检查单个实例。',
    inputSchema: {
      type: 'object',
      properties: { type: TYPE_SCHEMA, name: NAME_SCHEMA },
      additionalProperties: false
    }
  },
  verify_config: {
    description: '配置校验/预览：用模块内置 frp v0.72.1 的 verify 校验 type（frpc|frps）配置。传 content 校验待写入内容（≤128KB，不落盘）；或传 name 校验已有 conf/<type>/<name>.toml。返回 {valid:true|false, error?}，不会修改任何文件。content 与 name 只能二选一。',
    inputSchema: {
      type: 'object',
      properties: {
        type: TYPE_SCHEMA,
        content: { type: 'string', description: '待校验的 TOML 文本（与 name 二选一）' },
        name: NAME_SCHEMA
      },
      required: ['type'], additionalProperties: false
    }
  },
  diag: {
    description: '导出脱敏诊断包（.tar.gz）到模块 log/diag/ 目录：含 info.json、module.prop/update.json、脱敏后的 conf 配置（frp token/secretKey/password/httpPassword 与 MCP token → ***REDACTED***）、快照 JSON、service/webui/实例日志尾部（每文件≤64KB，密钥脱敏）。返回相对路径 file、大小、sha256 与内容清单 entries；文件保留在模块目录（仅保留最近 10 个），不写任意路径。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  backup: {
    description: '给模块配置目录打快照：保存 conf/frpc/*.toml、conf/frps/*.toml、conf/autostart.conf、conf/settings.conf 到 backups/<id>/（id 形如 conf-YYYYMMDD-HHMMSS，保留最近 30 个；conf/mcp.conf 特意排除以防 token 回滚锁死）。返回 id、路径、文件清单与 sha256。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  restore: {
    description: '回滚配置到指定快照 id（backup 返回的 conf-… 或自动 pre-… 快照）：先校验快照内全部 TOML 并自动生成 pre-restore 快照，再恢复/删除实例配置与 autostart.conf/settings.conf（不含 mcp.conf）。配置发生变化的运行中实例会先被停止；restart=true 时自动重新启动快照中仍存在的实例。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '快照 id，如 conf-20261216-200000 或 pre-20261216-200001' },
        restart: { type: 'boolean', description: '回滚后是否自动重启仍存在的原运行实例（默认 false）' }
      },
      required: ['id'], additionalProperties: false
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
    case 'get_proxy_stats': {
      assertKeys(args, ['type', 'name', 'proxy']);
      return await svc.getProxyStats(args);
    }
    case 'list_connections': {
      assertKeys(args, ['type', 'name', 'proxy']);
      return await svc.listConnections(args);
    }
    case 'set_proxy_enabled': {
      assertKeys(args, ['type', 'name', 'proxy', 'enabled']);
      const type = svc.validateType(reqString(args, 'type'));
      const nm = svc.validateName(reqString(args, 'name'));
      const proxy = reqString(args, 'proxy');
      if (typeof args.enabled !== 'boolean') throw new svc.ControlError('enabled must be a boolean', 'EARGS');
      return svc.setProxyEnabled(type, nm, proxy, args.enabled);
    }
    case 'get_version': {
      assertKeys(args, []);
      return svc.getVersion();
    }
    case 'health': {
      assertKeys(args, ['type', 'name']);
      return svc.healthCheck({ type: args.type, name: args.name });
    }
    case 'verify_config': {
      assertKeys(args, ['type', 'content', 'name']);
      return svc.verifyConfigInput(args);
    }
    case 'diag': {
      assertKeys(args, []);
      return svc.createDiagBundle();
    }
    case 'backup': {
      assertKeys(args, []);
      return svc.backupConfigs('conf');
    }
    case 'restore': {
      assertKeys(args, ['id', 'restart']);
      const id = reqString(args, 'id');
      const restart = optBoolean(args, 'restart');
      return svc.restoreBackup(id, { restart: restart === true });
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
