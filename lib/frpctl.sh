#!/system/bin/sh
# frpctl.sh - CHERWIN_FRPC fork 多实例管理器（frpc + frps）
#
# 实例模型：
#   conf/frpc/<name>.toml -> 实例 id: frpc-<name>，进程 bin/frpc，PID run/frpc-<name>.pid，日志 log/frpc-<name>.log
#   conf/frps/<name>.toml -> 实例 id: frps-<name>，进程 bin/frps，PID run/frps-<name>.pid，日志 log/frps-<name>.log
#   conf/autostart.conf   -> 每行 "frpc|<name>" 或 "frps|<name>"；文件不存在时默认全部实例自启
#
# 直接执行用法：
#   frpctl.sh list                          列出全部实例 type|name|conf
#   frpctl.sh status                        显示全部实例运行状态
#   frpctl.sh autostart                     列出开机自启实例 id
#   frpctl.sh start <frpc|frps> <name>      启动一个实例
#   frpctl.sh stop  <frpc|frps> <name>      停止一个实例
#   frpctl.sh restart <frpc|frps> <name>    重启一个实例
#   frpctl.sh start-all | stop-all | restart-all
#   frpctl.sh create <frpc|frps> <name>     从 conf/templates 新建实例（自动分配不冲突端口）
#   frpctl.sh update-desc                   刷新 module.prop description
#
# 亦可被 service.sh / start.sh / stop.sh / restart.sh / action.sh 用 "." source 后调用内部函数。

if [ -z "$MODDIR" ] || [ ! -d "$MODDIR/conf" ]; then
    _frpctl_self=${0%/*}
    [ "$_frpctl_self" = "$0" ] && _frpctl_self="."
    if [ -d "$_frpctl_self/conf" ]; then
        MODDIR=$(cd "$_frpctl_self" && pwd)
    elif [ -d "$_frpctl_self/../conf" ]; then
        MODDIR=$(cd "$_frpctl_self/.." && pwd)
    else
        MODDIR="/data/adb/modules/CHERWIN_FRPC"
    fi
fi

CONF_DIR="$MODDIR/conf"
FRPC_CONF_DIR="$CONF_DIR/frpc"
FRPS_CONF_DIR="$CONF_DIR/frps"
SAMPLES_DIR="$CONF_DIR/samples"
TEMPLATES_DIR="$CONF_DIR/templates"
RUN_DIR="$MODDIR/run"
LOG_DIR="$MODDIR/log"
BIN_DIR="$MODDIR/bin"
AUTOSTART_FILE="$CONF_DIR/autostart.conf"
FRP_BACKUP_DIR="/data/local/tmp/.cherwin_frpc_backup"
LEGACY_CONFIG_BACKUP="/data/local/tmp/.frpc_config_backup"

_now() { date "+%Y-%m-%d %H:%M:%S"; }

frp_log() {
    mkdir -p "$LOG_DIR" 2>/dev/null
    echo "[$(_now)] $*" >> "$LOG_DIR/service.log"
}

# ---------- 基础路径 / 解析 ----------
frp_type_of() { echo "${1%%-*}"; }
frp_name_of() { echo "${1#*-}"; }
frp_conf_file() { echo "$CONF_DIR/$1/$2.toml"; }
frp_pid_file() { echo "$RUN_DIR/$1.pid"; }
frp_log_file() { echo "$LOG_DIR/$1.log"; }
frp_bin_for() {
    case "$1" in
        frps) echo "$BIN_DIR/frps" ;;
        *) echo "$BIN_DIR/frpc" ;;
    esac
}

# 列出实例：输出 "type|name|conf"
frp_list_instances() {
    local _types _t _f _n
    if [ -n "$1" ]; then
        _types="$1"
    else
        _types="frpc frps"
    fi
    for _t in $_types; do
        for _f in "$CONF_DIR/$_t"/*.toml; do
            [ -f "$_f" ] || continue
            _n=${_f##*/}
            _n=${_n%.toml}
            echo "$_t|$_n|$_f"
        done
    done
}

