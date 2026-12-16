#!/system/bin/sh
# server/ctl.sh — CHERWIN_FRPC Node WebUI/MCP 服务生命周期管理
# 用法：ctl.sh {start|stop|restart|status}

_self=${0%/*}
[ "$_self" = "$0" ] && _self=.
if [ -n "$MODDIR" ] && [ -f "$MODDIR/server/webServer.js" ]; then
    :
elif [ -f "$_self/../server/webServer.js" ]; then
    MODDIR=$(cd "$_self/.." && pwd)
elif [ -f "$_self/webServer.js" ]; then
    MODDIR=$(cd "$_self/.." && pwd)
else
    MODDIR="/data/adb/modules/CHERWIN_FRPC"
fi

NODE_DIR="$MODDIR/node"
NODE_BIN="$NODE_DIR/bin/node"
SERVER_JS="$MODDIR/server/webServer.js"
PID_FILE="$MODDIR/run/webui.pid"
LOG_FILE="$MODDIR/log/webui.log"

export LD_LIBRARY_PATH="$NODE_DIR/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

_get_pid() {
    [ -f "$PID_FILE" ] || return 1
    _p=$(tr -dc '0-9' < "$PID_FILE" 2>/dev/null)
    [ -n "$_p" ] || return 1
    echo "$_p"
}

_running() {
    _p=$(_get_pid) || return 1
    kill -0 "$_p" 2>/dev/null || return 1
    if [ -r "/proc/$_p/cmdline" ]; then
        tr '\0' ' ' < "/proc/$_p/cmdline" 2>/dev/null | grep -q "webServer.js" || return 1
    fi
    return 0
}

start_server() {
    if _running; then
        echo "already running (PID $(_get_pid))"
        return 0
    fi
    rm -f "$PID_FILE"
    [ -x "$NODE_BIN" ] || { echo "ERROR: node runtime missing: $NODE_BIN"; return 1; }
    [ -f "$SERVER_JS" ] || { echo "ERROR: server/webServer.js missing"; return 1; }
    mkdir -p "$MODDIR/run" "$MODDIR/log" "$MODDIR/conf/frpc" "$MODDIR/conf/frps"
    nohup "$NODE_BIN" "$SERVER_JS" >> "$LOG_FILE" 2>&1 &
    _pid=$!
    echo "$_pid" > "$PID_FILE"
    echo "started (PID $_pid)"
    return 0
}

stop_server() {
    _p=$(_get_pid) || { echo "not running"; rm -f "$PID_FILE"; return 0; }
    if kill -0 "$_p" 2>/dev/null; then
        kill "$_p" 2>/dev/null
        _i=0
        while kill -0 "$_p" 2>/dev/null && [ "$_i" -lt 5 ]; do
            sleep 1
            _i=$((_i + 1))
        done
        if kill -0 "$_p" 2>/dev/null; then
            kill -9 "$_p" 2>/dev/null
        fi
        echo "stopped (PID $_p)"
    else
        echo "not running"
    fi
    rm -f "$PID_FILE"
    return 0
}

case "$1" in
    start) start_server ;;
    stop) stop_server ;;
    restart) stop_server; start_server ;;
    status)
        if _running; then
            echo "running (PID $(_get_pid))"
        else
            echo "stopped"
            exit 1
        fi
        ;;
    *)
        echo "usage: ctl.sh {start|stop|restart|status}"
        exit 2
        ;;
esac
