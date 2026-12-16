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
            grep -q ":$_hex" /proc/net/tcp /proc/net/tcp6 2>/dev/null || break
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

# 实例名校验：支持中文/字母/数字/-/_；≤32 字符（按字节上限 96）；拒绝空白、路径分隔符、引号、shell 元字符与点
frp_valid_name() {
    local _n _len
    _n=$1
    [ -n "$_n" ] || return 1
    case "$_n" in
        *[[:space:]]*) return 1 ;;
        */*|*\\*|*\"*|*\'*|*\`*|*\$*|*'|'*|*'&'*|*';'*|*'<'*|*'>'*|*'*'*|*'?'*|*'~'*|*'!'*|*'@'*|*'#'*|*'%'*|*'^'*|*'{'*|*'}'*|*'('*|*')'*|*'['*|*']'*|*'.'*|*'='*|*','*|*':'*) return 1 ;;
    esac
    _len=$(printf '%s' "$_n" | wc -c 2>/dev/null | tr -dc '0-9')
    [ -n "$_len" ] || _len=0
    [ "$_len" -le 96 ] || return 1
    return 0
}

frp_create() {
    local _t _n _conf _tpl _wp _bp _mp
    _t=$1
    _n=$2
    case "$_t" in frpc|frps) ;; *) echo "ERROR: type must be frpc or frps"; return 1 ;; esac
    if ! frp_valid_name "$_n"; then
        echo "ERROR: 实例名不合法（仅支持中文/字母/数字/-/_，≤32 字符，不能含空格或特殊符号）"
        return 1
    fi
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

# 重命名实例：frp_rename <frpc|frps> <old> <new>
# - 配置文件 conf/<type>/<name>.toml 重命名（实例名 = 文件名；TOML 内部的 [[proxies]]/[[visitors]] 名称是远端隧道名，不动）
# - autostart.conf 对应行同步；log/<type>-<name>.log 跟随重命名
# - 如实例正在运行：先停止，改名完成后不自动启动（返回 RENAMED_RUNNING，由调用方提示重启）
# - 输出：成功 "OK|was_running(0/1)|<new-id>"；失败 "ERROR: ..."
frp_rename() {
    local _t _old _new _oldconf _newconf _oldid _newid _was_running=0 _lf_old _lf_new _pf_old _pf_new
    _t=$1; _old=$2; _new=$3
    case "$_t" in frpc|frps) ;; *) echo "ERROR: type must be frpc or frps"; return 1 ;; esac
    frp_valid_name "$_old" || { echo "ERROR: 旧实例名非法"; return 1; }
    if ! frp_valid_name "$_new"; then
        echo "ERROR: 新名称不合法（仅支持中文/字母/数字/-/_，≤32 字符，不能含空格或特殊符号）"
        return 1
    fi
    _oldconf=$(frp_conf_file "$_t" "$_old")
    _newconf=$(frp_conf_file "$_t" "$_new")
    [ -f "$_oldconf" ] || { echo "ERROR: 实例不存在: $_old"; return 1; }
    [ "$_old" = "$_new" ] && { echo "ERROR: 新旧名称相同"; return 1; }
    [ -f "$_newconf" ] && { echo "ERROR: 目标名称已存在: $_new"; return 1; }

    _oldid="$_t-$_old"; _newid="$_t-$_new"
    if frp_is_running "$_oldid"; then
        _was_running=1
        frp_stop "$_t" "$_old" >/dev/null 2>&1
    fi

    if ! mv "$_oldconf" "$_newconf" 2>/dev/null; then
        echo "ERROR: 重命名配置文件失败"
        return 1
    fi

    # autostart.conf 同步替换该行
    if [ -f "$AUTOSTART_FILE" ] && grep -qxF "$_t|$_old" "$AUTOSTART_FILE" 2>/dev/null; then
        grep -vxF "$_t|$_old" "$AUTOSTART_FILE" > "$AUTOSTART_FILE.rename.tmp" 2>/dev/null
        echo "$_t|$_new" >> "$AUTOSTART_FILE.rename.tmp"
        mv "$AUTOSTART_FILE.rename.tmp" "$AUTOSTART_FILE"
    fi

    # 日志文件跟随重命名（保留历史）
    _lf_old=$(frp_log_file "$_oldid"); _lf_new=$(frp_log_file "$_newid")
    [ -f "$_lf_old" ] && mv "$_lf_old" "$_lf_new" 2>/dev/null
    # 残留 PID 文件一并改名（一般 stop 已删）
    _pf_old=$(frp_pid_file "$_oldid"); _pf_new=$(frp_pid_file "$_newid")
    [ -f "$_pf_old" ] && mv "$_pf_old" "$_pf_new" 2>/dev/null

    frp_log "Renamed instance $_t/$_old -> $_t/$_new (was_running=$_was_running)"
    echo "OK|$_was_running|$_newid"
    return 0
}

# ---------- 运行状态快照（WebUI 单次调用，避免多次 exec） ----------

# 从 frpc 日志推导服务端连接状态：connected|connecting|error|unknown
frp_conn_state() {
    local _lf _line
    _lf=$1
    [ -f "$_lf" ] || { echo stopped; return; }
    _line=$(tail -n 300 "$_lf" 2>/dev/null | grep -E "login to server success|login to server failed|try to connect to server|connect to server error|session shutdown|i/o timeout|connection refused" | tail -n 1)
    case "$_line" in
        *"login to server success"*) echo connected ;;
        *"try to connect to server"*) echo connecting ;;
        *"login to server failed"*|*"connect to server error"*|*"session shutdown"*|*"i/o timeout"*|*"connection refused"*) echo error ;;
        *) echo unknown ;;
    esac
}

# 解析配置里的 [[proxies]] / [[visitors]] 条目：输出 "kind|name|type"
frp_conf_entries() {
    awk '
    function trim(s) { gsub(/^[ \t\r]+/, "", s); gsub(/[ \t\r]+$/, "", s); return s }
    BEGIN { kind = ""; nm = ""; tp = "" }
    /^[ \t]*\[\[proxies\]\]/ {
        if (kind != "" && nm != "") print kind "|" nm "|" tp
        kind = "proxy"; nm = ""; tp = ""; next
    }
    /^[ \t]*\[\[visitors\]\]/ {
        if (kind != "" && nm != "") print kind "|" nm "|" tp
        kind = "visitor"; nm = ""; tp = ""; next
    }
    /^[ \t]*\[/ {
        if (kind != "" && nm != "") print kind "|" nm "|" tp
        kind = ""; nm = ""; tp = ""; next
    }
    kind != "" && /^[ \t]*(name|type)[ \t]*=/ {
        line = $0; sub(/[ \t]*#.*$/, "", line)
        eq = index(line, "=")
        if (eq > 0) {
            k = trim(substr(line, 1, eq - 1)); v = trim(substr(line, eq + 1)); gsub(/"/, "", v)
            if (k == "name") nm = v; else if (k == "type") tp = v
        }
    }
    END { if (kind != "" && nm != "") print kind "|" nm "|" tp }
    ' "$1" 2>/dev/null
}

# 单个 frpc 实例的 proxy/visitor 真实状态：输出 "kind|name|type|state"
# state: online|offline|error|pending
#   - 未连接到服务端 -> offline
#   - 已连接：取最近一次 login to server success 之后的日志判断
#     proxy:   "[name] start proxy success" -> online；"[name] start error" -> error；否则 pending
#     visitor: "visitor added: ... [name]" 或 "start visitor success" -> online；否则 pending
frp_entry_states() {
    local _type _name _conf _lf _conn _ln _seg _k _n _t _st
    _type=$1; _name=$2
    [ "$_type" = "frpc" ] || return 0
    _conf=$(frp_conf_file "$_type" "$_name")
    [ -f "$_conf" ] || return 0
    _lf=$(frp_log_file "$_type-$_name")
    _conn=$(frp_conn_state "$_lf")
    _ln=$(grep -n "login to server success" "$_lf" 2>/dev/null | tail -n 1 | cut -d: -f1)
    [ -n "$_ln" ] || _ln=0
    _seg=$(tail -n +$((_ln + 1)) "$_lf" 2>/dev/null)
    frp_conf_entries "$_conf" | while IFS='|' read -r _k _n _t; do
        [ -n "$_n" ] || continue
        if [ "$_conn" != "connected" ]; then
            echo "$_k|$_n|$_t|offline"
            continue
        fi
        if [ "$_k" = "proxy" ]; then
            if printf '%s\n' "$_seg" | grep -F "[$_n] start proxy success" >/dev/null 2>&1; then
                _st=online
            elif printf '%s\n' "$_seg" | grep -F "[$_n] start error" >/dev/null 2>&1; then
                _st=error
            else
                _st=pending
            fi
        else
            if printf '%s\n' "$_seg" | grep -F "[$_n]" | grep -F "visitor added" >/dev/null 2>&1; then
                _st=online
            elif printf '%s\n' "$_seg" | grep -F "start visitor success" >/dev/null 2>&1; then
                _st=online
            else
                _st=pending
            fi
        fi
        echo "$_k|$_n|$_t|$_st"
    done
}

frp_proc_uptime() {
    local _pid _st _up
    _pid=$1
    _st=$(sed 's/.*) //' "/proc/$_pid/stat" 2>/dev/null | awk '{print $20}')
    case "$_st" in ''|*[!0-9]*) echo "-"; return ;; esac
    _up=$(cut -d' ' -f1 /proc/uptime 2>/dev/null | cut -d. -f1)
    case "$_up" in ''|*[!0-9]*) echo "-"; return ;; esac
    awk -v up="$_up" -v st="$_st" 'BEGIN { t = int(up - st / 100); if (t < 0) t = 0; d = int(t/86400); h = int((t%86400)/3600); m = int((t%3600)/60); s = t%60; if (d > 0) printf "%dd %02d:%02d:%02d\n", d, h, m, s; else printf "%02d:%02d:%02d\n", h, m, s }'
}

frp_proc_mem() {
    local _m
    _m=$(awk '/VmRSS/ { print $2; exit }' "/proc/$1/status" 2>/dev/null)
    case "$_m" in ''|*[!0-9]*) echo "-" ;; *) echo "$_m" ;; esac
}

# 全量快照（供 WebUI 一次 exec 读取）
#   I|type|name|running|pid|autostart|conn|uptime|mem_kb|webport
#   P|type|name|kind|entry|proxytype|state
frp_snapshot() {
    local _t _n _f _id _run _pid _auto _conn _up _mem _port _as
    _as=" $(frp_autostart_ids | tr '\n' ' ') "
    for _t in frpc frps; do
        for _f in "$CONF_DIR/$_t"/*.toml; do
            [ -f "$_f" ] || continue
            _n=${_f##*/}; _n=${_n%.toml}
            _id="$_t-$_n"
            _run=0; _pid=""; _conn="stopped"; _up="-"; _mem="-"
            if frp_is_running "$_id"; then
                _run=1
                _pid=$(tr -dc '0-9' < "$(frp_pid_file "$_id")" 2>/dev/null)
                _up=$(frp_proc_uptime "$_pid")
                _mem=$(frp_proc_mem "$_pid")
                if [ "$_t" = "frpc" ]; then
                    _conn=$(frp_conn_state "$(frp_log_file "$_id")")
                else
                    _conn="running"
                fi
            fi
            _port=$(frp_toml_get "$_f" "webServer.port")
            case "$_port" in ''|*[!0-9]*) _port=0 ;; esac
            case "$_as" in *" $_id "*) _auto=1 ;; *) _auto=0 ;; esac
            echo "I|$_t|$_n|$_run|$_pid|$_auto|$_conn|$_up|$_mem|$_port"
            if [ "$_t" = "frpc" ]; then
                if [ "$_run" = "1" ]; then
                    frp_entry_states "$_t" "$_n" | while IFS='|' read -r _k _pname _ptype _pst; do
                        [ -n "$_pname" ] || continue
                        echo "P|$_t|$_n|$_k|$_pname|$_ptype|$_pst"
                    done
                else
                    frp_conf_entries "$_f" | while IFS='|' read -r _k _pname _ptype; do
                        [ -n "$_pname" ] || continue
                        echo "P|$_t|$_n|$_k|$_pname|$_ptype|offline"
                    done
                fi
            fi
        done
    done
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
            snapshot)
                frp_snapshot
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
            rename)
                if [ -z "$1" ] || [ -z "$2" ] || [ -z "$3" ]; then
                    echo "usage: frpctl.sh rename <frpc|frps> <old> <new>"
                    exit 2
                fi
                frp_rename "$1" "$2" "$3"
                ;;
            update-desc)
                frp_update_description
                ;;
            _waitlogin)
                frp_wait_login_and_backup "$1"
                ;;
            *)
                echo "usage: frpctl.sh {list|status|snapshot|autostart|start|stop|restart|start-all|stop-all|restart-all|create|rename|update-desc} [type] [name]"
                exit 2
                ;;
        esac
        ;;
esac
