#!/system/bin/sh
# 用法：
#   start.sh                     启动全部开机自启实例（conf/autostart.conf）
#   start.sh frpc default        启动指定实例
#   start.sh frpc-default        启动指定实例（id 形式）
MODDIR=${0%/*}
if [ ! -d "$MODDIR/conf" ] && [ -d "./conf" ]; then MODDIR=$(pwd); fi
[ -d "$MODDIR/conf" ] || MODDIR="/data/adb/modules/CHERWIN_FRPC"
. "$MODDIR/lib/frpctl.sh"

case "$1" in
    frpc|frps)
        if [ -n "$2" ]; then
            frp_start "$1" "$2"
            _rc=$?
            frp_update_description
            exit $_rc
        fi
        echo "usage: $0 <frpc|frps> <name>"
        exit 2
        ;;
    *-*)
        _t=$(frp_type_of "$1")
        _n=$(frp_name_of "$1")
        if [ -f "$(frp_conf_file "$_t" "$_n")" ]; then
            frp_start "$_t" "$_n"
            _rc=$?
            frp_update_description
            exit $_rc
        fi
        echo "ERROR: 实例不存在: $1"
        exit 1
        ;;
    "")
        frp_start_all
        ;;
    *)
        echo "usage: $0 [frpc|frps <name> | <type>-<name>]"
        exit 2
        ;;
esac
