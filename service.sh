#!/system/bin/sh
MODDIR=${0%/*}
if [ ! -d "$MODDIR/conf" ] && [ -d "./conf" ]; then MODDIR=$(pwd); fi
[ -d "$MODDIR/conf" ] || MODDIR="/data/adb/modules/CHERWIN_FRPC"

. "$MODDIR/lib/frpctl.sh"

chmod 755 "$BIN_DIR/frpc" "$BIN_DIR/frps" 2>/dev/null
mkdir -p "$RUN_DIR" "$LOG_DIR" "$FRPC_CONF_DIR" "$FRPS_CONF_DIR"

# 开机恢复整目录配置备份（/data/local/tmp/.cherwin_frpc_backup/conf）
if [ -d "$FRP_BACKUP_DIR/conf" ]; then
    frp_restore_backup
fi

# 旧单实例布局迁移（conf/frpc.toml -> conf/frpc/default.toml）
# 同时校验配置；编码损坏/非法 TOML 会用 conf/templates/frpc.toml 重建
frp_migrate_legacy

# 加载自定义设置（优先从备份恢复）
SETTINGS_FILE="$MODDIR/conf/settings.conf"
SETTINGS_BACKUP="/data/local/tmp/.frpc_settings_backup"
if [ -f "$SETTINGS_BACKUP" ]; then
    if ! diff "$SETTINGS_FILE" "$SETTINGS_BACKUP" >/dev/null 2>&1; then
        cp "$SETTINGS_BACKUP" "$SETTINGS_FILE" 2>/dev/null
        frp_log "Restored settings.conf from backup"
    fi
fi
[ -f "$SETTINGS_FILE" ] && . "$SETTINGS_FILE"
SCHEDULER_ENABLED=${SCHEDULER_ENABLED:-0}
SCHEDULER_START=${SCHEDULER_START:-08:00}
SCHEDULER_END=${SCHEDULER_END:-22:00}
CHECK_INTERVAL=${CHECK_INTERVAL:-60}
SLEEP_MAX=${SLEEP_MAX:-3600}
NETWORK_GUARD=${NETWORK_GUARD:-1}
FAULT_RESTART=${FAULT_RESTART:-1}
BATTERY_PROTECT=${BATTERY_PROTECT:-1}
BATTERY_LEVEL=${BATTERY_LEVEL:-20}

# 低电量保护（暂缓项：沿用原阈值/判定逻辑，仅从单实例 frpc 扩展为停止全部自启动实例）
check_battery_and_stop() {
    while true; do
        sleep 300
        [ "$BATTERY_PROTECT" = "1" ] || continue
        local _ids=$(frp_autostart_ids)
        [ -n "$_ids" ] || continue
        local _any=0 _id
        for _id in $_ids; do
            frp_is_running "$_id" && _any=1
        done
        [ "$_any" = "1" ] || continue
        local _battery_level=$(dumpsys battery | grep "level:" | awk '{print $2}')
        local _status=$(dumpsys battery | grep "status:" | awk '{print $2}')
        case "$_battery_level" in
            ''|*[!0-9]*) continue ;;
        esac
        if [ "$_battery_level" -lt "$BATTERY_LEVEL" ] && [ "$_status" != "2" ] && [ "$_status" != "5" ]; then
            for _id in $_ids; do
                if frp_is_running "$_id"; then
                    frp_stop "${_id%%-*}" "${_id#*-}" >/dev/null 2>&1
                fi
            done
            frp_log "Auto-stopped frp instances: Battery critical (${_battery_level}% < ${BATTERY_LEVEL}%) and not charging."
            frp_update_description
        fi
        sleep 300
    done
}

# 连接异常自动重启监测（暂缓项：沿用原日志启发式，按实例遍历）
watchdog_connection() {
    frp_log "Watchdog started (FAULT_RESTART=${FAULT_RESTART})"
    while true; do
        sleep 20
        [ "$FAULT_RESTART" = "1" ] || continue
        local _ids=$(frp_autostart_ids)
        [ -n "$_ids" ] || continue
        for _id in $_ids; do
            local _t=${_id%%-*} _n=${_id#*-}
            local _lf=$(frp_log_file "$_id")
            if ! frp_is_running "$_id"; then
                frp_log "Watchdog: $_id died, restarting"
                frp_start "$_t" "$_n" >/dev/null 2>&1
                continue
            fi
            # 日志错误启发式只针对 frpc（frps 为服务端，无 login to server 语义）
            [ "$_t" = "frpc" ] || continue
            local recent=$(tail -n 3 "$_lf" 2>/dev/null)
            if echo "$recent" | grep -q "login to server success"; then
                :
            elif echo "$recent" | grep -Eq "connect to server error|login to server failed|i/o timeout|connection refused|i/o deadline"; then
                frp_log "Watchdog: errors detected in $_id, restarting frpc"
                frp_restart "$_t" "$_n" >/dev/null 2>&1
            fi
        done
    done
}

# 调度器主循环（定时时段 + 网络守卫，作用于全部自启动实例）
scheduler_loop() {
    while true; do
        # 每次循环重新加载设置（WebUI 修改后可即时生效）
        [ -f "$SETTINGS_FILE" ] && . "$SETTINGS_FILE"
        # 备份设置（供下次刷入时恢复）
        cp "$SETTINGS_FILE" "$SETTINGS_BACKUP" 2>/dev/null
        SCHEDULER_ENABLED=${SCHEDULER_ENABLED:-0}
        SCHEDULER_START=${SCHEDULER_START:-08:00}
        SCHEDULER_END=${SCHEDULER_END:-22:00}
        CHECK_INTERVAL=${CHECK_INTERVAL:-60}
        SLEEP_MAX=${SLEEP_MAX:-3600}
        NETWORK_GUARD=${NETWORK_GUARD:-1}

        # ── 时间段检查 ──
        local in_schedule=1
        if [ "$SCHEDULER_ENABLED" = "1" ]; then
            local now=$(date +%H%M)
            local start_t=$(echo "$SCHEDULER_START" | tr -d ':')
            local end_t=$(echo "$SCHEDULER_END" | tr -d ':')
            if [ "$now" -lt "$start_t" ] || [ "$now" -ge "$end_t" ]; then
                in_schedule=0
            fi
        fi

        if [ "$in_schedule" = "0" ]; then
            frp_stop_all >/dev/null 2>&1
            frp_log "调度器: 非运行时段 (${SCHEDULER_START}-${SCHEDULER_END}), 休眠 ${SLEEP_MAX}s"
            sleep "$SLEEP_MAX"
            continue
        fi

        # ── 网络检测 ──
        if [ "$NETWORK_GUARD" = "1" ]; then
            local net_ok=false
            ping -c 1 -W 3 8.8.8.8 >/dev/null 2>&1 && net_ok=true
            if ! $net_ok; then
                ping -c 1 -W 3 114.114.114.114 >/dev/null 2>&1 && net_ok=true
            fi
            if ! $net_ok && getprop net.dns1 >/dev/null 2>&1 && [ -n "$(getprop net.dns1)" ]; then
                net_ok=true
            fi
            if ! $net_ok; then
                frp_stop_all >/dev/null 2>&1
                frp_log "调度器: 网络不可用, 等待 ${CHECK_INTERVAL}s"
                sleep "$CHECK_INTERVAL"
                continue
            fi
        fi

        # ── 启动全部自启动实例（如未运行） ──
        frp_start_all >/dev/null 2>&1

        # ── 等待下次检查（自愈由独立的 watchdog 处理） ──
        sleep "$CHECK_INTERVAL"
    done
}

# Wait for network（首次启动等待）
for i in 1 2 3 4 5 6 7 8; do
    if getprop net.dns1 >/dev/null 2>&1 && [ -n "$(getprop net.dns1)" ]; then
        break
    fi
    sleep 2
done

frp_start_all

# 启动 Node WebUI + MCP 服务（需要内置 node 运行时；失败不影响 frp 实例）
if [ -x "$MODDIR/node/bin/node" ] && [ -f "$MODDIR/server/webServer.js" ]; then
    sh "$MODDIR/server/ctl.sh" start >/dev/null 2>&1
fi

nohup scheduler_loop > /dev/null 2>&1 &
nohup check_battery_and_stop > /dev/null 2>&1 &
nohup watchdog_connection > /dev/null 2>&1 &
