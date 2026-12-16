#!/system/bin/sh
# 可靠获取模块目录：环境变量 → 硬编码 → 脚本路径
if [ -n "$MODPATH" ] && [ -d "$MODPATH" ]; then
    MODDIR="$MODPATH"
elif [ -d "/data/adb/modules/CHERWIN_FRPC" ]; then
    MODDIR="/data/adb/modules/CHERWIN_FRPC"
else
    MODDIR=${0%/*}
fi

# 架构检测 — 仅支持 arm64
ARCH=$(uname -m)
case "$ARCH" in
    aarch64|arm64)
        ARCH_NAME="arm64"
        ;;
    *)
        ui_print " "
        ui_print " ****************************************************"
        ui_print " *         架构不兼容 - 安装中止                   *"
        ui_print " ****************************************************"
        ui_print "  > 检测到架构: $ARCH"
        ui_print "  > 本模块仅支持 arm64 (aarch64) 设备"
        ui_print "  > 请下载对应架构的 frpc/frps 二进制后重新打包"
        ui_print " "
        abort "  > 不支持的架构: $ARCH"
        ;;
esac

ui_print " "
ui_print " ****************************************************"
ui_print " *                                                  *"
ui_print " *   -----  ||  ||  ||||||  |||||   ||   ||  || ||  *"
ui_print " *  //      ||  ||  ||      ||   |  || | ||  || ||  *"
ui_print " *  ||      ||==||  ||||    |||||   || | ||  || ||  *"
ui_print " *  \\\\      ||  ||  ||      || \\\\   ||/ \\\\||  || ||  *"
ui_print " *   -----  ||  ||  ||||||  ||  \\\\  |/   \\\\|  || ||  *"
ui_print " *                                                  *"
ui_print " *         FRPC / FRPS Multi-Instance Module        *"
ui_print " ****************************************************"
ui_print " "
ui_print " ===================================================="
ui_print "  > 模块名称: CHERWIN FRPC 客户端 (多实例 Fork)"
ui_print "  > 模块版本: v1.4.0 (核心 v0.72.1 · 内嵌 MCP 服务器)"
ui_print "  > 模块作者: CHERWIN (fork maintained by Tianxuan666)"
ui_print "  > 设备架构: $ARCH_NAME"
ui_print "  > 支持面板: KernelSU / Magisk"
ui_print " ===================================================="
ui_print " "

. "$MODDIR/lib/frpctl.sh"

ui_print " [1/5] [*] 正在释放模块文件..."
# 文件释放由系统接管，这里只需提示进度

ui_print " [2/5] [*] 检测配置文件..."
mkdir -p "$FRPC_CONF_DIR" "$FRPS_CONF_DIR" "$RUN_DIR" "$LOG_DIR"

# 新布局整目录备份优先：/data/local/tmp/.cherwin_frpc_backup/conf
if [ -d "$FRP_BACKUP_DIR/conf" ]; then
    frp_restore_backup
    ui_print "  > 已从新布局备份恢复实例配置 (frpc/ frps/)"
fi

# 旧 v1.2.x 单文件备份兼容：.frpc_config_backup -> conf/frpc/default.toml
if [ ! -f "$FRPC_CONF_DIR/default.toml" ] && [ -s "$LEGACY_CONFIG_BACKUP" ]; then
    cp "$LEGACY_CONFIG_BACKUP" "$FRPC_CONF_DIR/default.toml" 2>/dev/null
    if [ -f "$FRPC_CONF_DIR/default.toml" ]; then
        ui_print "  > 已从旧版单文件备份迁移 conf/frpc/default.toml"
    fi
fi

# 旧布局迁移 + 配置校验（编码损坏/非法 TOML 会用模板重建）
frp_migrate_legacy
if [ -f "$FRPC_CONF_DIR/default.toml" ]; then
    if frp_verify_conf frpc "$FRPC_CONF_DIR/default.toml"; then
        ui_print "  > 默认实例 conf/frpc/default.toml 校验通过"
    else
        ui_print "  > ⚠ conf/frpc/default.toml 校验未通过（开机 service.sh 会自动用模板重建）"
    fi
else
    ui_print "  > ⚠ 未找到 frpc 实例配置，请打开 WebUI 新建"
fi
[ -f "$FRPS_CONF_DIR/local.toml" ] && ui_print "  > frps 实例模板: conf/frps/local.toml（默认不自启）"
ui_print "  > 首次使用：打开模块 WebUI → 配置页修改 serverAddr / auth.token 后保存"

ui_print " [3/5] [*] 正在配置文件与目录权限..."
SETTINGS_BACKUP="/data/local/tmp/.frpc_settings_backup"
if [ -f "$SETTINGS_BACKUP" ]; then
    cp "$SETTINGS_BACKUP" "$MODDIR/conf/settings.conf" 2>/dev/null || cat "$SETTINGS_BACKUP" > "$MODDIR/conf/settings.conf" 2>/dev/null
    ui_print "  > 已恢复模块设置备份"
else
    ui_print "  > 使用默认模块设置"
fi

ui_print " [4/5] [+] 设置脚本权限..."
set_perm_recursive $MODDIR 0 0 0755 0644
set_perm_recursive $MODDIR/bin 0 0 0755 0755
set_perm_recursive $MODDIR/lib 0 0 0755 0755
set_perm_recursive $MODDIR/server 0 0 0755 0755
if [ -d "$MODDIR/node" ]; then
    set_perm_recursive $MODDIR/node 0 0 0755 0755
    set_perm "$MODDIR/node/bin/node" 0 0 0755 0755
fi
for f in action.sh service.sh start.sh stop.sh restart.sh uninstall.sh customize.sh lib/frpctl.sh server/ctl.sh; do
    set_perm "$MODDIR/$f" 0 0 0755 0755
done
set_perm "$MODDIR/bin/frpc" 0 0 0755 0755
set_perm "$MODDIR/bin/frps" 0 0 0755 0755
# 首次安装生成 conf/mcp.conf（含随机 token，强制启用）
if [ -x "$MODDIR/node/bin/node" ]; then
    LD_LIBRARY_PATH="$MODDIR/node/lib" "$MODDIR/node/bin/node" "$MODDIR/server/cli.js" mcp-ensure >/dev/null 2>&1
fi
sleep 1

ui_print " [5/5] [+] 安装大功告成！"
ui_print " ----------------------------------------------------"
ui_print " ----------------------------------------------------"
ui_print " "
ui_print "  [ 使用指南 ]："
ui_print "  1. 实例配置：conf/frpc/<name>.toml 与 conf/frps/<name>.toml。"
ui_print "     同一 server 多隧道 = 同一个 frpc 配置里写多个 [[proxies]]；"
ui_print "     不同 server 或本机 frps = 各自独立实例。"
ui_print "  2. conf/autostart.conf 每行一个自启实例（如 frpc|default）；"
ui_print "     默认仅 frpc|default 自启，frps|local 需手动启动或勾选开机自启。"
ui_print "  3. 在 KernelSU 模块列表点击「⚡」：切换全部自启实例启动/停止。"
ui_print "  4. 点击模块「WebUI ( < > )」按钮打开多实例管理面板（KernelSU WebView）。"
ui_print "  5. 设置页新增「MCP 服务」：默认监听 127.0.0.1:8789，Bearer Token 强制，"
ui_print "     可在设置页查看/重置 token 与开关允许的工具；也可用浏览器打开"
ui_print "     http://127.0.0.1:8789/ 使用 Node 版 WebUI。"
ui_print "  6. 管理面板需在 KernelSU WebView 内打开使用（或本机浏览器访问 127.0.0.1:8789）。"
ui_print " "
ui_print "  感谢使用 CHERWIN 专属定制模块！"
ui_print " "
