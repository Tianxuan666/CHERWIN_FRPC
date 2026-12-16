# 更新日志 (Changelog)

## v1.4.3
🧩 MCP 再扩展 8 项能力 / 9 个工具（24 个白名单工具）

**新增工具（全部走 Bearer Token + 白名单 + JSON-RPC）**
* `get_proxy_stats`：逐 frpc 实例查询 `webServer` admin API `GET /api/status`（Basic auth 取自实例 `webServer.user/password`，不返回凭据），合并配置 `[[proxies]]` 的 `enabled`，返回每个代理 `status/err/local_addr/remote_addr/plugin/source`。**能力注明**：frp v0.72.1 frpc admin API 只有运行状态，没有流量字节/连接数计数器与连接列表（这些只在 frps dashboard，本 frpc-only 模块排除 frps 端管理）；`cur_conns/traffic_in_bytes/traffic_out_bytes` 固定 `null`，`stats_available:false` 并在 `stats_reason` 说明
* `list_connections`：frpc v0.72.1 无连接明细端点 → 以 `/proc/net/tcp` + `/proc/net/tcp6` 的 ESTABLISHED 套接字按代理 `localPort` 匹配（best-effort，`exact:false`），返回来源 IP/端口、代理名、`duration_s`（首次被本进程观察到起算的近似值，并非真实建立时刻）；共享端口在 `proxies[]` 列出多个代理
* `set_proxy_enabled`：隧道级 `[[proxies]]` 条目启用/停用——使用 frp v0.72.1 原生 `enabled` 字段（`enabled = false/true`），按 TOML 块定位 `name` 写入 → `frpc verify` → 原子保存；实例运行中自动 `frpc reload` 生效，reload 失败回滚配置文件；仅改目标代理，不影响实例进程与其它代理
* `get_version`：模块 `module.prop` 版本/versionCode + `bin/frpc/frps -v` + Node 运行时版本/架构 + UI/MCP server 版本与 24 工具清单
* `health`：一键健康自检（只读）——模块文件/frpc 二进制/MCP 端口，每实例配置文件、进程存活（`autostart=true` 未运行判 fail）、frpc→frps 连接状态、代理条目 online、webServer/bind 端口监听，逐项 `checks` + 每实例/总体 `healthy/degraded/unhealthy`
* `verify_config`：独立暴露内置 `frp verify` 预览（传 `content` 校验待写入 TOML，或传 `name` 校验现有配置；`content`/`name` 二选一；不写盘、不改配置）
* `diag`：导出脱敏诊断包 `log/diag/diag-v1.4.3-<ts>.tar.gz`（0600）：`info.json`、`module.prop`、`update.json`、`conf/settings.conf`、`conf/autostart.conf`、脱敏 `conf/mcp.conf`（token→`***REDACTED***`）、脱敏 frpc/frps 配置（`auth.token`/`secretKey`/`password`/`httpPassword`）、快照 JSON、service/webui/实例日志尾部（每文件≤64KB，密钥脱敏）；返回相对路径/字节数/sha256/清单，保留最近 10 个
* `backup` / `restore`：配置目录快照（`backups/<id>/manifest.json` + 文件，含 frpc/frps 实例配置、autostart.conf、settings.conf；**排除 mcp.conf** 防 token 回滚锁死；保留最近 30 个）与回滚（校验快照全部 TOML → 自动 pre-restore 快照 → 恢复/删除实例配置与 autostart/settings；受影响运行中实例先停，`restart=true` 自动重启快照中仍存在的实例）

**兼容/安全**
* 旧默认工具全集自动升级：v1.4.1 的 12 工具 / v1.4.2 的 15 工具配置读取时自动升级为 24 工具并写回；自定义子集保持；设置页 MCP 白名单同步 24 项
* 仍无任意 shell / 任意文件读写工具；配置写入继续校验名称/路径/TOML；`frps` 管理（启动/隧道/面板）不在范围内，`get_proxy_stats`/`list_connections`/`set_proxy_enabled` 对 frps 明确拒绝；新写入（diag/backup/restore）路径限定在模块目录内（`log/diag`、`backups`），快照 id/文件路径均白名单校验

