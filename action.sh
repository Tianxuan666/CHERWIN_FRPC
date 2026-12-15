#!/system/bin/sh
# KernelSU / Magisk 模块列表「▶」快捷启停：任一自启动实例在运行 -> 全部停止；否则 -> 全部启动。
MODDIR=${0%/*}
if [ ! -d "$MODDIR/conf" ] && [ -d "./conf" ]; then MODDIR=$(pwd); fi
[ -d "$MODDIR/conf" ] || MODDIR="/data/adb/modules/CHERWIN_FRPC"
. "$MODDIR/lib/frpctl.sh"

frp_migrate_legacy

_any=0
for _id in $(frp_autostart_ids); do
    if frp_is_running "$_id"; then
        _any=1
        break
    fi
done

if [ "$_any" = "1" ]; then
    frp_stop_all
else
    frp_start_all
fi
frp_update_description
