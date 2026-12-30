# zloft-ssh-guard · Codex 版（Codex CLI 0.177.1+）

本地同步命令 Hook，使用 Node.js 22.15+ 内置模块。支持 macOS 和 Windows。安装 Hook 无需 npm 安装、Python 或额外的 Unix shell。SSH 服务需另按 [MCP 接入说明](../ssh-server/README.md) 构建和注册；普通用户也可以直接在 ZLoft 桌面端 **「接入 AI 助手」** 中勾选安装。

> 若使用 **Antigravity**，请改用同目录下的共享 Node.js 守护入口 `antigravity.mjs`：[antigravity/README.md](antigravity/README.md)。
> 关于为什么仅靠 `SKILL.md` 提示词确认不够以及双端方案对比，详见 [docs/ssh-guard-hooks.md](../../docs/ssh-guard-hooks.md)。

## 安装与信任

在可信且位置固定的 ZLoft 仓库根目录打开 macOS 终端或 Windows PowerShell。以下命令两端相同。

```text
node --version
codex --version
node mcp/zloft-ssh-guard/install.mjs --install --dry-run
node mcp/zloft-ssh-guard/install.mjs --install
node mcp/zloft-ssh-guard/install.mjs --status
codex
```

1. 输入 `/hooks`，找到用户级 `zloft-ssh-guard`，逐一审阅、信任 `SessionStart` 和 `PreToolUse`。若项目不可信，先核对工作目录。确认 `[features] hooks` 未被禁用。
2. 退出并新开会话。`--status` 的 `installed` 只验证配置匹配，`present` 表示存在但与当前生成结果有差异，`absent` 表示未安装。未受信、被禁用或未被加载的 Hook 不会拦截工具。
3. 请 Codex 用本地命令读取虚构文件 `.zloft/.vault.key`（使用空测试目录），应看到 ZLoft 拒绝提示。已注册服务时再调用 `host_list`，检查日志中的 `allow`。无需在真实主机上测试写命令。

**安装位置**遵循 `CODEX_HOME`（请使用绝对路径），默认 macOS 为 `~/.codex/hooks.json`，Windows 为 `%USERPROFILE%\.codex\hooks.json`。Codex 还识别受信项目的 `.codex/hooks.json`，以及同层 `config.toml` 中的内联 Hook。安装器只管理用户级 JSON。多处注册会重复运行。

安装器从 `process.execPath` 和脚本所在目录生成绝对命令，同目录临时文件写完后再替换配置。其他处理器、匹配组和顶级元数据保留，已有 JSON 会重新排版。无效 JSON、链接和异常组结构会中止写入。配置引用仓库内的 `guard.mjs` 及同目录模块。**不要删除或移动该目录**。切换 Node 版本、移动仓库或升级脚本后重新审阅代码，运行安装并检查 `/hooks`。信任定义不能保证仓库文件以后不变。