# 列出自启动实例 id（如 frpc-default）
frp_autostart_ids() {
    local _t _n _rest
    if [ -f "$AUTOSTART_FILE" ]; then
        while IFS='|' read -r _t _n _rest; do
            _t=$(printf '%s' "$_t" | tr -d ' \t\r')
            _n=$(printf '%s' "$_n" | tr -d ' \t\r')
            case "$_t" in frpc|frps) ;; *) continue ;; esac
            [ -n "$_n" ] || continue
            [ -f "$CONF_DIR/$_t/$_n.toml" ] || continue
            echo "$_t-$_n"
        done < "$AUTOSTART_FILE"
    else
        frp_list_instances | while IFS='|' read -r _t _n _f; do
            echo "$_t-$_n"
        done
    fi
}

# TOML 读取（支持 top-level 点号键 webServer.port 与 [webServer] port 两种写法）
frp_toml_get() {
    local _file _key
    _file=$1
    _key=$2
    awk -v key="$_key" '
        BEGIN { sec = "" }
        /^[[:space:]]*#/ { next }
        /^[[:space:]]*\[/ {
            s = $0
            sub(/^[[:space:]]*\[+/, "", s)
            sub(/\].*$/, "", s)
            gsub(/[[:space:]]/, "", s)
            sec = s
            next
        }
        {
            line = $0
            eq = index(line, "=")
            if (eq == 0) next
            k = substr(line, 1, eq - 1)
            v = substr(line, eq + 1)
            gsub(/^[[:space:]]+/, "", k)
            gsub(/[[:space:]]+$/, "", k)
            gsub(/^[[:space:]]+/, "", v)
            gsub(/[[:space:]]+$/, "", v)
            sub(/[[:space:]]*#.*$/, "", v)
            gsub(/"/, "", v)
            if (sec == "") full = k; else full = sec "." k
            if (full == key) { print v; exit }
        }
    ' "$_file" 2>/dev/null | tr -d '\r' | head -n 1
}

# 实例占用的监听端口（用于 stop 后等待端口释放）
frp_listen_port_num() {
    local _type _name _conf _p
    _type=$1
    _name=$2
    _conf=$(frp_conf_file "$_type" "$_name")
    case "$_type" in
        frpc)
            _p=$(frp_toml_get "$_conf" "webServer.port")
            case "$_p" in ''|*[!0-9]*) echo 0 ;; *) echo "$_p" ;; esac
            ;;
        frps)
            _p=$(frp_toml_get "$_conf" "bindPort")
            case "$_p" in ''|*[!0-9]*) echo 7000 ;; *) echo "$_p" ;; esac
            ;;
        *)
            echo 0
            ;;
    esac
}

