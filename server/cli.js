#!/usr/bin/env node
'use strict';
/*
 * CHERWIN_FRPC CLI helper（供 KernelSU WebUI 通过 ksu.exec 调用，也用于排障脚本）
 * 仅暴露固定子命令，不接受任意 shell / 任意路径。
 *
 *   node server/cli.js mcp-ensure
 *   node server/cli.js mcp-get
 *   node server/cli.js mcp-set <base64(JSON)>
 *   node server/cli.js snapshot
 *   node server/cli.js status
 *   node server/cli.js settings-get
 *   node server/cli.js settings-set <base64(JSON)>
 *   node server/cli.js about
 */
const svc = require('./controlService');

function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function fail(e) {
  const msg = e && e.message ? e.message : String(e);
  out({ ok: false, error: msg, code: (e && e.code) || 'EINVAL' });
  process.exit(1);
}

function decodeB64Json(arg) {
  if (!arg) throw new svc.ControlError('missing base64 JSON argument', 'EARGS');
  let text;
  try {
    text = Buffer.from(arg, 'base64').toString('utf8');
  } catch (e) {
    throw new svc.ControlError('invalid base64 argument', 'EARGS');
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new svc.ControlError('invalid JSON argument', 'EARGS');
  }
}

function main() {
  const cmd = process.argv[2];
  try {
    switch (cmd) {
      case 'mcp-ensure': {
        const cfg = svc.readMcpConfig(true);
        out({ ok: true, enabled: cfg.enabled, bind: cfg.bind, port: cfg.port, tools: cfg.tools.length });
        break;
      }
      case 'mcp-get': {
        const cfg = svc.readMcpConfig(true);
        out({ ok: true, config: cfg, all_tools: svc.ALL_TOOLS });
        break;
      }
      case 'mcp-set': {
        const input = decodeB64Json(process.argv[3]);
        const cfg = svc.saveMcpConfig(input);
        const signaled = svc.reloadServerIfRunning();
        out({ ok: true, config: cfg, signaled });
        break;
      }
      case 'snapshot':
        out(Object.assign({ ok: true }, svc.snapshot()));
        break;
      case 'status':
        out(Object.assign({ ok: true }, svc.status()));
        break;
      case 'settings-get':
        out({ ok: true, settings: svc.getSettings() });
        break;
      case 'settings-set': {
        const input = decodeB64Json(process.argv[3]);
        out(svc.saveSettings(input));
        break;
      }
      case 'about':
        out({ ok: true, about: svc.getAbout() });
        break;
      default:
        out({
          ok: false,
          error: 'usage: cli.js {mcp-ensure|mcp-get|mcp-set <b64json>|snapshot|status|settings-get|settings-set <b64json>|about}'
        });
        process.exit(2);
    }
  } catch (e) {
    fail(e);
  }
}

main();
