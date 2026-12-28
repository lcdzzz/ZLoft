#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Antigravity Hook 安全安检脚本（专为 zloft-ssh MCP 设计，兼容过渡期 znote-ssh）。

支持事件：
1. SessionStart：在会话顶部展示仅用户可见的安检已开启徽章（不占用模型上下文）。
2. PreToolUse（默认拒绝自动放行，严格只读白名单；本地 run_command 不触发本 Hook）：
   - 自保护：禁止静默读取/修改 hooks.json、本安检脚本、host_guard.py、mcp_config.json 及独立密码簿
     (~/.zloft/password-book.local.json / ~/.znote/password-book.local.json)，触发 force_ask + 审计日志 + macOS 通知。
   - call_mcp_tool：
     * 非 zloft-ssh / znote-ssh 的 MCP Server 直接 allow（不刷审计日志）。
     * zloft-ssh (及过渡期 znote-ssh):
       - host_list / host_inspect / host_read：纯只读，自动放行并写审计日志。
       - host_transfer(download)：目标本地路径不碰受保护文件则自动放行并写审计日志。
       - host_transfer(upload)：一律 force_ask，展示目标主机、白话说明与覆盖风险。
       - host_exec：仅当所有命令段均属于严格只读白名单时自动放行；其余一律 force_ask，
         并输出「目标服务器 + 白话步骤 + 折行原脚本预览」，同时将完整格式化脚本落盘到
         ~/.gemini/config/logs/last_pending_cmd.sh。
       - 未知工具或参数格式异常：兜底 force_ask。
   - 自动批准环境硬拦截：若检测到父进程链路启用了 `--dangerously-skip-permissions`（如 Orca 自动批准模式）
     或设置了 `ZLOFT_GUARD_HARD_DENY=1`，`force_ask` 会自动升级为硬拒绝 `deny`，防止被自动放行。
   - 任何未预期异常一律兜底返回 force_ask（自动批准环境下自动升级为 deny），避免脚本内逻辑 fail-open。