## v1.4.2
🧩 MCP 工具扩展：autostart 读写 + 实例重命名（get_logs / 按实例 reload 核对）

**新增白名单工具（12 → 15 个）**
* `get_autostart`：无参数返回全部实例的 autostart 标志（`{autostart_file,default_all,instances[]}`）；传 `type`+`name` 返回单个实例。底层为模块 `conf/autostart.conf`（非 frp TOML 字段）
* `set_autostart`：`{type,name,enabled}`，实例必须存在；增/删 `conf/autostart.conf` 中的 `frpc|<name>` / `frps|<name>` 行（原子写），仅改该实例条目
* `rename_instance`：`{type,name,new_name}`，复用 `controlService.renameInstance` / `frpctl.sh rename`——校验新旧名（字母/数字/_/-/中文 ≤32，禁止 `/ \ ..`、前导 `-`）、重命名 `conf/<type>/<old>.toml`、同步 `autostart.conf`、重命名实例日志与 PID；运行中先停返回 `was_running:true`

**核对已存在能力**
* `get_logs`（v1.4.0 已有）：按 `target:"service"` 或 `"<type>-<name>"`（或 type+name）读日志尾部，最多 200 行 / 32KB，已知密钥脱敏，禁止任意路径
* `reload`（v1.4.0 已有，**按实例**）：仅对指定 frpc 实例执行 `frpc reload -c conf/frpc/<name>.toml`（使用该实例 webServer 管理端口，不影响其他实例）；frps 拒绝并提示 restart；未运行回退 start；返回新增 `scope:"instance"` 与 `target_conf`

**兼容/安全**
* v1.4.1 默认 12 工具全集（`conf/mcp.conf` 的 `tools` 恰好为旧全集）读取时自动升级为 15 工具并写回；自定义子集保持不变，可在设置页勾选新工具
* 设置页「MCP 服务器」工具白名单同步 15 项；其余安全限制不变（Bearer 强制、每 IP 限流、512KB 上限、TOML verify、密钥脱敏、无任意 shell/文件工具）

## v1.4.1
🐛 修复 KernelSU WebUI 下接口全部 404（保存 MCP 配置 / 创建实例等）

* **根因**：`webroot/index.html` 的 `IS_HTTP` 只按 `location.protocol` 判断。KernelSU/ReSukiSU 管理器的模块 WebUI 页面地址是 `https://mui.kernelsu.org/index.html` 并注入 `window.ksu`，导致同时满足「有 ksu.exec 桥」和「http(s) 协议」；v1.4.0 优先走进 HTTP 分支，前端对 `/api/snapshot`、`/api/mcp`、`/api/create` 等发 fetch，实际请求打到 `mui.kernelsu.org`（WebViewAssetLoader）返回 404，`ksu.exec` 完全未被调用。
* **修复**：`IS_HTTP = !It && /^https?:/.test(location.protocol)` —— 只要检测到 `ksu.exec` / `ap.exec` 桥就优先走 KernelSU 桥（原有 `frpctl.sh` / `server/cli.js` 路径）；只有无桥的本机浏览器（Node 版 WebUI `http://127.0.0.1:8789/`）才走 HTTP `/api/*`。
* **顺带**：页面顶部副标题版本号仍残留 v1.3.2 → 同步 v1.4.1；`SERVER_VERSION` / 关于页 / 页脚统一 v1.4.1；`versionCode=141`。
* 验证：KSU 模式（`https://mui.kernelsu.org` + `window.ksu` 桩）回归测试：保存 MCP 配置走 `server/cli.js mcp-set`、创建实例走 `frpctl.sh create`，全程 0 次 `/api` fetch；HTTP 模式与 K40 真机回归通过。
* **顺带修复**：`lib/frpctl.sh` `frp_stop` 端口等待把 `$_hex` 误写成 `$hex`（空模式 `:` 恒匹配），导致每次 stop/restart 无条件空等约 5s；已改为 `:$_hex`，stop 耗时恢复正常。

## v1.4.0
🤖 内嵌 MCP 服务器（Streamable HTTP）+ Node WebUI 后端

