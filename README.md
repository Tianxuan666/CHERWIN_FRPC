[中文](README.md) | [English](README_en.md)

# CHERWIN FRPC · 多实例 Fork（frpc + frps / frp v0.72.1 / 内嵌 MCP）

> 高性能 FRP 内网穿透模块 (KernelSU / Magisk 专版) · 多实例 Fork v1.4.3，基于 [CHERWING/CHERWIN_FRPC](https://github.com/CHERWING/CHERWIN_FRPC) v1.2.2（commit `d23be12`）

本 Fork 在 CHERWIN 原版 Shell 守护 + 单文件 KernelSU WebUI 的基础上：

- **内核升级**：内嵌官方 **frp v0.72.1** 预编译 `android_arm64` 二进制（`bin/frpc` + `bin/frps`，sha256 已与官方 checksums 对齐），无需重编 frp 本体（`scripts/fetch-frp.sh` 可复现替换）。
- **frps 支持**：模块内新增 `bin/frps` 与 `conf/frps/<name>.toml`，frps 服务端与 frpc 客户端可同机并行、互不影响。
- **多隧道 / 多实例**：同一 server 多隧道 = 单个 frpc 配置写多个 `[[proxies]]`；不同 server 或本机 frps = 各自独立的 `conf/frpc/<name>.toml` / `conf/frps/<name>.toml` 实例，统一由 `lib/frpctl.sh` 管理（独立 PID `run/<type>-<name>.pid`、独立日志 `log/<type>-<name>.log`、独立端口）。
- **WebUI 多实例面板**：实例下拉切换、新建 frpc/frps 实例（自动分配不冲突端口）、开机自启勾选、逐实例启停/重启/日志/配置编辑（保存前 `verify` 校验）。
- **内嵌 MCP 服务器（v1.4.0）**：Node WebUI 服务挂载 Streamable HTTP `POST /mcp`，Bearer Token 强制，24 个白名单工具（只读/启停/配置写入/隧道级开关/健康自检/诊断包/快照回滚），密钥脱敏、路径穿越拦截、限流；设置页可视化开关/绑定/端口/Token/工具集。

> 仓库：<https://github.com/Tianxuan666/CHERWIN_FRPC>（public，默认分支 `main`）。`module.prop` 的 `updateJson` 与 `update.json` 的 `zipUrl`/`changelog` 已填该仓库地址（`https://raw.githubusercontent.com/Tianxuan666/CHERWIN_FRPC/main/...` 与 `https://github.com/Tianxuan666/CHERWIN_FRPC/releases/download/v1.4.3/...`）。

## 核心特性

- **多实例 frpc / frps**：`conf/frpc/<name>.toml` + `conf/frps/<name>.toml`，自启动由 `conf/autostart.conf` 控制（每行 `frpc|<name>` / `frps|<name>`，缺省全部自启）
- **KernelSU 原生管理面板**：`ksu.exec()` API，从模块管理器点击「WebUI」按钮打开；v1.4.0 起同时提供 Node 版 WebUI（本机浏览器 `http://127.0.0.1:8789/`）
- **内嵌 MCP 服务器**：`POST /mcp`（Streamable HTTP）+ Bearer Token；白名单工具见下文「MCP 服务器」
- **实时状态监控**：进程存活/PID、服务端连接、代理通道状态、运行时间、内存占用
- **配置热重载**：WebUI 内编辑当前实例配置，base64 保存 → `frpc/frps verify` 校验 → 重启当前实例
- **配置保留机制**：`/data/local/tmp/.cherwin_frpc_backup/conf`（整目录：frpc/、frps/、autostart.conf），兼容旧版 `.frpc_config_backup`
- **旧版自动迁移**：v1.2.x 的 `conf/frpc.toml` 自动迁移为 `conf/frpc/default.toml`；旧文件编码损坏（非 UTF-8）时自动用模板重建
- **内置配置手册**：管理面板内嵌完整配置手册（基础配置、代理模板、Store 持久化、常见问题）
- **Store 持久化**：支持 FRP v0.52+ store 特性
- **低电量保护 / 故障重启 / 定时运行 / 网络守卫**：沿用原版行为（见「暂缓项」）

## 安装与使用

### 1. 刷入模块
1. 下载 `CHERWIN_FRPC_magisk_module.zip` 发布包
2. 打开 **KernelSU** 或 **Magisk** 管理器 → 「模块」→「从本地安装」
3. 安装完成后**重启设备**

### 2. 访问管理面板
KernelSU 模块列表中点击 `CHERWIN FRPC` 的 **WebUI 图标 (`<>`)**，在内置 WebView 中打开。

> 注意：面板依赖 `ksu.exec()` API，不支持外部浏览器直接访问。

### 3. 首次配置
- 默认实例：`conf/frpc/default.toml`（默认自启），修改 `serverAddr` / `serverPort` / `auth.token` 后保存。
- 本机 frps：`conf/frps/local.toml`（默认**不**自启），可手动启动或勾选「开机自启」。
- 同一 server 多隧道：在同一个 `conf/frpc/<name>.toml` 里写多个 `[[proxies]]`，`name` 必须全局唯一（frp v0.70.0 起重名会被拒绝）。
- 不同 server 多 frpc：WebUI 新建实例（`frpctl.sh create frpc <name>`），端口自动错开（如 7400 → 7401）。

### 4. MCP 服务器（v1.4.0）
- 配置文件 `conf/mcp.conf`（首次安装/启动自动生成随机 token）：
  ```ini
  [mcp]
  enabled=1
  bind=127.0.0.1            # 仅 127.0.0.1 或 0.0.0.0
  port=8789
  token=<48 位随机 hex，强制>
  tools=list_instances,snapshot,status,get_config,get_logs,get_autostart,set_autostart,get_proxy_stats,list_connections,set_proxy_enabled,start,stop,restart,reload,add_config,update_config,rename_instance,delete_config,get_version,health,verify_config,diag,backup,restore
  ```
- WebUI 设置页「MCP 服务器」卡片可开关、切换绑定、改端口/Token、勾选允许的工具；保存后服务自动重载监听。
- 端点：`http://127.0.0.1:8789/mcp`（Streamable HTTP，POST JSON-RPC 2.0），鉴权 `Authorization: Bearer <token>`。
- 白名单只读工具：`list_instances`、`snapshot`、`status`、`get_config`（敏感字段脱敏 `***REDACTED***`）、`get_logs`（≤200 行/32KB，敏感值脱敏）、`get_autostart`、`get_proxy_stats`（frpc `/api/status` + 配置 enabled；v0.72.1 frpc 无流量/连接数计数器，字段为 null 并注明）、`list_connections`（按代理 localPort 从 `/proc/net/tcp*` 近似匹配 ESTABLISHED 连接；duration 为首次观测起算的近似值）、`get_version`、`health`、`verify_config`、`diag`（脱敏 tar.gz 诊断包）；控制：`start`/`stop`/`restart`/`reload`（按实例）/`set_autostart`/`set_proxy_enabled`（[[proxies]] 原生 `enabled` 字段 + reload，单隧道级）；写入：`add_config`/`update_config`/`rename_instance`/`delete_config`/`backup`/`restore`（实例名强校验、TOML `frp verify`、路径限定 `conf/<type>/`）。
- 安全：默认 `127.0.0.1`；强制 Token（常量时间比较）；`bind=0.0.0.0` 时 WebUI/API 仍仅允许回环访问，只有 `/mcp` 对远端开放；每 IP 60s 限流 120 次；请求体 ≤512KB；日志轮转 ≤1MB 且不记录 token/请求体。
- 调用示例：
  ```sh
  TOKEN=$(awk -F= '/^token=/{print $2}' /data/adb/modules/CHERWIN_FRPC/conf/mcp.conf)
  curl -s http://127.0.0.1:8789/mcp \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
  ```
- Node 版 WebUI（本机浏览器）：`http://127.0.0.1:8789/`；服务管理：`sh server/ctl.sh {start|stop|restart|status}`，日志 `log/webui.log`。

## 目录结构

```
/data/adb/modules/CHERWIN_FRPC/
├── bin/{frpc,frps}                 # 官方 frp v0.72.1 android_arm64（/system/bin/linker64）
├── conf/
│   ├── frpc/<name>.toml            # frpc 实例（默认 default.toml）
│   ├── frps/<name>.toml            # frps 实例（默认 local.toml，默认不自启）
│   ├── autostart.conf              # 每行 "frpc|<name>" / "frps|<name>"
│   ├── settings.conf               # 全局守护设置（原版字段不变）
│   ├── templates/{frpc,frps}.toml  # 新建实例基础模板
│   ├── samples/*.toml              # 参考示例（不参与启动）
│   └── legacy/                     # 旧版 conf/frpc.toml 等归档（升级后生成）
├── lib/frpctl.sh                   # 公共库：list/status/start/stop/restart/create
├── server/                         # Node WebUI + MCP 后端（webServer/controlService/mcpServer/cli/ctl.sh）
├── node/                           # 内置 Node.js 24.24.0 aarch64 运行时 + 依赖库（见 node/README.md）
├── log/<type>-<name>.log           # 实例日志；service.log 守护日志；webui.log 服务日志
├── run/<type>-<name>.pid           # 实例 PID；run/webui.pid 为 Node 服务 PID
└── webroot/index.html              # 多实例 WebUI（KernelSU 与 HTTP 双模式）
```

## 脚本用法

```sh
# 全部自启动实例
sh /data/adb/modules/CHERWIN_FRPC/start.sh
sh /data/adb/modules/CHERWIN_FRPC/stop.sh
sh /data/adb/modules/CHERWIN_FRPC/restart.sh
# 指定实例（type + name 或 id 形式）
sh /data/adb/modules/CHERWIN_FRPC/start.sh frpc default
sh /data/adb/modules/CHERWIN_FRPC/stop.sh frps local
sh /data/adb/modules/CHERWIN_FRPC/restart.sh frpc-default
# 统一管理库
sh /data/adb/modules/CHERWIN_FRPC/lib/frpctl.sh list
sh /data/adb/modules/CHERWIN_FRPC/lib/frpctl.sh status
sh /data/adb/modules/CHERWIN_FRPC/lib/frpctl.sh create frpc serverb
sh /data/adb/modules/CHERWIN_FRPC/lib/frpctl.sh create frps second
# 模块列表「▶」/ action.sh：任一自启实例在运行 → 全部停止，否则 → 全部启动
```

## 面板功能

- **实例选择**：顶部下拉列出 `[frpc]` / `[frps]` 全部实例；右侧「开机自启」勾选即写入 `conf/autostart.conf`；下方输入名称并点 `+ frpc` / `+ frps` 新建实例。
- **状态**：进程存活（绿色脉冲）/PID、frpc 服务端连接与代理通道状态、frps 运行状态、运行时间、内存占用、FRP Dashboard 按钮（按当前实例 `webServer.port` 打开）。
- **配置**：编辑当前实例 `<type>/<name>.toml`，保存前用对应 `bin/frpc verify` / `bin/frps verify` 校验，不通过不覆盖；通过后自动重启该实例。
- **日志**：`实例日志`（当前实例 `log/<type>-<name>.log`）/ `服务日志`（`log/service.log`），支持清空。
- **模块设置**：定时运行、网络守卫、故障重启、低电量保护（沿用原版字段与行为）。

## v0.69.1 → v0.72.1 配置迁移

- 逐文件对比官方 `pkg/config/v1/{client,server,common,proxy,visitor}.go`：**没有字段改名/删除**；仅新增 `metricsServer.*`（frpc + frps）、`transport.tls.useSystemCa`（frpc）。
- `webServer` 上的 `/healthz`、`/metrics`、pprof 与 `enablePrometheus` 在 v0.72.0 起**标记弃用但仍保留到 v0.80.0**；可把指标迁移到 `[metricsServer]`（模板已带 `metricsServer.addr/port`）。
- v0.70.0 起 frpc 拒绝重名 proxy/visitor；v0.71.0 起 `frpc verify` 读取 `featureGates`；v0.72.1 修复 tcpmux `httpPassword` 在 `httpUser` 为空时被忽略、xtcp visitor `allowUsers` 未强制等（使用 tcpmux/xtcp allowUsers 的场景必须升级）。
- 现有 v0.69.1 风格 TOML 无需改动即可被 v0.72.1 解析；原包 `conf/frpc.toml` 为非 UTF-8 编码（v0.72.1 会报 `invalid UTF-8 character in comment`），本 Fork 已用干净 UTF-8 模板替代并在迁移时自动校验重建。
- 混合版本：只要不显式启用 `transport.wireProtocol = "v2"`，新旧版本互通；开启 v2 的 SUDP/XTCP 需两端同时升级。

## 配置保留说明

- **WebUI 保存**：校验通过并重启后，后台等待 `login to server success`（最多 30s）自动备份整份实例配置到 `/data/local/tmp/.cherwin_frpc_backup/conf`。
- **开机启动**：`frpc` 实例启动并登录成功后同样后台备份；`service.sh` 开机优先从该目录恢复。
- **安装时**：`customize.sh` 恢复整目录备份；首次从 v1.2.x 升级时兼容 `.frpc_config_backup`（单文件 → `conf/frpc/default.toml`）与 `.frpc_settings_backup`。
- 旧单文件备份 `/data/local/tmp/.frpc_config_backup` 不再写入（只读兼容）。

## 暂缓项（沿用原版行为，本 Fork 未改动）

- **低电量保护（BATTERY_PROTECT）**：低于阈值且未充电时停止实例（`service.sh`）。
- **故障重启（FAULT_RESTART）**：日志启发式看门狗（最近 3 条日志命中连接错误且无成功即重启 frpc），未改为状态机检测。
- **webServer 默认暴露面**：frpc 默认实例仍为 `webServer.addr=0.0.0.0`、`port=7400`、`admin/admin`（原样保留）；仅新建实例时自动错开 `webServer.port` 避免端口冲突。

## 常见问题

**Q：打开 WebUI 显示「请从 KernelSU 模块内打开」？**
A：面板依赖 `ksu.exec()`，请从模块列表点击「WebUI」按钮进入。

**Q：如何手动启动/停止？**
A：模块列表点击 **闪电图标 (⚡)** 切换全部自启实例；或用 `start.sh`/`stop.sh`/`restart.sh`/`frpctl.sh`；WebUI 内可对当前实例单独启停。

**Q：本机 frps 默认为什么没启动？**
A：`conf/autostart.conf` 默认只有 `frpc|default`。在 WebUI 选 `[frps] local` 后勾选「开机自启」或手动点启动即可。

**Q：升级后配置会丢吗？**
A：不会。v1.2.0 起有备份恢复；本 Fork 兼容旧单文件备份并迁移到新目录布局；损坏的旧配置会用 `conf/templates/frpc.toml` 重建并在 `log/service.log` 留痕。

**Q：为什么 frp 二进制不用自己编译？**
A：官方发布 `frp_0.72.1_android_arm64.tar.gz` 已含 `frpc` + `frps`（`GOOS=android`，解释器 `/system/bin/linker64`）。`scripts/fetch-frp.sh` 会校验官方 `frp_sha256_checksums.txt` 后安装到 `bin/`。仅当官方缺 `android_arm64` 资产或需其他架构时才需按 frp-Android 的方式交叉编译。

## 版本历史

- **v1.4.3** — MCP 再增 8 项能力/9 个工具（总 24）：`get_proxy_stats`、`list_connections`、`set_proxy_enabled`（`[[proxies]] enabled` 原生字段 + reload）、`get_version`、`health`、`verify_config`、`diag`（脱敏 tar.gz）、`backup`/`restore`（配置目录快照与回滚，不含 mcp.conf）；frp v0.72.1 frpc admin API 无流量/连接计数与连接列表，按实际能力实现并注明，连接明细用 `/proc/net/tcp*` 近似；旧 15 工具默认配置自动升级 24 工具
- **v1.4.2** — MCP 新增 `get_autostart` / `set_autostart`（读写 `conf/autostart.conf`）、`rename_instance`（重命名实例并同步自启/日志/PID）；核对 `get_logs` 与按实例 `reload` 已存在并补强返回 `scope:"instance"`；v1.4.1 默认 12 工具全集自动升级为 15 工具；设置页工具白名单同步
- **v1.4.1** — 修复 KernelSU WebUI 下所有接口 404（`IS_HTTP` 只判断协议导致 KSU WebView 的 `https://mui.kernelsu.org` 被误判为 HTTP 模式而绕开 `ksu.exec`；改为有 `ksu.exec`/`ap.exec` 桥时优先走宿主桥）；顺带修复 `frpctl.sh stop` 端口等待变量名笔误（`$hex`→`$_hex`，不再无条件等 5 秒）；版本号统一 v1.4.1
- **v1.4.0** — 内嵌 MCP 服务器（Streamable HTTP `POST /mcp`，Bearer Token 强制、12 白名单工具、密钥脱敏、路径穿越拦截、限流）；Node WebUI 后端 `server/controlService.js`；内置 Node.js 24.24.0 aarch64 运行时；设置页 MCP 配置与工具白名单
- **v1.3.2** — 日志页实例选择改为自定义下拉（分组/状态标签/✓，替换原生 radio 弹窗）；配置页点击标题重命名实例（二次确认弹窗、实时预览文件名、运行中实例先停止并提示重启）；新建/重命名支持中文实例名（中文/字母/数字/-/_，≤32 字符）；`frpctl.sh rename` + `frp_valid_name`；统一弹窗组件；设置页「关于」卡片；日志选择记忆
- **v1.3.1** — 修复真机验收问题：代理/访客状态按日志语义真实判定（不再永远离线）；状态文本不再闪烁；WebUI 单次 snapshot 调用 + 5s 轮询 + 页隐藏暂停（加载不再卡顿）；frpc/frps 分组独立卡片 UI
- **v1.3.0（Fork）** — frp 核心升级 v0.72.1（frpc + frps）；多实例目录模型 `conf/frpc|frps/<name>.toml`；`lib/frpctl.sh` 统一管理；`service.sh`/`start.sh`/`stop.sh`/`restart.sh`/`action.sh`/`customize.sh`/`uninstall.sh` 多实例化；WebUI 多实例（列表/新建/自启/启停/日志/配置校验）；整目录备份与旧版迁移
- **v1.2.2** — 原版：独立启停脚本、loginFailExit 修复、端口释放、看门狗即时重启、WebUI 模块设置页
- **v1.2.1** — 原版：卸载脚本、配置备份扩展
- **v1.2.0** — 原版：配置保留机制、开机恢复、模板加载
- **v1.1.0** — 原版：WebUI 全面重构（`ksu.exec()`）
- **v1.0.0** — 原版：首个正式版（FRPC 核心 v0.69.1）

## 许可声明

- 原模块构建脚本与管理面板由 **CHERWIN** 原创开发（[CHERWING/CHERWIN_FRPC](https://github.com/CHERWING/CHERWIN_FRPC)，Apache-2.0，LICENSE 原样保留）。
- 核心二进制 [frpc / frps](https://github.com/fatedier/frp) 归原作者 fatedier 所有，遵循 Apache-2.0 License。
- 多实例改造参考 [AceDroidX/frp-Android](https://github.com/AceDroidX/frp-Android) 的 `(type, name)` 配置模型。
