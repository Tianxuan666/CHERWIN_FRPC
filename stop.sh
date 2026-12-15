#!/system/bin/sh
# 用法：
#   stop.sh                      停止全部开机自启实例（conf/autostart.conf）
#   stop.sh frpc default         停止指定实例
#   stop.sh frpc-default         停止指定实例（id 形式）
MODDIR=${0%/*}
if [ ! -d "$MODDIR/conf" ] && [ -d "./conf" ]; then MODDIR=$(pwd); fi
[ -d "$MODDIR/conf" ] || MODDIR="/data/adb/modules/CHERWIN_FRPC"
. "$MODDIR/lib/frpctl.sh"

case "$1" in
    frpc|frps)
        if [ -n "$2" ]; then
            frp_stop "$1" "$2"
            frp_update_description
            exit 0
        fi
        echo "usage: $0 <frpc|frps> <name>"
        exit 2
        ;;
    *-*)
        _t=$(frp_type_of "$1")
        _n=$(frp_name_of "$1")
        if [ -f "$(frp_conf_file "$_t" "$_n")" ]; then
            frp_stop "$_t" "$_n"
            frp_update_description
            exit 0
        fi
        echo "ERROR: 实例不存在: $1"
        exit 1
        ;;
    "")
        frp_stop_all
        ;;
    *)
        echo "usage: $0 [frpc|frps <name> | <type>-<name>]"
        exit 2
        ;;
esac