**内嵌 Node WebUI / MCP 服务（`server/`）**
* 新增 `server/controlService.js`：WebUI HTTP API 与 MCP 共用同一后端——实例列表/实时快照、启停/重启/热重载、配置读写校验、日志尾部读取、设置与 MCP 配置读写
* 新增 `server/webServer.js`：`GET /` 提供 WebUI 页面、`/api/*` 提供 WebUI 后端、`POST /mcp` 挂载 Streamable HTTP MCP 端点；仅回环地址可访问 WebUI/API（`bind=0.0.0.0` 时仍只开放 `/mcp` 给远端，需 Bearer Token）
* 新增 `server/mcpServer.js`：JSON-RPC 2.0（`initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`），返回 `Mcp-Session-Id`，支持官方 MCP SDK `StreamableHTTPClientTransport`
* 新增 `server/cli.js` + `server/ctl.sh`：KernelSU WebUI 通过固定子命令读写 MCP 配置；服务启停/重启/状态管理

**白名单工具（12 个，绝无任意 shell / 任意文件读写）**
* 只读：`list_instances`、`snapshot`、`status`、`get_config`、`get_logs`
* 控制：`start`、`stop`、`restart`、`reload`
* 配置写入：`add_config`、`update_config`、`delete_config`
* `get_config` 对 `auth.token` / `secretKey` / `password` / `httpPassword` 等敏感字段脱敏为 `***REDACTED***`；`update_config` 遇到 `***REDACTED***` 会自动沿用原密钥；日志输出与错误信息也会替换已知密钥
* `add_config` / `update_config` 强校验：实例名仅 `字母/数字/_/-/中文` 1-32 字符（拒绝 `/`、`\`、`..`、前导 `-`、空白与 shell 元字符），写入前用 `bin/frpc|frps verify` 校验 TOML，路径限定 `conf/frpc|frps/<name>.toml` 并防穿越；`get_logs` 只允许 `service` 或 `<type>-<name>`，最多 200 行 / 32KB

**配置与安全**
* `conf/mcp.conf` 新增 `[mcp]` 配置：`enabled`、`bind`（仅 `127.0.0.1`/`0.0.0.0`，默认 `127.0.0.1`）、`port`（默认 `8789`）、`token`（强制，16-128 位，缺失/非法自动重新生成）、`tools`（允许的工具集）
* 设置页新增「MCP 服务器」卡片：开关、绑定地址、端口、Token（显示/重置）、12 个工具白名单开关、保存后服务自动重载监听
* 安全：强制 Bearer Token（常量时间比较）、每 IP 每 60s 请求限流（默认 120，超限 429）、请求体 ≤512KB、访问日志轮转 ≤1MB 且不记录 token/密钥/请求体
* 内置 Node.js 运行时 `node/`（Termux nodejs-lts 24.24.0 aarch64 二进制 + 精简依赖库，MIT/ICU/OpenSSL 等协议见 `node/README.md`），`service.sh` 开机自动拉起，`customize.sh` 设置权限并生成随机 token
* WebUI 支持双模式：KernelSU WebView 走 `ksu.exec`（原有），本机浏览器访问 `http://127.0.0.1:8789/` 走 Node HTTP API

## v1.3.2
🎨 WebUI 优化（K40 v1.3.1 真机验收反馈）

**自定义下拉（替换原生 select 弹窗）**
* 日志页目标选择改为自定义下拉组件：按钮（状态圆点 + 名称 + ▾）+ 浮层面板
* 分组「实例日志 / 守护日志」，项内带 `运行中/已停止` 标签与 `✓` 选中标记；点击外部 / Esc / 再点按钮关闭
* 选择会保持（切页签不会重置回当前实例）；点击卡片「日志」直接定位该实例；实例被重命名时选择自动跟随

**配置重命名**
* 配置页标题显示为 `frpc / <name>.toml ✎ 重命名`，点击弹出二次确认弹窗（取消 / 确认重命名）
* 弹窗实时预览新文件名；运行中的实例会显示橙色提示：确认后先停止，改名后需重新启动
* `lib/frpctl.sh` 新增 `rename <frpc|frps> <old> <new>`：重命名 `conf/<type>/<name>.toml`、同步 `conf/autostart.conf`、日志文件 `log/<type>-<name>.log` 跟随改名（保留历史）、清理 PID；输出 `OK|was_running|new-id`
* 实例名 = 文件名；TOML 内 `[[proxies]]` / `[[visitors]]` 的 `name` 是远端隧道名，不随实例重命名变化

