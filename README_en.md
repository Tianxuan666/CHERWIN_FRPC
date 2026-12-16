[中文](README.md) | [English](README_en.md)

# CHERWIN FRPC · Multi-Instance Fork (frpc + frps / frp v0.72.1 / embedded MCP)

> High-Performance FRP tunneling module for Android Root (KernelSU / Magisk) · Fork v1.4.3 based on [CHERWING/CHERWIN_FRPC](https://github.com/CHERWING/CHERWIN_FRPC) v1.2.2 (commit `d23be12`)

What this fork adds on top of the original Shell daemon + single-file KernelSU WebUI:

- **Core upgrade**: bundles official **frp v0.72.1** prebuilt `android_arm64` binaries (`bin/frpc` + `bin/frps`, sha256 verified against upstream checksums). No frp rebuild needed; `scripts/fetch-frp.sh` reproduces the replacement.
- **frps support**: ships `bin/frps` and `conf/frps/<name>.toml`; frps server and frpc clients run side by side as independent processes.
- **Multi-tunnel / multi-instance**: multiple tunnels to one server = multiple `[[proxies]]` in one frpc config; different servers or local frps = separate `conf/frpc/<name>.toml` / `conf/frps/<name>.toml` instances managed by `lib/frpctl.sh` (per-instance PID `run/<type>-<name>.pid`, log `log/<type>-<name>.log`, unique listen ports).
- **Multi-instance WebUI**: instance dropdown, create frpc/frps instance (auto-assigned non-conflicting ports), autostart checkbox, per-instance start/stop/restart/logs/config editing with `verify` before save.
- **Embedded MCP server (v1.4.0)**: Node WebUI service mounts Streamable HTTP `POST /mcp` with mandatory Bearer token, 12 whitelisted tools (read-only / lifecycle / config write), secret redaction, path-traversal guards and rate limiting; configurable in Settings page.

> Repo: <https://github.com/Tianxuan666/CHERWIN_FRPC> (public, default branch `main`). `updateJson` in `module.prop` and `zipUrl` / `changelog` in `update.json` point to this repo.

## Key Features

- Multi-instance frpc/frps: `conf/frpc/<name>.toml` + `conf/frps/<name>.toml`; autostart controlled by `conf/autostart.conf` (`frpc|<name>` / `frps|<name>` per line, default all if missing)
- KernelSU native WebUI via `ksu.exec()`
- Real-time process/PID, server connection, proxy status, uptime, memory
- Hot reload: edit current instance config in WebUI → base64 save → `frpc/frps verify` → restart that instance
- Config preservation: `/data/local/tmp/.cherwin_frpc_backup/conf` (full dir: frpc/, frps/, autostart.conf), legacy `.frpc_config_backup` compatible
- Automatic legacy migration: v1.2.x `conf/frpc.toml` → `conf/frpc/default.toml`; invalid non-UTF-8 legacy config rebuilt from template
- Built-in config guide; Store persistence (FRP v0.52+)
- Battery protection / fault restart / scheduler / network guard unchanged from original (see Deferred items)

## Install & Usage

1. Download `CHERWIN_FRPC_magisk_module.zip` and flash via KernelSU/Magisk → Modules → Install from storage; reboot.
2. Open the module's WebUI (`<>`) inside KernelSU.
3. Default instance `conf/frpc/default.toml` autostarts; local frps `conf/frps/local.toml` exists but is not autostarted. Toggle "开机自启" in WebUI for the selected instance, or start it manually.
4. New instances: enter a name at the top of the WebUI and click `+ frpc` / `+ frps` (same as `frpctl.sh create <type> <name>`).
5. MCP server (v1.4.0): `conf/mcp.conf` (`[mcp] enabled/bind/port/token/tools`, default `127.0.0.1:8789`, 48-hex random token). Endpoint `POST /mcp` (Streamable HTTP, JSON-RPC 2.0) requires `Authorization: Bearer <token>`. Tools (24): `list_instances`, `snapshot`, `status`, `get_config` (redacted), `get_logs` (≤200 lines/32KB), `get_autostart`, `set_autostart`, `get_proxy_stats` (frpc `/api/status` + config enabled; v0.72.1 frpc exposes no traffic/conn counters → null fields + reason), `list_connections` (best-effort `/proc/net/tcp*` ESTABLISHED match by localPort; approximate duration), `set_proxy_enabled` (native `[[proxies]] enabled` + reload), `start`, `stop`, `restart`, `reload` (per-instance), `add_config`, `update_config`, `rename_instance`, `delete_config`, `get_version`, `health`, `verify_config`, `diag` (redacted tar.gz), `backup`, `restore`. WebUI/API stay loopback-only even with `bind=0.0.0.0`. Node WebUI: `http://127.0.0.1:8789/`; service: `sh server/ctl.sh {start|stop|restart|status}`.

## Directory Layout

```
/data/adb/modules/CHERWIN_FRPC/
├── bin/{frpc,frps}                  # official frp v0.72.1 android_arm64 (/system/bin/linker64)
├── conf/frpc/<name>.toml            # frpc instances (default: default.toml)
├── conf/frps/<name>.toml            # frps instances (default: local.toml, not autostarted)
├── conf/autostart.conf              # "frpc|<name>" / "frps|<name>" per line
├── conf/settings.conf               # global daemon settings (unchanged)
├── conf/templates/{frpc,frps}.toml  # base templates for new instances
├── conf/samples/*.toml              # reference samples
├── lib/frpctl.sh                    # list/status/start/stop/restart/create
├── server/                          # Node WebUI + MCP backend (webServer/controlService/mcpServer/cli/ctl.sh)
├── node/                            # bundled Node.js 24.24.0 aarch64 runtime + libs (see node/README.md)
├── run/<type>-<name>.pid, run/webui.pid
├── log/<type>-<name>.log, log/service.log, log/webui.log
└── webroot/index.html               # multi-instance WebUI (KernelSU + HTTP dual mode)
```

## Scripts

```sh
sh /data/adb/modules/CHERWIN_FRPC/start.sh                 # all autostart instances
sh /data/adb/modules/CHERWIN_FRPC/start.sh frpc default    # specific instance
sh /data/adb/modules/CHERWIN_FRPC/restart.sh frpc-default  # id form
sh /data/adb/modules/CHERWIN_FRPC/lib/frpctl.sh status
sh /data/adb/modules/CHERWIN_FRPC/lib/frpctl.sh create frpc serverb
```

## TOML migration v0.69.1 → v0.72.1

- Schema diff of upstream `pkg/config/v1`: no renames or removals; only additions: `metricsServer.*` (frpc + frps) and `transport.tls.useSystemCa` (frpc).
- `/healthz`, `/metrics`, pprof on `webServer` and `enablePrometheus` are deprecated since v0.72.0 but still work until v0.80.0; migrate to `[metricsServer]` (included in template).
- frpc rejects duplicate proxy/visitor names since v0.70.0; v0.72.1 fixes tcpmux `httpPassword` ignored when `httpUser` is empty, xtcp visitor `allowUsers` enforcement, etc.
- Existing v0.69.1 TOML parses unchanged on v0.72.1. The original shipped `conf/frpc.toml` was non-UTF-8 (v0.72.1 rejects it with `invalid UTF-8 character in comment`); this fork replaces it with a clean UTF-8 template and auto-validates/rebuilds during migration.
- Mixed versions stay compatible unless `transport.wireProtocol = "v2"` is explicitly enabled (then upgrade both sides).

## Config Preservation

- WebUI save / successful frpc login → background backup of all instance configs to `/data/local/tmp/.cherwin_frpc_backup/conf`.
- `service.sh` and `customize.sh` restore the directory backup; legacy `.frpc_config_backup` is migrated once to `conf/frpc/default.toml`.

## Deferred Items (unchanged from original)

- `BATTERY_PROTECT`: stop instances when battery is low and not charging.
- `FAULT_RESTART`: log-heuristic watchdog (last 3 log lines error without success → restart frpc).
- Default `webServer` exposure for frpc (`0.0.0.0:7400`, `admin/admin`) is untouched; only new instances get non-conflicting `webServer.port` values.

## Changelog

- **v1.4.3** — MCP adds 8 capabilities / 9 tools (24 total): `get_proxy_stats`, `list_connections`, `set_proxy_enabled` (native `[[proxies]] enabled` + reload), `get_version`, `health`, `verify_config`, `diag` (redacted tar.gz), `backup`/`restore` (config snapshots, excludes mcp.conf); frp v0.72.1 frpc admin API has no traffic/connection counters or connection list — documented limitation, connections best-effort via `/proc/net/tcp*`; legacy 15-tool default config auto-upgrades to 24
- **v1.4.2** — MCP adds `get_autostart` / `set_autostart` (read/write `conf/autostart.conf`) and `rename_instance` (rename instance with autostart/log/PID sync); verified existing `get_logs` and per-instance `reload` (now returns `scope:"instance"`); legacy v1.4.1 default 12-tool set auto-upgrades to 15 tools; Settings whitelist updated
- **v1.4.1** — fix all `/api/*` 404s inside KernelSU WebUI (`IS_HTTP` only checked protocol, so the KSU WebView URL `https://mui.kernelsu.org` was misdetected as HTTP mode and bypassed `ksu.exec`; now the `ksu.exec`/`ap.exec` bridge takes precedence); also fix `frpctl.sh stop` port-wait typo (`$hex`→`$_hex`, avoiding a blind 5s wait); version unified to v1.4.1
- **v1.4.0** — embedded MCP server (Streamable HTTP `POST /mcp`, mandatory Bearer token, 12 whitelisted tools, secret redaction, traversal guards, rate limit); Node WebUI backend `server/controlService.js`; bundled Node.js 24.24.0 aarch64 runtime; Settings MCP card and tool whitelist
- **v1.3.2** — custom dropdown for log target (grouped, state tag, check mark; replaces native radio popup); rename instance by clicking config title (confirm modal, live filename preview; running instance is stopped first and a restart hint shown); Chinese instance names allowed (CJK/letters/digits/-/_, ≤32 chars); `frpctl.sh rename` + `frp_valid_name`; shared modal; About card in Settings; remembered log selection
- **v1.3.1** — fix K40 field-test issues: real proxy/visitor status from frp logs (no longer stuck offline); no status text flicker; single `snapshot` call per poll, 5s polling paused when hidden, smaller log tail (fast WebUI); grouped frpc/frps cards
- **v1.3.0 (fork)** — frp core v0.72.1 (frpc + frps); multi-instance layout; `lib/frpctl.sh`; multi-instance service/start/stop/restart/action/customize/uninstall; multi-instance WebUI; directory backup + legacy migration
- **v1.2.2** — original release (see README.md)

## License

- Original module scripts & WebUI by **CHERWIN** ([CHERWING/CHERWIN_FRPC](https://github.com/CHERWING/CHERWIN_FRPC), Apache-2.0, LICENSE retained).
- Core binaries [frpc / frps](https://github.com/fatedier/frp) by fatedier, Apache-2.0.
- Multi-instance model inspired by [AceDroidX/frp-Android](https://github.com/AceDroidX/frp-Android).