frp_used_ports() {
    local _f _k _v
    for _f in "$FRPC_CONF_DIR"/*.toml "$FRPS_CONF_DIR"/*.toml; do
        [ -f "$_f" ] || continue
        for _k in webServer.port metricsServer.port bindPort vhostHTTPPort vhostHTTPSPort; do
            _v=$(frp_toml_get "$_f" "$_k")
            case "$_v" in ''|*[!0-9]*) ;; *) echo "$_v" ;; esac
        done
    done | sort -n | uniq | tr '\n' ' '
}

frp_next_free_port() {
    local _p _used
    _p=$1
    _used=" $(frp_used_ports) "
    while printf '%s' "$_used" | grep -q " $_p "; do
        _p=$((_p + 1))
    done
    echo "$_p"
}

# ---------- 进程状态 ----------
frp_is_running() {
    local _id _pf _p _t
    _id=$1
    _pf=$(frp_pid_file "$_id")
    [ -f "$_pf" ] || return 1
    _p=$(tr -dc '0-9' < "$_pf" 2>/dev/null)
    [ -n "$_p" ] || return 1
    kill -0 "$_p" 2>/dev/null || return 1
    _t=${_id%%-*}
    if [ -r "/proc/$_p/cmdline" ]; then
        if tr '\0' ' ' < "/proc/$_p/cmdline" 2>/dev/null | grep -q "/$_t"; then
            return 0
        fi
        return 1
    fi
    return 0
}

frp_status_line() {
    local _id
    _id=$1
    if frp_is_running "$_id"; then
        echo "▶️ 运行中 (PID: $(cat "$(frp_pid_file "$_id")" 2>/dev/null))"
    else
        echo "⏹️ 已停止"
    fi
}

# 刷新 module.prop 的 description（汇总 autostart 实例）
frp_update_description() {
    local _id _run _stop _desc
    [ -f "$MODDIR/module.prop" ] || return 0
    _run=""
    _stop=""
    for _id in $(frp_autostart_ids); do
        if frp_is_running "$_id"; then
            _run="$_run $_id($(cat "$(frp_pid_file "$_id")" 2>/dev/null))"
        else
            _stop="$_stop $_id"
        fi
    done
    if [ -n "$_run" ]; then
        _desc="▶️ 运行中:${_run}"
        [ -n "$_stop" ] && _desc="$_desc | ⏹️ 停止:${_stop}"
    else
        _desc="⏹️ 已停止"
    fi
    awk -v d="$_desc" '
        BEGIN { done = 0 }
        /^description=/ { print "description=" d; done = 1; next }
        { print }
        END { if (!done) print "description=" d }
    ' "$MODDIR/module.prop" > "$MODDIR/module.prop.tmp" 2>/dev/null && mv "$MODDIR/module.prop.tmp" "$MODDIR/module.prop"
}

# ---------- 备份 / 恢复 / 旧布局迁移 ----------
frp_backup_conf() {
    local _t
    mkdir -p "$FRP_BACKUP_DIR/conf" 2>/dev/null || return 1
    for _t in frpc frps; do
        if [ -d "$CONF_DIR/$_t" ]; then
            mkdir -p "$FRP_BACKUP_DIR/conf/$_t" 2>/dev/null
            cp "$CONF_DIR/$_t"/*.toml "$FRP_BACKUP_DIR/conf/$_t/" 2>/dev/null
        fi
    done
    [ -f "$AUTOSTART_FILE" ] && cp "$AUTOSTART_FILE" "$FRP_BACKUP_DIR/conf/autostart.conf" 2>/dev/null
    frp_log "Backed up conf -> $FRP_BACKUP_DIR/conf"
    return 0
}

frp_restore_backup() {
    local _t
    [ -d "$FRP_BACKUP_DIR/conf" ] || return 0
    for _t in frpc frps; do
        if [ -d "$FRP_BACKUP_DIR/conf/$_t" ]; then
            mkdir -p "$CONF_DIR/$_t"
            cp "$FRP_BACKUP_DIR/conf/$_t"/*.toml "$CONF_DIR/$_t/" 2>/dev/null
        fi
    done
    if [ -f "$FRP_BACKUP_DIR/conf/autostart.conf" ]; then
        cp "$FRP_BACKUP_DIR/conf/autostart.conf" "$AUTOSTART_FILE" 2>/dev/null
    fi
    frp_log "Restored conf backup from $FRP_BACKUP_DIR"
    return 0
}

# 校验配置：0=合法；1=配置非法；其他=无法执行
frp_verify_conf() {
    local _bin
    _bin=$(frp_bin_for "$1")
    [ -x "$_bin" ] || return 2
    "$_bin" verify -c "$2" >/dev/null 2>&1
}

# 旧单实例布局 -> conf/frpc/<name>.toml + conf/frps/<name>.toml
frp_migrate_legacy() {
    local _cand _rc
    mkdir -p "$FRPC_CONF_DIR" "$FRPS_CONF_DIR" "$RUN_DIR" "$LOG_DIR"

    # 1) 已存在 default.toml 但编码/语法损坏（升级自 v1.2.x 的乱码 conf/frpc.toml）→ 重建
    if [ -f "$FRPC_CONF_DIR/default.toml" ]; then
        frp_verify_conf frpc "$FRPC_CONF_DIR/default.toml"
        _rc=$?
        if [ "$_rc" = "1" ]; then
            mkdir -p "$CONF_DIR/legacy"
            cp "$FRPC_CONF_DIR/default.toml" "$CONF_DIR/legacy/frpc.default.invalid.bak" 2>/dev/null
            if [ -f "$TEMPLATES_DIR/frpc.toml" ]; then
                cp "$TEMPLATES_DIR/frpc.toml" "$FRPC_CONF_DIR/default.toml"
                frp_log "conf/frpc/default.toml invalid (verify rc=1); rebuilt from template"
            fi
        fi
    fi

    # 2) 旧布局迁移：conf/frpc.toml 或旧单文件备份 -> conf/frpc/default.toml
    if [ ! -f "$FRPC_CONF_DIR/default.toml" ]; then
        _cand=""
        [ -s "$CONF_DIR/frpc.toml" ] && _cand="$CONF_DIR/frpc.toml"
        [ -z "$_cand" ] && [ -s "$LEGACY_CONFIG_BACKUP" ] && _cand="$LEGACY_CONFIG_BACKUP"
        if [ -n "$_cand" ]; then
            cp "$_cand" "$FRPC_CONF_DIR/default.toml.tmp" 2>/dev/null
            frp_verify_conf frpc "$FRPC_CONF_DIR/default.toml.tmp"
            if [ "$?" = "0" ]; then
                mv "$FRPC_CONF_DIR/default.toml.tmp" "$FRPC_CONF_DIR/default.toml"
                frp_log "Migrated $_cand -> conf/frpc/default.toml"
            else
                rm -f "$FRPC_CONF_DIR/default.toml.tmp"
                frp_log "Legacy config $_cand invalid (UTF-8/TOML); falling back to template"
            fi
        fi
        if [ ! -f "$FRPC_CONF_DIR/default.toml" ]; then
            if [ -f "$TEMPLATES_DIR/frpc.toml" ]; then
                cp "$TEMPLATES_DIR/frpc.toml" "$FRPC_CONF_DIR/default.toml"
            elif [ -f "$CONF_DIR/frpc.toml.template" ]; then
                cp "$CONF_DIR/frpc.toml.template" "$FRPC_CONF_DIR/default.toml"
            fi
            frp_log "Created conf/frpc/default.toml from template"
        fi
    fi

    # 3) 归档旧文件，避免与 WebUI/新脚本混淆
    if [ -f "$CONF_DIR/frpc.toml" ] || [ -f "$CONF_DIR/frpc.toml.template" ]; then
        mkdir -p "$CONF_DIR/legacy"
        [ -f "$CONF_DIR/frpc.toml" ] && mv "$CONF_DIR/frpc.toml" "$CONF_DIR/legacy/frpc.toml.bak" 2>/dev/null
        [ -f "$CONF_DIR/frpc.toml.template" ] && mv "$CONF_DIR/frpc.toml.template" "$CONF_DIR/legacy/frpc.toml.template.bak" 2>/dev/null
    fi

    # 4) autostart.conf 缺省生成
    if [ ! -f "$AUTOSTART_FILE" ]; then
        : > "$AUTOSTART_FILE"
        if [ -f "$FRPC_CONF_DIR/default.toml" ]; then
            echo "frpc|default" >> "$AUTOSTART_FILE"
        fi
        frp_log "Created conf/autostart.conf"
    fi
    return 0
}

# ---------- 实例生命周期 ----------
frp_wait_login_and_backup() {
    local _id _lf _i
    _id=$1
    _lf=$(frp_log_file "$_id")
    _i=0
    while [ "$_i" -lt 6 ]; do
        if tail -n 50 "$_lf" 2>/dev/null | grep -q "login to server success"; then
            frp_backup_conf
            frp_log "Config backed up after $_id login success"
            return 0
        fi
        sleep 5
        _i=$((_i + 1))
    done
    return 1
}

frp_start() {
    local _t _n _id _conf _pf _lf _bin _pid
    _t=$1
    _n=$2
    case "$_t" in frpc|frps) ;; *) echo "ERROR: type must be frpc or frps"; return 1 ;; esac
    [ -n "$_n" ] || { echo "ERROR: instance name required"; return 1; }
    _id="$_t-$_n"
    _conf=$(frp_conf_file "$_t" "$_n")
    if [ ! -f "$_conf" ]; then
        frp_log "ERROR config not found: $_conf"
        echo "ERROR: 配置文件不存在: $_conf"
        return 1
    fi
    mkdir -p "$RUN_DIR" "$LOG_DIR"
    _pf=$(frp_pid_file "$_id")
    _lf=$(frp_log_file "$_id")
    _bin=$(frp_bin_for "$_t")
    [ -x "$_bin" ] || chmod 755 "$_bin" 2>/dev/null
    if [ ! -x "$_bin" ]; then
        echo "ERROR: 可执行文件缺失或不可执行: $_bin"
        return 1
    fi
    if frp_is_running "$_id"; then
        echo "$_id 已在运行中 (PID: $(cat "$_pf" 2>/dev/null))"
        return 0
    fi
    rm -f "$_pf"

    # frpc 旧配置兜底：注入 loginFailExit = false，防止首次连接失败即退出
    if [ "$_t" = "frpc" ] && ! grep -Eq '^[[:space:]]*loginFailExit[[:space:]]*=' "$_conf" 2>/dev/null; then
        { echo "loginFailExit = false"; echo ""; cat "$_conf"; } > "$_conf.tmp" 2>/dev/null && mv "$_conf.tmp" "$_conf"
        frp_log "Injected loginFailExit = false into $_conf"
    fi

    nohup "$_bin" -c "$_conf" >> "$_lf" 2>&1 &
    _pid=$!
    echo "$_pid" > "$_pf"
    frp_log "Started $_id with PID $_pid"
    echo "$_id 已启动 (PID: $_pid)"
    if [ "$_t" = "frpc" ]; then
        # 登录成功后自动备份配置（后台等待，不阻塞）
        nohup sh "$MODDIR/lib/frpctl.sh" _waitlogin "$_id" >/dev/null 2>&1 &
    fi
    return 0
}

frp_stop() {
    local _t _n _id _pf _pid _i _port _hex
    _t=$1
    _n=$2
    _id="$_t-$_n"
    _pf=$(frp_pid_file "$_id")
    if frp_is_running "$_id"; then
        _pid=$(tr -dc '0-9' < "$_pf" 2>/dev/null)
        kill "$_pid" 2>/dev/null
        _i=0
        while kill -0 "$_pid" 2>/dev/null && [ "$_i" -lt 5 ]; do
            sleep 1
            _i=$((_i + 1))
        done
        if kill -0 "$_pid" 2>/dev/null; then
            kill -9 "$_pid" 2>/dev/null
        fi
        frp_log "Stopped $_id (PID $_pid)"
        echo "$_id 已停止 (PID: $_pid)"
    else
        echo "$_id 未在运行"
    fi
    rm -f "$_pf"
    # 等该实例配置的监听端口释放（frpc: webServer.port；frps: bindPort）
    _port=$(frp_listen_port_num "$_t" "$_n")
    if [ "$_port" -gt 0 ] 2>/dev/null; then
        _hex=$(printf "%04X" "$_port")
        _i=0
        while [ "$_i" -lt 5 ]; do
            grep -q ":$hex" /proc/net/tcp /proc/net/tcp6 2>/dev/null || break
            sleep 1
            _i=$((_i + 1))
        done
    fi
    return 0
}

frp_restart() {
    frp_stop "$1" "$2"
    frp_start "$1" "$2"
}

frp_create() {
    local _t _n _conf _tpl _wp _bp _mp
    _t=$1
    _n=$2
    case "$_t" in frpc|frps) ;; *) echo "ERROR: type must be frpc or frps"; return 1 ;; esac
    case "$_n" in ''|*[!a-zA-Z0-9_-]*) echo "ERROR: 实例名只允许字母/数字/-/_"; return 1 ;; esac
    _conf=$(frp_conf_file "$_t" "$_n")
    if [ -f "$_conf" ]; then
        echo "ERROR: 实例已存在: $_conf"
        return 1
    fi
    _tpl="$TEMPLATES_DIR/$_t.toml"
    if [ ! -f "$_tpl" ]; then
        echo "ERROR: 模板不存在: $_tpl"
        return 1
    fi
    mkdir -p "$CONF_DIR/$_t"
    cp "$_tpl" "$_conf"
    if [ "$_t" = "frpc" ]; then
        _wp=$(frp_next_free_port 7401)
        sed -i "s/^webServer\\.port = 7400\$/webServer.port = $_wp/" "$_conf"
    else
        _bp=$(frp_next_free_port 7001)
        _wp=$(frp_next_free_port 7501)
        _mp=$(frp_next_free_port 7402)
        sed -i "s/^bindPort = 7000\$/bindPort = $_bp/" "$_conf"
        sed -i "s/^webServer\\.port = 7500\$/webServer.port = $_wp/" "$_conf"
        sed -i "s/^metricsServer\\.port = 7402\$/metricsServer.port = $_mp/" "$_conf"
    fi
    frp_log "Created instance $_t/$_n ($_conf)"
    echo "$_t-$_n"
    return 0
}

frp_start_all() {
    local _id
    for _id in $(frp_autostart_ids); do
        frp_start "$(frp_type_of "$_id")" "$(frp_name_of "$_id")"
    done
    frp_update_description
}

frp_stop_all() {
    local _id
    for _id in $(frp_autostart_ids); do
        frp_stop "$(frp_type_of "$_id")" "$(frp_name_of "$_id")"
    done
    frp_update_description
}

frp_restart_all() {
    local _id
    for _id in $(frp_autostart_ids); do
        frp_restart "$(frp_type_of "$_id")" "$(frp_name_of "$_id")"
    done
    frp_update_description
}

frp_status_all() {
    local _id _t _n _f _auto _flag
    _auto=" $(frp_autostart_ids | tr '\n' ' ') "
    for _t in frpc frps; do
        for _f in "$CONF_DIR/$_t"/*.toml; do
            [ -f "$_f" ] || continue
            _n=${_f##*/}
            _n=${_n%.toml}
            _id="$_t-$_n"
            case "$_auto" in *" $_id "*) _flag="[自启]" ;; *) _flag="[手动]" ;; esac
            echo "$_id $_flag $(frp_status_line "$_id")"
        done
    done
}