**中文实例名**
* 「新建实例」与「重命名」支持中文名：允许 中文/字母/数字/`-`/`_`，最长 32 字符（字节上限 96）
* 拒绝空格、`/ \ " ' \` $ | ; & < > * ? ~ ! @ # % ^ { } ( ) [ ] , : = .` 等特殊字符；JS 与 shell 双侧校验（`nameError` / `frp_valid_name`）
* 实例名/路径在命令拼装中统一单引号引用（`q()`），避免特殊字符被 shell 解释

**其它**
* 统一弹窗组件（遮罩点击 / Esc / Enter 确认）；卡片与弹窗样式统一圆角与字号
* 设置页新增「关于」卡片：模块版本 / frpc / frps 核心版本 / WebUI 版本 / 配置目录（仅打开设置页时读一次）
* 修复：新建实例的输入框此前只允许 ASCII（`[^a-z0-9_-]` 会删掉中文），现改为校验并提示

## v1.3.1
🐛 修复（源自 K40 真机验收反馈）

**代理通道一直显示「离线」**
* 根因：旧 WebUI 用 `grep "^name = "` 把 `[[proxies]]` 与 `[[visitors]]` 的名字混在一起，再取日志里含该名字的最后一行判断是否包含 `success` 子串；frp 对访客的成功日志是 `visitor added: [...]` / `start visitor success`，不含 `success`，永远判离线。
* 修复：`lib/frpctl.sh` 新增 `snapshot` 子命令，解析 `[[proxies]]` / `[[visitors]]` 块并按 frp 真实日志语义判定：`login to server success` 之后的 `[name] start proxy success` → 在线；`[name] start error` → 启动失败；visitor 的 `visitor added` / `start visitor success` → 在线；未连接或进程未运行 → 离线；其余为「注册中」。同一 server 多隧道（多 `[[proxies]]`）逐条显示。

**服务端连接状态「已连接 ↔ 检测中」闪烁**
* 根因：每轮轮询先把文字重置成「检测中…」再异步回填，且 `setInterval` 固定 6s 与串行 await 叠加，可能并发/重叠刷新。
* 修复：状态文本只在拿到新快照后更新（不再写「检测中」占位）；加 in-flight 去重 + 完成后 `setTimeout` 链式调度；快照文本未变化时不重绘 DOM。

**WebUI 打开慢、像断网**
* 根因：每轮刷新串行发起 6–10 次 `ksu.exec`（且 `ksu.exec` 为同步阻塞调用），旧的 `sh()` 只认 `exitCode` 字段，未识别 KernelSU/ReSukiSU 同步返回的 `{errno, stdout, stderr}`，落到回调分支再等 20s 超时；日志每次全量 `tail -n 100`+ 多次 grep。
* 修复：`sh()` 识别 `{errno, stdout}` 同步返回、Promise、字符串、回调多种形态，一次调用拿到结果；每轮只发 1 次 `frpctl.sh snapshot`；轮询 5s 且页面隐藏时暂停，回来立即刷新；日志每次 `tail -n 80` 且仅在日志页刷新；配置仅在打开配置页时读取。

🎨 UI
* 每个实例独立卡片：`FRPC 客户端` / `FRPS 服务端` 分组；卡片含类型徽章、实例名、运行状态 pill、连接状态、PID/运行时间/内存/面板端口、代理/访客 chips（仅 frpc）、开机自启开关、启动/停止/重启/配置/日志/仪表盘按钮；顶部「全部启动 / 全部停止」；底部统一的新建实例卡片。

## v1.3.0 (Fork)
🔄 核心升级：frp v0.69.1 → v0.72.1（官方 android_arm64 预编译包，bin/frpc 覆盖 + 新增 bin/frps，sha256 对齐官方 checksums，无需重编 frp 本体）

