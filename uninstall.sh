#!/system/bin/sh
MODDIR=${0%/*}
if [ ! -d "$MODDIR/conf" ] && [ -d "./conf" ]; then MODDIR=$(pwd); fi
[ -d "$MODDIR/conf" ] || MODDIR="/data/adb/modules/CHERWIN_FRPC"
. "$MODDIR/lib/frpctl.sh"

# 停止全部实例（遍历 run/*.pid）
for _pf in "$RUN_DIR"/*.pid; do
    [ -f "$_pf" ] || continue
    _pid=$(tr -dc '0-9' < "$_pf" 2>/dev/null)
    if [ -n "$_pid" ]; then
        kill "$_pid" 2>/dev/null
        sleep 1
        kill -0 "$_pid" 2>/dev/null && kill -9 "$_pid" 2>/dev/null
    fi
    rm -f "$_pf"
done

# 清理备份文件
rm -rf /data/local/tmp/.cherwin_frpc_backup 2>/dev/null
rm -f /data/local/tmp/.frpc_config_backup /data/local/tmp/.frpc_settings_backup 2>/dev/null

# 清理日志
rm -f "$MODDIR/log"/*.log "$MODDIR/log/service.log" 2>/dev/null