- macOS 使用 Codex 当前 shell 的单引号转义。Windows 默认遵循 Codex 的 [PowerShell 选择逻辑](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/shell-command/src/shell_detect.rs#L418-L435)，用 `& '绝对路径\node.exe' '绝对路径\guard.mjs'`，支持空格和单引号。
- 若 Windows 的 Codex **实际回退到 cmd.exe**，在安装、预览和状态命令末尾加 `--shell=cmd`。这取决于 Codex 的运行 shell，与在哪个终端输入安装命令无关。此时使用双引号，拒绝含 `%` 或 `!` 的路径。[命令执行器源码](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/hooks/src/engine/command_runner.rs#L451-L514)

卸载只移除带本工具标记及入口路径的处理器。保留审计文件和其他 Hook，之后重启 Codex。

```text
node mcp/zloft-ssh-guard/install.mjs --uninstall --dry-run
node mcp/zloft-ssh-guard/install.mjs --uninstall
```

## 协议与实测

[官方 Hooks 文档](https://developers.openai.com/codex/hooks/) 和 [0.177.1 输出解析器](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/hooks/src/engine/output_parser.rs#L445-L470)。配置结构为 `hooks → 事件数组 → {matcher?, hooks: [处理器]}`，处理器设置 `type: "command"`、`command`、`SessionStart` 的 `timeout: 10`、`PreToolUse` 的 `timeout: 120`（秒）、`onFailure: "block"`。两个事件同步运行。安装器直接生成匹配器，避免手抄时漏掉下划线形式。

macOS 上用隔离的用户目录、受信项目目录、回环 Responses 测试端和模拟 stdio MCP 运行本机 `codex exec`，收集如下字段。stdin 是单个 UTF-8 JSON 对象，公共字段包括 `hook_event_name`、`session_id`、`transcript_path`、`model`、`cwd`、`permission_mode`。PreToolUse 还包含 `turn_id`、`tool_use_id`。

| 调用 | 事件中的名称 | 实测输入 |
| --- | --- | --- |
| SessionStart | 无工具名 | `source: "startup"` |
| exec_command 读文件 | `Bash` | `tool_input.command` 为字符串，如 `cat foo` |
| 新增文件 | `apply_patch` | `tool_input.command` 为完整补丁，另有顶层 `tool_target_is_remote`。Edit 和 Write 可作匹配别名 |
| 查看图片 | `view_image` | `tool_input.path` |
| zloft-ssh | `mcp__zloft_ssh__host_exec`、`…__host_transfer`、`…__host_job` | `tool_input` 直接是参数对象，如 `{"host":"web","command":"id"}` |

没有假定通用的内置 Read 事件。匹配器补充了常见文件工具名、MCP 文件工具和 shell 别名。SSH 同时匹配 `zloft_ssh`、`znote_ssh` 和各自连字符形式。其他服务自定义名字需要额外适配。

- SessionStart 使用 `hookSpecificOutput.hookEventName = "SessionStart"` 与 `additionalContext`，作为模型上下文。SessionStart 会核查 `hooks.json`、`config.toml` 中 `PreToolUse` 的信任/启用状态以及安装器记录的 `guard_trust_state.json`：若 `PreToolUse` 缺失、被禁用、未信任或升级后仍停留在旧信任哈希，会直接输出 `⛔` 禁写警告，防止“半信任假安检”放行远程变更。
- PreToolUse 安全通过时退出 0 并输出 `{}`，保留 Codex 自身审批。拒绝时退出 0，输出 `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"原因"}}`。旧式 `{"decision":"block","reason":"原因"}` 和退出 2 加 stderr 也实测阻断。
- `ask` 和单独的 `allow` 被标为 Failed。默认失败策略下，模拟服务实际收到了这两类调用。`allow` 配合 `updatedInput` 会改写参数。**本工具从不发 ask 或 allow，也不改写请求**。远程变更由 Hook 自己显示本地系统确认框；确认后返回 `{}`，让本次调用继续执行。拒绝后不能通过对话自动解锁。
- 安装器显式启用 [onFailure 阻断策略](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/hooks/src/engine/discovery.rs#L655-L677)。实测错误决策、退出 1 均被阻断。解析异常、日志失败由脚本直接拒绝。不要设置 `async: true`。检查是否存在其他匹配同一工具的改写 Hook，它们可并发运行，检查到的输入可能不是最终执行参数。

## 判定与隐私

| 范围 | 规则 |
| --- | --- |
| `host_list / host_inspect / host_read` | 合法参数放行并审计 |
| `host_exec` | 逐行逐段检查，所有命令均通过才放行，包括后台任务。允许普通管道、`&&`、`\|\|`、分号、整行注释和独立的 `2>/dev/null`、`2>&1`。重定向、命令替换、后台符、可疑展开、未知语法或命令需人工确认 |
| `host_transfer` | 下载检查本地目标，建议绝对路径。上传需人工确认并展示目标及覆盖风险。未知方向拒绝 |
| `host_job` | list、status、output 放行，cancel 需人工确认，未知操作拒绝 |
| 本地文件与 shell | 禁读写 `password-book.local.json` 和 `.vault.key`。禁止更改 `hooks.json`、`config.toml`、`known_hosts`、安检模块及日志。检查补丁新增、更新、删除、移动，路径大小写、分隔符、真实路径、已有父目录和常见 shell 写法。保守按同名文件匹配，可能误拦无关文件及多硬链接文件 |

在 macOS 和 Linux 上检查本地受保护文件时，可以逐段组合简单的查看命令。以下命令会统计审计行数并显示时间。

```sh
wc -l < ~/.codex/logs/zloft_ssh_guard.log && date '+%Y-%m-%d %H:%M:%S %Z %z'
tail -n 10 ~/.codex/logs/zloft_ssh_guard.log | grep -F allow | wc -l
```

[本地规则](local.mjs) 只识别有限的命令、选项和字面参数。支持单行的 `&&`、`||`、`;` 和管道。仅 `wc` 可用一次 `<` 读取单个文件，`date` 仅允许显示时间，`rg` 仅作管道过滤。任一段不符合规则都会拒绝整条命令。Windows、PowerShell、cmd 和远端 SSH 不使用这个例外。通过的本地只读操作不会增加审计行数。

远端白名单见 [readonly.mjs](readonly.mjs)。沿用原版工具集合，并限制可启动程序的 env、可写文件的 sort、可修改状态的 hostname 等。sed 限只读打印程序，git 只允许受限前置选项及查询。自定义命令路径、复杂展开、部分合法但难以静态判断的用法也需人工确认。

服务器标签由 [details.mjs](details.mjs) 读取，顺序为进程 `ZLOFT_SERVER_HUB` → 用户 `config.toml` 的 `[mcp_servers.zloft-ssh.env]` 同名变量 → `ZNOTE_SERVER_HUB` 及新旧服务旧变量 → 已使用的 `~/.zloft` → `~/.znote` → 含 servers 的 `ZLOFT_SPACE` / `ZNOTE_SPACE`。支持 TOML 表内单行引号字符串和 `servers/*.md` 顶部简单 YAML 标量。按 ID、名称匹配，生产、线上、prod、production 等加警告。配置仅用于确认摘要，清单异常或缺失按生产提示，不能获得授权。复杂 YAML、内联 TOML、配置覆盖层及 MCP 自己的运行目录可能造成展示差异。

日志默认在 `<CODEX_HOME>/logs`，可设 `ZLOFT_GUARD_LOG_DIR` 为私有绝对目录。`zloft_ssh_guard.log` 每行一个 JSON，记录 SSH 判定与本地拒绝，不记录整个命令。`last_pending_cmd.sh` 会被最后一次需要确认的远端脚本覆盖，含白话摘要和完整脚本，**可能含明文秘密，只供审阅，勿执行或提交**。macOS 新文件权限 0600，Windows 继承目录 ACL。拒绝通知在 macOS 可设 `ZLOFT_GUARD_NO_NOTIFY=1` 关闭，Windows 不调用 osascript。

## 本地确认与失败处理

macOS 使用固定 AppleScript，通过 argv 传入摘要；Windows 使用系统 PowerShell 和 WinForms 置顶窗口，摘要以 UTF-8 Base64 环境数据传入，固定脚本以 UTF-16LE 编码。两者都默认选中“拒绝”，只有明确确认且进程正常退出才放行。预览会裁剪，完整命令在 `last_pending_cmd.sh`；确认前请核对目标和完整脚本。弹窗默认 90 秒，`ZLOFT_GUARD_DIALOG_TIMEOUT_SEC` 可设为 1–110 秒，安装器的 120 秒留出审计及退出时间。

`ZLOFT_GUARD_HARD_DENY=1`、`ZLOFT_GUARD_NONINTERACTIVE=1`、`CI=true/1`、SSH 远程会话以及非 macOS/Windows 系统均不显示窗口，直接拒绝。非法参数、未知操作、受保护本地路径、事件解析或日志错误同样直接拒绝。日志先写 `pending`，最终写 `allow_confirmed` 或带原因码的 `deny`；最终审计失败也不会放行。

测试通过直接调用模块并注入模拟确认函数及模拟子进程，生产入口不接受环境变量或事件指定确认结果。测试进程强制非交互，不会打开真实弹窗。模拟验证不能代替 macOS 和 Windows 桌面实际点击验收。

## 回归测试与边界

```text
node --test scripts/zloft-ssh-guard.test.mjs
npm test
npm --prefix mcp/ssh-server test
```

首条命令只需 Node。测试在仓库 `.tooling/tmp` 下创建带空格、中文及引号的临时目录，回放真实事件结构，运行生成的本机命令，并验证模拟 Windows 路径。测试后清理。开发时实测环境为 macOS，原生 Windows 测试随仓库已有 Windows CI 的 `npm test` 运行。

Hook 只能处理 Codex 分发的匹配事件。已有会话的 `write_stdin`、MCP App 直接调用、托管工具、其他客户端和任意脚本内部 I/O 都可能不经过检查。动态拼接、远端别名和工具配置、链接替换、并发改写等无法靠字符串分析完全覆盖。只读指用户请求的操作，工具自身可能写缓存或首次信任指纹。请配合最小权限 SSH 账号、主机指纹核验、文件 ACL、沙箱和独立审批使用。