**frps 支持 + 多实例**
* 新增 `lib/frpctl.sh`：统一管理 frpc/frps 多实例（list/status/autostart/start/stop/restart/create），实例 id = `<type>-<name>`
* 目录模型：`conf/frpc/<name>.toml`、`conf/frps/<name>.toml`、`conf/autostart.conf`（每行 `frpc|<name>` / `frps|<name>`）
* PID/日志按实例隔离：`run/<type>-<name>.pid`、`log/<type>-<name>.log`；停止时按实例配置的 `webServer.port` / `bindPort` 等待端口释放（不再写死 7400）
* `frpctl.sh create <frpc|frps> <name>` 从 `conf/templates/` 新建实例并自动分配不冲突端口
* 同一 server 多隧道 = 单个 frpc 配置多个 `[[proxies]]`；不同 server 或本机 frps = 独立实例

**脚本改造**
* `service.sh`：开机恢复 `/data/local/tmp/.cherwin_frpc_backup/conf` + 旧布局迁移/配置校验；调度器、网络守卫、看门狗、低电量保护改为按自启动实例遍历；frpc 登录成功后后台备份整目录配置
* `start.sh` / `stop.sh` / `restart.sh`：支持无参（全部自启实例）、`<frpc|frps> <name>`、`<type>-<name>`
* `action.sh`：任一自启动实例运行 → 全部停止，否则全部启动
* `customize.sh`：恢复新布局整目录备份与旧版 `.frpc_config_backup`（单文件迁移到 `conf/frpc/default.toml`），配置校验失败自动用模板重建；权限覆盖 `lib/`、`bin/frps`
* `uninstall.sh`：遍历 `run/*.pid` 停止全部实例，清理新/旧备份与日志

**WebUI 多实例**
* 顶部实例下拉（`[frpc]` / `[frps]`）+ 开机自启勾选 + 新建 frpc/frps 入口
* 状态/服务端连接/代理通道/运行时间/内存/日志/配置编辑全部跟随当前实例；frps 实例隐藏代理通道并调整服务端文案
* 配置保存前调用 `bin/frpc|frps verify` 校验，不通过不覆盖；Dashboard 按钮按当前实例 `webServer.port` 打开
* 日志标签改为「实例日志」+「服务日志」

**配置修复 / 迁移**
* 原包 `conf/frpc.toml` 非 UTF-8（v0.72.1 解析报 `invalid UTF-8 character in comment`）→ 替换为干净 UTF-8 的 `conf/frpc/default.toml`
* v1.2.x `conf/frpc.toml` 自动迁移到 `conf/frpc/default.toml`，旧文件归档至 `conf/legacy/`
* 备份升级为整目录 `/data/local/tmp/.cherwin_frpc_backup/conf`（frpc/、frps/、autostart.conf），兼容旧单文件备份

**元信息**
* `module.prop`：v1.3.0 / versionCode 130，`updateJson` 指向 `https://raw.githubusercontent.com/Tianxuan666/CHERWIN_FRPC/main/update.json`；`update.json` 版本 v1.3.0（`zipUrl`/`changelog` 指向私有仓库 Tianxuan666/CHERWIN_FRPC；私有仓库 raw/Release 资产需 token 才能访问）
* 新增 `scripts/fetch-frp.sh`（下载官方 frp android_arm64 并校验 sha256 后安装）
* 保留 LICENSE（Apache-2.0）与 CHERWIN / fatedier 署名

**暂缓项（未改动）**
* `BATTERY_PROTECT` 低电量停止逻辑、`FAULT_RESTART` 日志启发式看门狗、`webServer` 默认 `0.0.0.0:7400 admin/admin` 暴露面

## v1.2.2
🔧 连接稳定性全面修复（核心更新）
彻底解决 frpc 连接异常后无法自动恢复的问题，从 frpc 自身行为和外部监控双重保障。

**loginFailExit 强制关闭**
刷写后首次启动时，自动在 frpc.toml 头部注入 `loginFailExit = false`，frpc 不会再因一次连接失败就自行退出，而是保持进程持续重试。

**看门狗即时重启**
重写 watchdog_connection 逻辑：每 20 秒检测一次日志，只要最近 3 条日志中有错误且无成功记录，立即执行 stop → start 重启 frpc（不再依赖计数器累计）。