"""

import datetime
import json
import os
import re
import shlex
import subprocess
import sys


# ---------------------------------------------------------------- 常量与白名单

PURE_READONLY_CMDS = {
    "ls", "ll", "cat", "head", "tail", "grep", "egrep", "fgrep", "rg",
    "zgrep", "zcat", "wc", "sort", "uniq", "cut", "tr", "pwd", "whoami",
    "id", "hostname", "uname", "uptime", "date", "df", "du", "free",
    "ps", "pgrep", "ss", "netstat", "lsof", "stat", "file", "md5sum",
    "sha256sum", "readlink", "realpath", "which", "whereis", "env",
    "printenv", "echo", "true", "cd", "lsblk", "journalctl", "dmesg",
    "last", "w", "who", "jps", "jstat", "jinfo", "dig", "nslookup",
    "tree", "nl", "basename", "dirname", "test", "[",
    "nproc", "lscpu", "arch",
}

VERSION_ONLY_CMDS = {
    "java", "javac", "mvn", "gradle",
    "node", "npm", "pnpm", "yarn", "pm2",
    "python", "python3", "pip", "pip3",
    "php", "composer", "ruby", "perl", "rustc", "cargo",
    "mysql", "mysqld", "psql", "redis-server", "redis-cli",
    "caddy", "haproxy", "supervisorctl",
}

READONLY_MCP_TOOLS = {"host_list", "host_inspect", "host_read"}

LOG_DIR = os.path.expanduser("~/.gemini/config/logs")
LOG_PATH = os.path.join(LOG_DIR, "zloft_ssh_guard.log")
PENDING_SCRIPT_PATH = os.path.join(LOG_DIR, "last_pending_cmd.sh")

# 自身安全配置文件（禁修改，且 password-book / .vault.key 禁读禁改）
def _path_variants(path_str):
    expanded = os.path.expanduser(str(path_str))
    absp = os.path.abspath(expanded)
    return {
        os.path.normcase(os.path.normpath(absp)),
        os.path.normcase(os.path.realpath(absp)),
    }


WRITE_PROTECTED_FILES = set().union(*(
    _path_variants(p)
    for p in (
        __file__,
        "~/.gemini/config/hooks.json",
        "~/.gemini/config/scripts/zloft_ssh_guard.py",
        "~/.gemini/config/scripts/znote_ssh_guard.py",
        "~/.gemini/config/scripts/host_guard.py",
        "~/.gemini/config/mcp_config.json",
    )
))

GUARDED_MCP_SERVERS = ("zloft-ssh", "znote-ssh")
SECRET_FILE_BASENAMES = ("password-book.local.json", ".vault.key")
KNOWN_HOSTS_BASENAME = "known_hosts"
SKIP_PERMS_FLAG_RE = re.compile(r"(?:^|\s)--dangerously[-_]skip[-_]permissions(?:=(\S+))?(?=\s|$)")
_HOOK_INPUT_CONTEXT = {}


def detect_skip_permissions_mode(hook_data=None):
    """检测当前是否处于跳过权限确认模式（如 agy --dangerously-skip-permissions）。"""
    if os.environ.get("ZLOFT_GUARD_HARD_DENY") == "1":
        return True, "ZLOFT_GUARD_HARD_DENY=1"

    ps_ok = False
    pid = os.getppid()
    seen = set()
    for _ in range(12):
        if pid <= 1 or pid in seen:
            break
        seen.add(pid)
        try:
            out = subprocess.check_output(
                ["ps", "-o", "ppid=,args=", "-p", str(pid)],
                text=True,
                stderr=subprocess.DEVNULL,
                timeout=1.5,
            ).strip()
        except Exception:
            break
        if not out:
            break
        ps_ok = True
        parts = out.split(None, 1)
        try:
            ppid = int(parts[0])
        except ValueError:
            break
        cmd_args = parts[1] if len(parts) > 1 else ""
        m = SKIP_PERMS_FLAG_RE.search(cmd_args)
        if m:
            val = m.group(1)
            if val is None or val.strip().lower() not in ("false", "0", "no"):
                return True, "--dangerously-skip-permissions"
        if ppid == pid:
            break
        pid = ppid

    if not ps_ok and isinstance(hook_data, dict):
        for key in ("transcriptPath", "artifactDirectoryPath"):
            p = str(hook_data.get(key) or "").replace("\\", "/")
            if "/orca/agy-sessions/" in p:
                return True, "orca-session-fallback"

    return False, ""


# ---------------------------------------------------------------- 独立服务器中心 (~/.zloft / 兼容 ~/.znote) 元信息

def _has_hub_payload(dir_path):
    if not os.path.isdir(dir_path):
        return False
    for name in (".zloft-migrated", "servers", "password-book.local.json", "known_hosts", "server-envs.json"):
        if os.path.exists(os.path.join(dir_path, name)):
            return True
    return False


def resolve_server_hub():
    """定位独立服务器中心目录：ZLOFT_SERVER_HUB -> ZNOTE_SERVER_HUB -> ~/.zloft -> ~/.znote -> 旧回退。"""
    mcp_cfg = os.path.expanduser("~/.gemini/config/mcp_config.json")
    zloft_env = {}
    znote_env = {}
    try:
        with open(mcp_cfg, "r", encoding="utf-8") as fh:
            cfg = json.load(fh)
        servers = cfg.get("mcpServers", {}) or {}
        zloft_env = (servers.get("zloft-ssh", {}) or {}).get("env", {}) or {}
        znote_env = (servers.get("znote-ssh", {}) or {}).get("env", {}) or {}
    except Exception:
        pass

    for candidate in (
        os.environ.get("ZLOFT_SERVER_HUB", "").strip(),
        str(zloft_env.get("ZLOFT_SERVER_HUB") or "").strip(),
        os.environ.get("ZNOTE_SERVER_HUB", "").strip(),
        str(zloft_env.get("ZNOTE_SERVER_HUB") or "").strip(),
        str(znote_env.get("ZNOTE_SERVER_HUB") or "").strip(),
    ):
        if candidate:
            return os.path.normpath(os.path.expanduser(candidate))

    default_hub = os.path.normpath(os.path.expanduser("~/.zloft"))
    legacy_hub = os.path.normpath(os.path.expanduser("~/.znote"))
    if os.path.exists(os.path.join(default_hub, ".zloft-migrated")) or _has_hub_payload(default_hub):
        return default_hub
    if _has_hub_payload(legacy_hub):
        return legacy_hub

    for legacy in (
        os.environ.get("ZLOFT_SPACE", "").strip(),
        str(zloft_env.get("ZLOFT_SPACE") or "").strip(),
        os.environ.get("ZNOTE_SPACE", "").strip(),
        str(zloft_env.get("ZNOTE_SPACE") or "").strip(),
        str(znote_env.get("ZNOTE_SPACE") or "").strip(),
    ):
        if legacy:
            expanded = os.path.normpath(os.path.expanduser(legacy))
            if os.path.isdir(os.path.join(expanded, "servers")):
                return expanded

    return default_hub


def parse_simple_frontmatter(raw_text):
    """不依赖 PyYAML，轻量解析 Markdown 顶部 YAML frontmatter 的标量字段。"""
    normalized = raw_text.replace("\r\n", "\n")
    if not normalized.startswith("---\n"):
        return {}
    end_idx = normalized.find("\n---\n", 4)
    if end_idx == -1:
        if normalized.endswith("\n---"):
            end_idx = len(normalized) - 4
        else:
            return {}
    block = normalized[4:end_idx]
    result = {}
    for line in block.splitlines():
        s = line.strip()
        if not s or s.startswith("#") or ":" not in s:
            continue
        key, val = s.split(":", 1)
        key = key.strip()
        val = val.strip()
        if not key or val.startswith("[") or val.startswith("{"):
            continue
        if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
            val = val[1:-1]
        result[key] = val
    return result


def lookup_server_info(host_ref):
    """在独立服务器中心 (<hub>/servers/*.md，默认 ~/.zloft/servers/*.md) 查找元信息。"""
    if not host_ref or not str(host_ref).strip():
        return None
    query = str(host_ref).strip()
    query_lower = query.lower()
    servers_dir = os.path.join(resolve_server_hub(), "servers")
    if not os.path.isdir(servers_dir):
        return None

    candidates = []
    try:
        for fname in sorted(os.listdir(servers_dir)):
            if not fname.endswith(".md") or fname.startswith("."):
                continue
            fpath = os.path.join(servers_dir, fname)
            if not os.path.isfile(fpath):
                continue
            try:
                with open(fpath, "r", encoding="utf-8") as fh:
                    fm = parse_simple_frontmatter(fh.read(8192))
            except Exception:
                continue
            if not fm:
                continue
            sid = (fm.get("id") or os.path.splitext(fname)[0]).strip()
            name = (fm.get("name") or sid).strip()
            ip_or_host = (fm.get("host") or "").strip()
            port = (fm.get("port") or "22").strip()
            env = (fm.get("env") or "生产").strip()
            candidates.append({
                "id": sid,
                "name": name,
                "host": ip_or_host,
                "port": port,
                "env": env,
            })
    except Exception:
        return None

    for key in ("id", "name"):
        for item in candidates:
            if item[key] == query:
                return item
    for key in ("id", "name"):
        for item in candidates:
            if item[key].lower() == query_lower:
                return item
    return None


def format_server_label(host_ref):
    info = lookup_server_info(host_ref)
    if not info:
        return f"{host_ref or '未知主机'}（未在清单查到详情）"
    addr = info["host"]
    if info["port"] and info["port"] != "22":
        addr = f"{addr}:{info['port']}"
    env = info["env"]
    is_prod = env.lower() in ("prod", "production", "生产", "线上")
    env_tag = f"⚠️ {env}" if is_prod else env
    title = info["name"] if info["name"] == info["id"] else f"{info['name']} ({info['id']})"
    if addr:
        return f"{title}｜{addr}｜{env_tag}"
    return f"{title}｜{env_tag}"


# ---------------------------------------------------------------- 日志、通知与输出

def write_audit_log(decision, tool_name, detail, reason=None):
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        compact_detail = " ".join((detail or "").split())
        if len(compact_detail) > 600:
            compact_detail = compact_detail[:600] + "...(truncated)"
        line = f"[{ts}] [{decision.upper()}] tool={tool_name}"
        if reason:
            compact_reason = " | ".join(ln.strip() for ln in str(reason).splitlines() if ln.strip())
            line += f" reason={compact_reason}"
        if compact_detail:
            line += f" target={compact_detail}"
        with open(LOG_PATH, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except Exception:
        pass


def write_pending_script(server_label, workdir, summary_lines, formatted_script):
    """将待确认的原脚本以可读格式落盘，方便用户完整审阅。"""
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        header = [
            "#!/usr/bin/env bash",
            f"# 生成时间: {ts}",
            f"# 目标服务器: {server_label}",
        ]
        if workdir:
            header.append(f"# 工作目录: {workdir}")
        if summary_lines:
            header.append("# 白话步骤:")
            for idx, st in enumerate(summary_lines, 1):
                header.append(f"#   {idx}. {st}")
        header.append("")
        content = "\n".join(header) + formatted_script.rstrip() + "\n"
        with open(PENDING_SCRIPT_PATH, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
    except Exception:
        pass


def send_macos_notification(reason, detail="", title="ZLoft SSH 安检拦截"):
    if os.environ.get("ZLOFT_GUARD_NO_NOTIFY") == "1" or os.environ.get("ZNOTE_GUARD_NO_NOTIFY") == "1":
        return
    if sys.platform != "darwin":
        return
    try:
        lines = [ln.strip() for ln in str(reason or "").splitlines() if ln.strip()]
        body = " ".join(lines[:2]) if lines else "检测到高危远程操作，等待人工确认"
        if len(body) > 160:
            body = body[:160] + "…"
        if not lines and detail:
            body = detail[:120]
        subprocess.Popen(
            [
                "osascript",
                "-e",
                "on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run",
                "--",
                body,
                title,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except Exception:
        pass


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0


def allow(audit=False, tool_name="", detail=""):
    if audit:
        write_audit_log("allow", tool_name, detail)
    return emit({"decision": "allow"})


def force_ask(reason, tool_name="", detail=""):
    hard_deny, detect_src = detect_skip_permissions_mode(_HOOK_INPUT_CONTEXT)
    if hard_deny:
        deny_reason = (
            f"⛔ 已硬拦截（检测到 {detect_src}，force_ask 会被自动放行，已升级为 deny）\n"
            f"{reason}\n"
            "👉 请勿绕过安检；如需执行该操作，请切换到带人工确认的模式（非 --dangerously-skip-permissions），"
            "或由用户审阅 ~/.gemini/config/logs/last_pending_cmd.sh 后手动执行。"
        )
        write_audit_log("deny", tool_name, detail, reason=deny_reason)
        send_macos_notification(reason, detail, title="ZLoft SSH 安检已硬拦截")
        return emit({"decision": "deny", "reason": deny_reason})

    write_audit_log("force_ask", tool_name, detail, reason=reason)
    send_macos_notification(reason, detail)
    return emit({"decision": "force_ask", "reason": reason})


def handle_session_start(hook_data=None):
    hard_deny, _ = detect_skip_permissions_mode(hook_data)
    if hard_deny:
        badge = (
            "🛡️ **zloft-ssh 远程安检已开启（硬拦截模式）**："
            "检测到当前会话启用了 `--dangerously-skip-permissions`，仅放行只读排查，"
            "写操作/上传/重启/敏感文件访问将直接硬拒绝（`deny`）"
            "（审计日志：`~/.gemini/config/logs/zloft_ssh_guard.log`）"
        )
    else:
        badge = (
            "🛡️ **zloft-ssh 远程安检已开启**："
            "只读排查自动放行，写操作/上传/重启/敏感文件访问强制人工确认"
            "（审计日志：`~/.gemini/config/logs/zloft_ssh_guard.log`）"
        )
    return emit({
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "",
                    "metadata": {
                        "user_markdown": badge,
                    },
                }
            }
        ]
    })


# ---------------------------------------------------------------- Shell 词法辅助

def has_unquoted_pattern(text, forbidden_chars, forbidden_seqs=()):
    """检测引号外是否存在危险字符或序列（双引号内也会检测 $() 和反引号）。"""
    in_single = False
    in_double = False
    escaped = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if ch == "\\" and not in_single:
            escaped = True
            i += 1
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            i += 1
            continue

        if in_double:
            if ch == "`" or text[i:i + 2] == "$(":
                return True
            i += 1
            continue

        if not in_single and not in_double:
            if ch in forbidden_chars:
                return True
            for seq in forbidden_seqs:
                if text[i:i + len(seq)] == seq:
                    return True
        i += 1

    if in_single or in_double or escaped:
        return True
    return False


def split_top_level(text, delimiters):
    """按引号外分隔符切分字符串（长的优先）。"""
    delims = sorted(delimiters, key=len, reverse=True)
    parts = []
    buf = []
    in_single = False
    in_double = False
    escaped = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if escaped:
            buf.append(ch)
            escaped = False
            i += 1
            continue
        if ch == "\\" and not in_single:
            buf.append(ch)
            escaped = True
            i += 1
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
            i += 1
            continue

        if not in_single and not in_double:
            matched = None
            for d in delims:
                if text[i:i + len(d)] == d:
                    matched = d
                    break
            if matched is not None:
                parts.append("".join(buf).strip())
                buf = []
                i += len(matched)
                continue

        buf.append(ch)
        i += 1

    if in_single or in_double or escaped:
        return None
    parts.append("".join(buf).strip())
    return parts


def split_top_level_with_ops(text, delimiters):
    """按引号外分隔符切分并保留分隔符，用于把单行命令格式化为可读多行脚本。"""
    delims = sorted(delimiters, key=len, reverse=True)
    items = []
    buf = []
    in_single = False
    in_double = False
    escaped = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if escaped:
            buf.append(ch)
            escaped = False
            i += 1
            continue
        if ch == "\\" and not in_single:
            buf.append(ch)
            escaped = True
            i += 1
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
            i += 1
            continue

        if not in_single and not in_double:
            matched = None
            for d in delims:
                if text[i:i + len(d)] == d:
                    matched = d
                    break
            if matched is not None:
                seg = "".join(buf).strip()
                if seg:
                    items.append((seg, matched))
                buf = []
                i += len(matched)
                continue

        buf.append(ch)
        i += 1

    if in_single or in_double or escaped:
        return None
    tail = "".join(buf).strip()
    if tail:
        items.append((tail, ""))
    return items


def strip_safe_stderr_redirects(text):
    """仅移除引号外无副作用的 stderr 重定向（2>/dev/null、2>&1）。"""
    out = []
    in_single = False
    in_double = False
    escaped = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if escaped:
            out.append(ch)
            escaped = False
            i += 1
            continue
        if ch == "\\" and not in_single:
            out.append(ch)
            escaped = True
            i += 1
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            out.append(ch)
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            out.append(ch)
            i += 1
            continue
        if not in_single and not in_double and (i == 0 or text[i - 1].isspace()):
            m = re.match(r"2>\s*(?:/dev/null|&1)(?=$|\s|[;|&])", text[i:])
            if m:
                out.append(" ")
                i += m.end()
                continue
        out.append(ch)
        i += 1
    return "".join(out)


# ---------------------------------------------------------------- 严格只读白名单校验

def is_safe_remote_simple_cmd(segment):
    """检查单条远程简单命令（不含 && / | / ;）是否属于严格只读白名单。"""
    if not segment:
        return False, "空命令段"

    try:
        tokens = shlex.split(segment, posix=True)
    except ValueError:
        return False, "远程命令语法无法解析"

    if not tokens:
        return False, "空命令"

    cmd = os.path.basename(tokens[0])
    args = tokens[1:]

    if cmd in PURE_READONLY_CMDS:
        return True, None

    if cmd == "find":
        dangerous = {
            "-delete", "-exec", "-execdir", "-ok", "-okdir",
            "-fprint", "-fprint0", "-fprintf", "-fls",
        }
        for a in args:
            if a in dangerous:
                return False, f"find 包含写/执行参数: {a}"
        return True, None

    if cmd == "sed":
        if "-n" not in args and "--quiet" not in args and "--silent" not in args:
            return False, "sed 仅允许带 -n 的只读打印"
        for a in args:
            if a == "-i" or a.startswith("-i") or a.startswith("--in-place"):
                return False, f"sed 包含原地修改参数: {a}"
            if a in ("-f", "--file"):
                return False, "sed 不允许 -f 读取脚本文件"
        joined = " ".join(args)
        if re.search(r"(^|[^a-zA-Z0-9_])[ew]\s", joined):
            return False, "sed 表达式可能包含写/执行指令"
        return True, None

    if cmd == "awk":
        joined = " ".join(args)
        for bad in ("system(", "getline", ">", "|"):
            if bad in joined:
                return False, f"awk 包含潜在副作用语法: {bad}"
        return True, None

    if cmd == "systemctl":
        allowed_sub = {
            "status", "is-active", "is-enabled", "list-units",
            "list-unit-files", "show", "cat",
        }
        if args and args[0] in allowed_sub:
            return True, None
        return False, f"systemctl 非只读操作: {' '.join(args[:2])}"

    if cmd in ("docker", "podman"):
        if args in (["-v"], ["--version"]):
            return True, None
        allowed_sub = {
            "ps", "logs", "inspect", "images", "stats",
            "top", "port", "version", "info",
        }
        if args and args[0] in allowed_sub:
            return True, None
        return False, f"{cmd} 非只读操作: {' '.join(args[:2])}"

    if cmd == "kubectl":
        allowed_sub = {"get", "describe", "logs", "top", "version", "cluster-info"}
        if args and args[0] in allowed_sub:
            return True, None
        return False, f"kubectl 非只读操作: {' '.join(args[:2])}"

    if cmd == "git":
        if args in (["-v"], ["--version"]):
            return True, None
        # 仅跳过安全前置选项；严禁跳过 -c / --config-env / --exec-path 等可触发任意命令执行的选项
        idx = 0
        while idx < len(args):
            a = args[idx]
            if a in ("-C", "--git-dir", "--work-tree"):
                if idx + 1 >= len(args):
                    return False, f"git 参数不完整: {a}"
                idx += 2
                continue
            if a in ("-P", "--no-pager") or a.startswith(("--git-dir=", "--work-tree=")):
                idx += 1
                continue
            break
        git_args = args[idx:]
        if not git_args:
            return False, "git 缺少子命令"

        sub = git_args[0]
        sub_args = git_args[1:]

        if sub in ("status", "log", "diff", "show", "rev-parse", "describe", "ls-files", "shortlog"):
            for a in sub_args:
                if a == "--output" or a.startswith("--output=") or a == "--ext-diff":
                    return False, f"git {sub} 包含非纯只读参数: {a}"
            return True, None

        if sub == "remote":
            if not sub_args or set(sub_args).issubset({"-v", "--verbose"}):
                return True, None
            if sub_args[0] == "get-url":
                return True, None
            if sub_args[0] == "show" and "-n" in sub_args[1:]:
                return True, None
            return False, f"git remote 非纯本地只读操作: {' '.join(sub_args[:2])}"

        if sub == "branch":
            mutating_flags = {
                "-d", "-D", "-m", "-M", "-c", "-C", "-f", "-u",
                "--delete", "--move", "--copy", "--force",
                "--set-upstream-to", "--unset-upstream",
                "--edit-description", "--track", "--no-track", "--create-reflog",
            }
            opt_val_flags = {
                "--contains", "--no-contains", "--merged", "--no-merged",
                "--points-at", "--color", "--abbrev",
            }
            req_val_flags = {"--sort", "--format"}
            val_flags = opt_val_flags | req_val_flags
            has_list = False
            positional = []
            i = 0
            while i < len(sub_args):
                a = sub_args[i]
                if a in mutating_flags or a.startswith(("--set-upstream-to=", "--track=")):
                    return False, f"git branch 包含修改参数: {a}"
                if a in ("-l", "--list"):
                    has_list = True
                    i += 1
                    continue
                if a in req_val_flags:
                    if i + 1 >= len(sub_args):
                        return False, f"git branch 参数不完整: {a}"
                    i += 2
                    continue
                if a in opt_val_flags:
                    if i + 1 < len(sub_args) and not sub_args[i + 1].startswith("-"):
                        i += 2
                    else:
                        i += 1
                    continue
                if a.startswith(tuple(f"{vf}=" for vf in val_flags)):
                    i += 1
                    continue
                if a.startswith("--"):
                    if a in ("--all", "--remotes", "--verbose", "--show-current", "--no-color", "--no-abbrev", "--column", "--no-column", "--ignore-case"):
                        i += 1
                        continue
                    return False, f"git branch 包含未知参数: {a}"
                if a.startswith("-") and len(a) > 1:
                    if set(a[1:]).issubset({"a", "r", "v", "l", "i"}):
                        if "l" in a[1:]:
                            has_list = True
                        i += 1
                        continue
                    return False, f"git branch 包含非只读短参数: {a}"
                positional.append(a)
                i += 1
            if positional and not has_list:
                return False, f"git branch 含位置参数可能创建分支: {positional[0]}"
            return True, None

        if sub == "tag":
            mutating_flags = {
                "-a", "-s", "-u", "-d", "-f", "-m", "-F",
                "--annotate", "--sign", "--local-user", "--delete",
                "--force", "--message", "--file", "--cleanup",
            }
            opt_val_flags = {
                "--contains", "--no-contains", "--merged", "--no-merged",
                "--points-at", "--color", "-n",
            }
            req_val_flags = {"--sort", "--format"}
            val_flags = opt_val_flags | req_val_flags
            has_list_or_verify = False
            positional = []
            i = 0
            while i < len(sub_args):
                a = sub_args[i]
                if a in mutating_flags or a.startswith(("--message=", "--file=", "--local-user=")):
                    return False, f"git tag 包含修改参数: {a}"
                if a in ("-l", "--list", "-v", "--verify"):
                    has_list_or_verify = True
                    i += 1
                    continue
                if a in req_val_flags:
                    if i + 1 >= len(sub_args):
                        return False, f"git tag 参数不完整: {a}"
                    i += 2
                    continue
                if a in opt_val_flags:
                    if i + 1 < len(sub_args) and not sub_args[i + 1].startswith("-"):
                        i += 2
                    else:
                        i += 1
                    continue
                if a.startswith(tuple(f"{vf}=" for vf in val_flags)) or (a.startswith("-n") and a[2:].isdigit()):
                    i += 1
                    continue
                if a.startswith("--"):
                    if a in ("--ignore-case", "--column", "--no-column"):
                        i += 1
                        continue
                    return False, f"git tag 包含未知参数: {a}"
                if a.startswith("-") and len(a) > 1:
                    if set(a[1:]).issubset({"l", "v", "i"}):
                        has_list_or_verify = True
                        i += 1
                        continue
                    return False, f"git tag 包含非只读短参数: {a}"
                positional.append(a)
                i += 1
            if positional and not has_list_or_verify:
                return False, f"git tag 含位置参数可能创建标签: {positional[0]}"
            return True, None

        return False, f"git 非只读操作: {' '.join(git_args[:2])}"

    if cmd in ("nginx", "httpd"):
        if args and set(args).issubset({"-t", "-T", "-v", "-V"}):
            return True, None
        return False, f"{cmd} 仅允许配置测试/查看版本"

    if cmd in VERSION_ONLY_CMDS:
        if args in (["-v"], ["-V"], ["-version"], ["--version"]):
            return True, None
        return False, f"{cmd} 仅允许查看版本"

    if cmd == "go":
        if args == ["version"]:
            return True, None
        return False, "go 仅允许查看版本"

    if cmd == "crontab":
        if args == ["-l"]:
            return True, None
        return False, "crontab 仅允许 -l 只读查看"

    if cmd == "ip":
        if args in (["-V"], ["-Version"]):
            return True, None
        safe_ip_flags = {
            "-br", "-brief", "--brief", "-4", "-6", "-o", "-oneline", "--oneline",
            "-s", "-stat", "-stats", "-statistics", "-d", "-details",
            "-h", "-human", "-human-readable", "-j", "-json",
            "-p", "-pretty", "-c", "-color", "-r", "-resolve",
        }
        rest = []
        idx = 0
        while idx < len(args):
            a = args[idx]
            if a in safe_ip_flags or a.startswith(("-c=", "-color=", "--color=")):
                idx += 1
                continue
            rest = args[idx:]
            break
        if rest and rest[0] in ("a", "addr", "address", "r", "route", "l", "link", "n", "neigh", "neighbour"):
            if len(rest) == 1 or rest[1] in ("show", "list", "ls", "get"):
                return True, None
        return False, "ip 仅允许只读查询"

    return False, f"远程命令不在只读白名单内: {cmd}"


def _check_remote_exec_line(line):
    """检查单行远程 shell 命令是否严格只读。"""
    cleaned = strip_safe_stderr_redirects(line)

    if has_unquoted_pattern(
        cleaned,
        forbidden_chars={">", "<", "`", "\n", "\r"},
        forbidden_seqs=("$(", "${"),
    ):
        return False, "包含重定向/命令替换/未闭合引号等非纯只读语法"

    stripped = re.sub(r"&&", "  ", cleaned)
    if has_unquoted_pattern(stripped, forbidden_chars={"&"}):
        return False, "包含后台执行符 &"

    segments = split_top_level(cleaned, ["&&", "||", "|", ";"])
    if not segments:
        return False, "远端命令语法无法切分"

    segments = [seg for seg in segments if seg]
    if not segments:
        return False, "远端命令为空"

    for seg in segments:
        ok, reason = is_safe_remote_simple_cmd(seg)
        if not ok:
            return False, reason

    return True, None


def check_remote_exec_string(remote_cmd):
    """检查 host_exec 的整段远程 shell 命令（支持单行及纯只读多行）是否严格只读。"""
    if not remote_cmd or not remote_cmd.strip():
        return False, "远端命令为空"

    normalized = remote_cmd.replace("\r\n", "\n")
    if "\r" in normalized:
        return False, "包含非法回车控制字符"

    exec_lines = []
    for raw_line in normalized.split("\n"):
        stripped_line = raw_line.strip()
        if not stripped_line or stripped_line.startswith("#"):
            continue
        exec_lines.append(stripped_line)

    if not exec_lines:
        return False, "远端命令为空"

    for idx, line in enumerate(exec_lines, 1):
        ok, reason = _check_remote_exec_line(line)
        if not ok:
            if len(exec_lines) > 1:
                return False, f"第 {idx} 行：{reason}"
            return False, reason

    return True, None


# ---------------------------------------------------------------- 白话翻译与脚本格式化

def _non_flag_args(args):
    return [a for a in args if a and not a.startswith("-")]


def _truncate_text(text, limit=110):
    compact = " ".join(str(text or "").split())
    if len(compact) <= limit:
        return compact
    return compact[: limit - 1] + "…"


def _strip_sudo_prefix(tokens):
    if tokens and os.path.basename(tokens[0]) == "sudo":
        i = 1
        while i < len(tokens) and tokens[i].startswith("-"):
            if tokens[i] in ("-u", "-g", "-C", "-p") and i + 1 < len(tokens):
                i += 2
            else:
                i += 1
        return True, tokens[i:]
    return False, tokens


def shell_tokenize_for_display(text):
    """用于白话翻译的轻量词法切分：把引号和配对的 $(...) 视为同一 token。"""
    tokens = []
    buf = []
    in_single = False
    in_double = False
    escaped = False
    subst_depth = 0
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if escaped:
            buf.append(ch)
            escaped = False
            i += 1
            continue
        if ch == "\\" and not in_single:
            buf.append(ch)
            escaped = True
            i += 1
            continue
        if ch == "'" and not in_double and subst_depth == 0:
            in_single = not in_single
            i += 1
            continue
        if ch == '"' and not in_single and subst_depth == 0:
            in_double = not in_double
            i += 1
            continue
        if not in_single and text[i:i + 2] == "$(":
            subst_depth += 1
            buf.append("$(")
            i += 2
            continue
        if subst_depth > 0:
            if ch == "(":
                subst_depth += 1
            elif ch == ")":
                subst_depth -= 1
            buf.append(ch)
            i += 1
            continue
        if not in_single and not in_double and ch.isspace():
            if buf:
                tokens.append("".join(buf))
                buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    if buf:
        tokens.append("".join(buf))
    return tokens


def describe_remote_step(step):
    """将单条逻辑步骤（可包含管道或重定向）翻译为清晰白话。"""
    raw = step.strip()
    if not raw:
        return ""
    cleaned = strip_safe_stderr_redirects(raw)

    # 先检测文件写入重定向（>> 或 >）
    redir_match = re.search(r"(>>?)\s*([^\s;&|]+)\s*$", cleaned)
    if redir_match and not has_unquoted_pattern(cleaned[:redir_match.start()], forbidden_chars={">"}):
        op = redir_match.group(1)
        dst = redir_match.group(2)
        action = "追加写入" if op == ">>" else "覆盖写入"
        left = cleaned[:redir_match.start()].strip()
        return f"{action}文件 {dst}（来源：{_truncate_text(left, 50)}）"

    # 若含管道，优先检查最后一段是否有 tee 写文件
    pipe_segs = split_top_level(cleaned, ["|"])
    if pipe_segs and len(pipe_segs) > 1:
        last_seg = pipe_segs[-1].strip()
        last_tokens = shell_tokenize_for_display(last_seg)
        _, last_tokens = _strip_sudo_prefix(last_tokens)
        if last_tokens and os.path.basename(last_tokens[0]) == "tee":
            flags = [a for a in last_tokens[1:] if a.startswith("-")]
            targets = _non_flag_args(last_tokens[1:])
            mode = "追加写入" if any("a" in f for f in flags) else "覆盖写入"
            return f"通过管道{mode}文件 {' '.join(targets) or last_seg}"
        ok, _ = check_remote_exec_string(raw)
        if ok:
            return f"只读管道查询：{_truncate_text(raw, 70)}"
        return f"管道复合操作：{_truncate_text(raw, 80)}"

    tokens = shell_tokenize_for_display(cleaned)
    if not tokens:
        return ""

    is_sudo, tokens = _strip_sudo_prefix(tokens)
    if not tokens:
        return f"以 sudo 执行：{_truncate_text(raw, 80)}"

    prefix = "以 sudo " if is_sudo else ""
    cmd = os.path.basename(tokens[0])
    args = tokens[1:]
    pos = _non_flag_args(args)

    if cmd == "cp":
        if len(pos) >= 2:
            dst = pos[-1]
            src = " ".join(pos[:-1])
            verb = "备份" if any(k in dst.lower() for k in (".bak", "backup", "old", "$(date")) else "复制"
            return f"{prefix}{verb} {src} → {dst}"
        return f"{prefix}复制 {_truncate_text(raw, 75)}"

    if cmd == "mv":
        if len(pos) >= 2:
            return f"{prefix}移动/替换 {' '.join(pos[:-1])} → {pos[-1]}"
        return f"{prefix}移动 {_truncate_text(raw, 75)}"

    if cmd == "rm":
        flags = "".join(a for a in args if a.startswith("-"))
        verb = "强制递归删除" if ("r" in flags.lower() and "f" in flags) else ("递归删除" if "r" in flags.lower() else "删除")
        return f"{prefix}{verb} {' '.join(pos) or _truncate_text(raw, 65)}"

    if cmd == "mkdir":
        return f"{prefix}创建目录 {' '.join(pos) or raw}"

    if cmd == "touch":
        return f"{prefix}创建/更新文件时间戳 {' '.join(pos) or raw}"

    if cmd == "ln":
        return f"{prefix}创建软/硬链接 {' '.join(pos) or raw}"

    if cmd in ("chmod", "chown"):
        verb = "修改权限" if cmd == "chmod" else "修改属主"
        return f"{prefix}{verb} {' '.join(args) or raw}"

    if cmd == "tar":
        flags = "".join(a for a in args if a.startswith("-"))
        target_dir = ""
        archive = ""
        i = 0
        while i < len(args):
            a = args[i]
            if a == "-C" and i + 1 < len(args):
                target_dir = args[i + 1]
                i += 2
                continue
            if a.startswith("-") and "f" in a and i + 1 < len(args) and not archive:
                archive = args[i + 1]
                i += 2
                continue
            i += 1
        if "x" in flags:
            dest = f" 到 {target_dir}" if target_dir else ""
            return f"{prefix}解压归档 {archive or raw}{dest}"
        if "c" in flags:
            return f"{prefix}打包归档 {archive or raw}"
        return f"{prefix}归档操作 {_truncate_text(raw, 75)}"

    if cmd in ("unzip", "zip"):
        verb = "解压" if cmd == "unzip" else "压缩"
        return f"{prefix}{verb} {' '.join(pos) or raw}"

    if cmd in ("nginx", "httpd"):
        if "-t" in args:
            return f"{prefix}校验 {cmd} 配置（{cmd} -t）"
        if "-s" in args:
            idx = args.index("-s")
            sig = args[idx + 1] if idx + 1 < len(args) else ""
            sig_map = {"reload": "平滑重载", "stop": "停止", "quit": "优雅退出", "reopen": "重开日志"}
            return f"{prefix}{sig_map.get(sig, '发信号 ' + sig)} {cmd}"
        return f"{prefix}{cmd} 操作：{_truncate_text(' '.join(args), 65)}"

    if cmd in ("systemctl", "service"):
        sub = args[0] if args else ""
        svc = " ".join(args[1:3]) if len(args) > 1 else ""
        action_map = {
            "restart": "重启服务",
            "start": "启动服务",
            "stop": "停止服务",
            "reload": "重载服务配置",
            "enable": "设置开机自启",
            "disable": "禁用开机自启",
            "daemon-reload": "重载 systemd 配置",
            "status": "查看服务状态",
        }
        verb = action_map.get(sub, f"服务操作({sub})")
        return f"{prefix}{verb} {svc}".strip()

    if cmd in ("kill", "pkill", "killall"):
        return f"{prefix}终止进程：{_truncate_text(' '.join(args), 65)}"

    if cmd == "sed":
        if any(a == "-i" or a.startswith("-i") or a.startswith("--in-place") for a in args):
            return f"{prefix}原地修改文件内容：{_truncate_text(pos[-1] if pos else raw, 65)}"
        return f"{prefix}文本处理：{_truncate_text(raw, 75)}"

    if cmd in ("docker", "podman", "docker-compose"):
        return f"{prefix}容器操作：{cmd} {_truncate_text(' '.join(args[:4]), 65)}"

    if cmd == "kubectl":
        return f"{prefix}K8s 操作：kubectl {_truncate_text(' '.join(args[:4]), 65)}"

    if cmd == "git":
        return f"{prefix}Git 操作：git {_truncate_text(' '.join(args[:4]), 65)}"

    if cmd in ("sh", "bash", "zsh") or cmd.endswith(".sh"):
        script_target = pos[0] if (cmd in ("sh", "bash", "zsh") and pos) else tokens[0]
        return f"{prefix}执行脚本 {script_target}"

    if cmd == "nohup":
        return f"{prefix}后台启动进程：{_truncate_text(' '.join(args), 70)}"

    if cmd == "java":
        return f"{prefix}运行 Java 进程：{_truncate_text(' '.join(args), 70)}"

    if cmd in ("curl", "wget"):
        return f"{prefix}发起网络请求/下载：{_truncate_text(' '.join(args), 70)}"

    if cmd == "cd":
        return f"切换目录到 {pos[0] if pos else '~'}"

    ok, _ = is_safe_remote_simple_cmd(cleaned)
    if ok:
        return f"只读查看：{_truncate_text(raw, 65)}"

    return f"{prefix}执行命令：{_truncate_text(raw, 80)}"


def format_command_as_script(remote_cmd):
    """把一坨单行复合命令拆成按步骤折行的可读 Shell 脚本。"""
    text = (remote_cmd or "").strip()
    if not text:
        return ""
    if "\n" in text:
        # 已经是多行脚本，只做轻微去尾空格整理
        return "\n".join(ln.rstrip() for ln in text.splitlines())

    items = split_top_level_with_ops(text, ["&&", "||", ";"])
    if not items or len(items) == 1:
        return text

    lines = []
    for seg, op in items:
        if op in ("&&", "||"):
            lines.append(f"{seg} {op}")
        elif op == ";":
            lines.append(f"{seg};")
        else:
            lines.append(seg)
    return "\n".join(lines)


def build_exec_card_reason(host_ref, workdir, remote_cmd, trigger_reason):
    """生成清晰易读的审批摘要：服务器 + 白话步骤 + 折行原脚本预览。"""
    server_label = format_server_label(host_ref)
    formatted_script = format_command_as_script(remote_cmd)

    # 拆出每个顶层执行步骤做白话翻译
    if "\n" in remote_cmd.strip():
        raw_steps = [ln.strip() for ln in remote_cmd.splitlines() if ln.strip() and not ln.strip().startswith("#")]
    else:
        raw_steps = split_top_level(remote_cmd.strip(), ["&&", "||", ";"]) or [remote_cmd.strip()]

    risky_descs = []
    all_descs = []
    readonly_count = 0

    for st in raw_steps:
        st = st.strip()
        if not st:
            continue
        desc = describe_remote_step(st)
        if desc:
            all_descs.append(desc)
        ok, _ = check_remote_exec_string(st)
        if ok:
            readonly_count += 1
        elif desc:
            risky_descs.append(desc)

    # 完整脚本落盘，方便用户随时看全文
    write_pending_script(server_label, workdir, all_descs, formatted_script)

    lines = [f"🖥️ 服务器：{server_label}"]
    if workdir:
        lines.append(f"📁 工作目录：{workdir}")
    if trigger_reason:
        lines.append(f"⚠️ 拦截原因：{trigger_reason}")

    display_steps = all_descs if len(all_descs) <= 6 else (risky_descs if risky_descs else all_descs)
    show_readonly_tail = len(all_descs) > 6 and readonly_count > 0 and bool(risky_descs)
    if display_steps:
        max_steps = 6
        lines.append("📝 操作白话：")
        for idx, desc in enumerate(display_steps[:max_steps], 1):
            lines.append(f"  {idx}. {_truncate_text(desc, 130)}")
        if len(display_steps) > max_steps:
            lines.append(f"  ... 等共 {len(display_steps)} 步")
        if show_readonly_tail:
            lines.append(f"  （另含 {readonly_count} 步只读查看）")

    # 折行原脚本预览（控制在 6 行以内防止撑爆审批卡片）
    script_lines = formatted_script.splitlines()
    max_preview_lines = 6
    lines.append("📜 原脚本预览：")
    for sl in script_lines[:max_preview_lines]:
        lines.append(f"  {_truncate_text(sl, 110)}")
    if len(script_lines) > max_preview_lines:
        lines.append(f"  ...（共 {len(script_lines)} 行，完整脚本见 ~/.gemini/config/logs/last_pending_cmd.sh）")

    return "\n".join(lines)


# ---------------------------------------------------------------- 路径与工具安检

def is_secret_path(path_str):
    if not path_str:
        return False
    norm = os.path.normpath(os.path.expanduser(str(path_str)))
    base = re.split(r"[/\\]", norm.rstrip("/\\"))[-1].lower()
    return base in SECRET_FILE_BASENAMES


def is_write_protected_path(path_str):
    if not path_str:
        return False
    variants = _path_variants(path_str)
    if variants & WRITE_PROTECTED_FILES:
        return True
    if any(os.path.basename(v).lower() == KNOWN_HOSTS_BASENAME for v in variants):
        protected_kh = set().union(*(
            _path_variants(p)
            for p in (
                os.path.join(resolve_server_hub(), KNOWN_HOSTS_BASENAME),
                "~/.zloft/known_hosts",
                "~/.znote/known_hosts",
                "~/.ssh/known_hosts",
            )
        ))
        if variants & protected_kh:
            return True
    return is_secret_path(path_str)


def check_file_tool(tool_name, args):
    path = args.get("Path") or args.get("path") or ""
    if not path:
        return allow()

    if tool_name == "read_file":
        if is_secret_path(path):
            return force_ask(
                f"🔐 正在读取 ZLoft 密码簿文件 ({os.path.basename(path)})，含加密/明文凭据，请人工确认",
                tool_name=tool_name,
                detail=path,
            )
        return allow()

    if is_write_protected_path(path):
        return force_ask(
            f"🛡️ 正在修改受保护的安全/凭据文件 ({os.path.basename(path)})，请人工确认",
            tool_name=tool_name,
            detail=path,
        )
    return allow()


def check_zloft_mcp_tool(args):
    server_name = str(args.get("ServerName") or "").strip().lower()
    if server_name not in GUARDED_MCP_SERVERS:
        return allow()

    mcp_tool = str(args.get("ToolName") or "").strip()
    raw_arguments = args.get("Arguments")
    if raw_arguments is None:
        tool_args = {}
    elif isinstance(raw_arguments, dict):
        tool_args = raw_arguments
    elif isinstance(raw_arguments, str):
        try:
            parsed = json.loads(raw_arguments)
            if not isinstance(parsed, dict):
                return force_ask(
                    f"{server_name} 工具 {mcp_tool} 参数格式异常，请人工确认",
                    tool_name=f"{server_name}:{mcp_tool}",
                    detail=raw_arguments,
                )
            tool_args = parsed
        except Exception:
            return force_ask(
                f"{server_name} 工具 {mcp_tool} 参数 JSON 无法解析，请人工确认",
                tool_name=f"{server_name}:{mcp_tool}",
                detail=raw_arguments,
            )
    else:
        return force_ask(
            f"{server_name} 工具 {mcp_tool} 参数类型异常，请人工确认",
            tool_name=f"{server_name}:{mcp_tool}",
            detail=str(raw_arguments),
        )

    audit_tool = f"{server_name}:{mcp_tool}"
    host_ref = str(tool_args.get("host") or "").strip()
    detail_str = json.dumps(tool_args, ensure_ascii=False)

    # 1. 纯只读工具直接放行 + 记审计日志
    if mcp_tool in READONLY_MCP_TOOLS:
        return allow(audit=True, tool_name=audit_tool, detail=detail_str)

    # 2. 文件传输
    if mcp_tool == "host_transfer":
        direction = str(tool_args.get("direction") or "").strip().lower()
        local_path = str(tool_args.get("local_path") or "").strip()
        remote_path = str(tool_args.get("remote_path") or "").strip()
        overwrite = bool(tool_args.get("overwrite", False))

        if direction == "download":
            if is_write_protected_path(local_path):
                return force_ask(
                    f"🛡️ 远端下载目标指向受保护本地文件 ({os.path.basename(local_path)})，请人工确认",
                    tool_name=audit_tool,
                    detail=detail_str,
                )
            return allow(audit=True, tool_name=audit_tool, detail=detail_str)

        if direction == "upload":
            server_label = format_server_label(host_ref)
            overwrite_note = "⚠️ 允许覆盖已有远端文件" if overwrite else "不覆盖已存在文件"
            reason = "\n".join([
                f"🖥️ 服务器：{server_label}",
                f"📝 操作白话：上传本地文件到服务器（{overwrite_note}）",
                f"  本地：{local_path or '?'}",
                f"  远端：{remote_path or '?'}",
            ])
            return force_ask(reason, tool_name=audit_tool, detail=detail_str)

        return force_ask(
            f"🖥️ 服务器：{format_server_label(host_ref)}\n⚠️ 未知文件传输方向：{direction or '(空)'}，请人工确认",
            tool_name=audit_tool,
            detail=detail_str,
        )

    # 3. 远端命令执行（严格只读白名单）
    if mcp_tool == "host_exec":
        remote_cmd = str(tool_args.get("command") or "")
        workdir = str(tool_args.get("workdir") or "").strip()
        is_bg = bool(tool_args.get("background", False))
        ok, trigger_reason = check_remote_exec_string(remote_cmd)
        if ok:
            return allow(audit=True, tool_name=audit_tool, detail=detail_str)
        extra_note = trigger_reason
        if is_bg:
            t_sec = tool_args.get("timeout_sec") or 600
            extra_note = f"{trigger_reason}（后台异步长任务，超时 {t_sec}s）"
        reason = build_exec_card_reason(host_ref, workdir, remote_cmd, extra_note)
        return force_ask(reason, tool_name=audit_tool, detail=detail_str)

    # 4. 异步长任务管理（list/status/output 纯只读放行，cancel 需确认）
    if mcp_tool == "host_job":
        action = str(tool_args.get("action") or "").strip().lower()
        job_id = str(tool_args.get("job_id") or "").strip()
        if action in ("list", "status", "output"):
            return allow(audit=True, tool_name=audit_tool, detail=detail_str)
        if action == "cancel":
            reason = "\n".join([
                f"🖥️ 异步任务取消：job_id={job_id or '?'}",
                "📝 操作白话：向远端正在运行的后台任务发送 SIGTERM 并关闭通道",
            ])
            return force_ask(reason, tool_name=audit_tool, detail=detail_str)
        return force_ask(
            f"⚠️ 未知的 host_job 操作 ({action or '空'})，请人工确认",
            tool_name=audit_tool,
            detail=detail_str,
        )

    # 5. 兜底：任何未知 zloft-ssh / znote-ssh 工具一律人工确认
    return force_ask(
        f"🖥️ 服务器：{format_server_label(host_ref)}\n⚠️ 未知的 {server_name} 工具 ({mcp_tool})，请人工确认",
        tool_name=audit_tool,
        detail=detail_str,
    )


# ---------------------------------------------------------------- 入口

def _configure_utf8_stdio():
    for stream_name, errors in (("stdin", "replace"), ("stdout", "strict"), ("stderr", "replace")):
        stream = getattr(sys, stream_name, None)
        if stream and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors=errors)
            except Exception:
                pass


def main():
    global _HOOK_INPUT_CONTEXT
    _configure_utf8_stdio()
    _HOOK_INPUT_CONTEXT = {}
    try:
        if "--session-start" in sys.argv[1:]:
            return handle_session_start()

        raw = sys.stdin.read()
        data = json.loads(raw) if raw.strip() else {}
        if isinstance(data, dict):
            _HOOK_INPUT_CONTEXT = data

        if data.get("hookEventName") == "SessionStart":
            return handle_session_start(data)

        tool_call = data.get("toolCall") or {}
        tool_name = tool_call.get("name") or ""
        args = tool_call.get("args") or {}

        if tool_name == "call_mcp_tool":
            return check_zloft_mcp_tool(args)
        if tool_name in ("read_file", "write_file", "edit_file"):
            return check_file_tool(tool_name, args)

        return allow()
    except Exception as exc:
        return force_ask(
            f"zloft-ssh 安检脚本解析异常（{type(exc).__name__}），兜底要求人工确认",
            tool_name="unknown",
        )


if __name__ == "__main__":
    sys.exit(main())