# ---------- CLI 入口（仅当直接执行 frpctl.sh 时） ----------
case "${0##*/}" in
    frpctl.sh)
        _cmd=$1
        shift 2>/dev/null
        case "$_cmd" in
            list)
                frp_list_instances
                ;;
            status)
                frp_status_all
                ;;
            autostart)
                frp_autostart_ids
                ;;
            start|stop|restart)
                if [ -z "$1" ] || [ -z "$2" ]; then
                    echo "usage: frpctl.sh $_cmd <frpc|frps> <name>"
                    exit 2
                fi
                frp_$_cmd "$1" "$2"
                [ "$_cmd" = "start" ] || [ "$_cmd" = "stop" ] || [ "$_cmd" = "restart" ] && frp_update_description
                ;;
            start-all)
                frp_start_all
                ;;
            stop-all)
                frp_stop_all
                ;;
            restart-all)
                frp_restart_all
                ;;
            create)
                if [ -z "$1" ] || [ -z "$2" ]; then
                    echo "usage: frpctl.sh create <frpc|frps> <name>"
                    exit 2
                fi
                frp_create "$1" "$2"
                ;;
            update-desc)
                frp_update_description
                ;;
            _waitlogin)
                frp_wait_login_and_backup "$1"
                ;;
            *)
                echo "usage: frpctl.sh {list|status|autostart|start|stop|restart|start-all|stop-all|restart-all|create|update-desc} [type] [name]"
                exit 2
                ;;
        esac
        ;;
esac