**端口释放等待**
stop_frpc 及所有重启路径（WebUI 启停、保存配置、看门狗、restart.sh）在 kill 后等待 7400 端口确认释放，彻底杜绝 `bind: address already in use`。

🧹 独立启停脚本
新增 start.sh / stop.sh / restart.sh，可在 MT 管理器中直接点击执行，方便不进入 WebUI 时手动控制。

🐛 Bug 修复
修复 代理通道状态显示：服务端连接异常时所有通道统一显示「离线」，不再依赖旧的 success 日志
修复 v1.2.0 配置备份恢复时 settings.conf 未纳入持久化的问题（新增 `/data/local/tmp/.frpc_settings_backup`，安装脚本和调度器双层兜底）

⏰ 定时运行调度器
可设置每天自动运行的时间段（如 08:00–22:00），时段外自动停止 frpc 并进入长睡眠。支持自定义检查间隔和时段外最长睡眠时长。

🌐 网络守卫
开启后 frpc 运行时检测到网络不通（ping 8.8.8.8 / 114.114.114.114 均超时），自动停止 frpc；网络恢复后自动重新启动。

🔋 低电量保护
开启后电池电量低于可自定义阈值（默认 20%）且未在充电时，自动停止 frpc 以节省电量。

⚙️ WebUI 模块设置页
新增「模块设置」标签页，支持在线开关和配置定时运行、网络守卫、故障重启、低电量保护及阈值，无需手动编辑配置文件。
WebUI 启停按钮根据运行状态自动切换显示（运行中仅显示停止，停止时仅显示启动）。

📄 更新 README / CHANGELOG 文档

## v1.2.1
🛡️ 卸载与配置持久化增强

**卸载脚本 uninstall.sh**
新增独立卸载脚本，卸载时自动停止 frpc 进程、清理 PID 文件、清除备份文件，避免残留。

**配置备份扩展**
配置持久化覆盖范围从 frpc.toml 扩展到 settings.conf（模块设置），保存设置时自动备份至 `/data/local/tmp/.frpc_settings_backup`，刷写模块时自动恢复。

🐛 Bug 修复
修复 配置手册折叠样式（header 和 body 不在同一 card 内导致布局错位）

📄 更新 README 文档

## v1.2.0
* 🛡️ 配置保留机制：刷写更新不再丢失 frpc.toml，WebUI 保存/启动时自动备份到 /data/local/tmp/
* 🔄 开机配置恢复：service.sh 开机时自动检测备份并还原，确保配置不丢失
* 🧩 首次安装体验优化：无 frpc.toml 时自动读取并显示 frpc.toml.template，保存即生成
* 📊 内存读取三路 fallback：ps -o rss → /proc/PID/status → ps 通用，适配不同 Android 版本
* 🐛 修复 KernelSU source 执行 customize.sh 时 $MODDIR 路径错误的问题
* 🐛 修复 base64 编码传输绕过 WebView 桥中文字符乱码
* 🐛 修复 backup 恢复后文件被 KernelSU 安装器清理的问题
* 🎨 配置手册折叠样式修正

## v1.1.0
* 🎯 WebUI 全面重构：改用 `ksu.exec()` API，不再依赖 CGI + busybox httpd
* 🎨 iOS 风格全新 UI：状态/配置/日志三栏式卡片布局
* 🔵 运行状态实时动画：绿色脉冲呼吸灯表示运行中，红色表示已停止
* ⚡ 配置保存改为 base64 编码写入，解决中文乱码问题
* 📖 配置标签页内嵌完整的配置手册
* 🛠️ 移除 httpd 依赖，WebUI 需在 KernelSU 模块 WebView 内打开

## v1.0.0
* 🎉 首个正式版本发布
* 🔄 内置 FRP 核心组件升级至 v0.69.1
* 🌐 全新打造独立的 WebUI 交互式控制面板 (端口 8099)
* 📊 增加 FRP 核心进程与内存状态实时监控
* 🔌 增加主服务端连通性及独立代理通道连接状态可视化侦测
* 📝 支持 Web 端 `frpc.toml` 配置参数热重载
* 📚 内置详尽的本地配置手册，包含 Store 持久化及多域名穿透实战教程
* 🔍 深度集成 Magisk/KernelSU 生态环境
