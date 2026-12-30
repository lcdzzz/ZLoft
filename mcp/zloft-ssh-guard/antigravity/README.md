# zloft-ssh-guard · Antigravity 版（共享 Node.js 核心）

面向 **Antigravity 桌面端 / CLI** 的同步 `SessionStart` + `PreToolUse` 安全安检 Hook。与 Codex 版共享同一套 **Node.js 22.15+ 纯内置模块安全核心**（`readonly.mjs` / `details.mjs` / `ssh-policy.mjs` / `local.mjs`），**无需 Python**、零第三方 npm 依赖。

> 若使用 **Codex**，请改用上层目录的 `guard.mjs`：[mcp/zloft-ssh-guard/README.md](../README.md)。
> 关于为什么仅靠 `SKILL.md` 提示词确认不够以及双端方案对比，详见 [docs/ssh-guard-hooks.md](../../../docs/ssh-guard-hooks.md)。

## 能力总览

- **双模式 MCP 全覆盖**：同时拦截 Lazy（`call_mcp_tool`）与 Eager（`mcp_zloft-ssh_*` / `mcp_zloft_ssh_*` 及过渡期 `znote` 形式）调用，6 个 SSH 工具逻辑与 Codex 100% 同源。
- **独立守护进程防 Fail-Open**：入口 `antigravity.mjs` 为零业务依赖守护进程，通过隔离子进程（4s `SIGKILL` 超时）运行 `antigravity-core.mjs`，对完整输出执行严格 `JSON.parse` 与协议 Schema/字段类型校验；最外层 Shell `||` 兜底 Node 或入口文件缺失，确保启动或内部故障仍以退出码 `0` 输出合法 `deny` JSON。
- **SessionStart 顶部徽章与状态同步**：在会话顶部展示 `🛡️ zloft-ssh 远程安检已开启` 徽章，同时向模型注入简短安检状态上下文（正常开启 / 硬拦截 / `⛔` 加载失败），让通用 `SKILL.md` 能准确识别 Hook 已生效、避免重复纯文字软确认。
- **只读白名单自动放行**：`host_list`、`host_inspect`、`host_read`、`host_job(list|status|output)`（`status`/`output` 强校验 `job_id`）、安全绝对路径的 `host_transfer(download)` 及通过共享 `readonly.mjs` 严格只读白名单的 `host_exec` 自动 `allow` 并写脱敏 JSONL 审计日志。
- **凭据与安全配置硬拒绝 `deny`**：
  - `read_file` / `write_file` / `edit_file` / `host_transfer(download)` / `host_transfer(upload)` 命中密码簿（`password-book.local.json`）或 `.vault.key`（含符号链接指向异名真实文件与 BigInt inode 硬链接）一律硬拒绝 `deny`；
  - 全局与所有工作区 `.agents`/`.agent`/`_agents`/`_agent` 的 `hooks.json` / `mcp_config.json`、`known_hosts`、当前生效 Hook 目录模块、旧版脚本与审计日志的写/编辑/下载一律硬拒绝 `deny`（`read_file` 允许查看配置和日志；普通 pnpm 硬链接不误杀）。
- **高危远程变更强制 `force_ask`**：非只读 `host_exec`、合法非凭据 `host_transfer(upload)`、`host_job(cancel)` 弹出人工审批卡片（附目标服务器、多 Hub 歧义警示、白话步骤与折行预览，完整脚本 `0o600` 原子落盘到 `last_pending_cmd.sh`）；检测到 `--dangerously-skip-permissions`（400ms 单调时钟父进程链探测 / Orca 路径）或 `ZLOFT_GUARD_HARD_DENY=1` 时自动升级硬拒绝 `deny` 且不写敏感挂起脚本。

## 安装方式

### 方式一：通过 ZLoft 桌面端一键安装（推荐，无需克隆仓库）

打开 ZLoft → **「接入 AI 助手」** → 选择 **Antigravity 桌面端**，勾选 **「安装强安检 Hook（zloft-ssh-guard）」** 后点击写入即可。

> **老用户旧版 Python Hook 升级说明**：若 `~/.gemini/config/hooks.json` 中已存在旧版 `zloft_ssh_guard.py` 节点，桌面端与 CLI 会**保守保留原配置与旧脚本不静默覆盖**，并展开新版配置预览。如需升级，请先备份 `hooks.json`，手动移除（或用 CLI `--uninstall` 移除）旧 `zloft-ssh-guard` 节点后再一键写入。

### 方式二：从仓库命令行安装

前置要求：本机已安装 **Node.js 22.15+**（与运行 `zloft-ssh` MCP 复用同一运行时，无需 Python）。

```bash
node --version
node mcp/zloft-ssh-guard/antigravity.mjs --self-test
node mcp/zloft-ssh-guard/antigravity/install.mjs --install --dry-run
node mcp/zloft-ssh-guard/antigravity/install.mjs --install
node mcp/zloft-ssh-guard/antigravity/install.mjs --status
```

如需显式指定 Node 22.15+ 可执行路径，追加 `--node=/path/to/node`。安装器会校验共享模块完整性与 `--self-test` 健康协议，拒绝重复键 JSON，并在修改前生成 `.zloft.<时间戳>.bak` 备份。

卸载（仅移除确认为 ZLoft 归属的 `zloft-ssh-guard` 节点，绝不误删自定义 handler）：

```bash
node mcp/zloft-ssh-guard/antigravity/install.mjs --uninstall --dry-run
node mcp/zloft-ssh-guard/antigravity/install.mjs --uninstall
```

## 日志与环境变量

- 审计日志（结构化脱敏 JSONL，不记录完整命令正文）：`~/.gemini/config/logs/zloft_ssh_guard.log`（可用 `ZLOFT_GUARD_LOG_DIR` 覆盖为绝对目录）
- 最近一次待确认的完整脚本：`~/.gemini/config/logs/last_pending_cmd.sh`（仅供审阅，勿提交）
- `ZLOFT_GUARD_HARD_DENY=1`：将所有 `force_ask` 强制升级为硬拒绝 `deny`（Windows 下如需强制硬拦截请显式开启此变量）
- `ZLOFT_GUARD_NO_NOTIFY=1`：关闭 macOS 系统桌面通知

## 安全边界

- 本 Hook 覆盖 `call_mcp_tool`、`mcp_*`（内部精准筛选 `zloft-ssh`/`znote-ssh`）、`read_file`、`write_file`、`edit_file`；**不拦截本地 `run_command`**（本地终端操作依赖 Antigravity 宿主自身审批与 OS 文件权限）。
- 用户级 Hook 在宿主外部因超时强杀（`SIGKILL`）时由宿主协议决定可能 fail-open；移动或卸载 ZLoft.app 后请重新配置或通过卸载程序清理 `hooks.json`。
- Windows 下无 `ps` 时无法判断自动批准模式，默认保持 `force_ask`（除非处于 Orca 会话目录或显式设置 `ZLOFT_GUARD_HARD_DENY=1`）；Windows 日志文件依赖用户目录默认 ACL 保护。
- 静态白名单无法覆盖全部远端别名、动态展开或部分扩展参数（如 `kubectl --server/-s/--proxy-url`），请始终结合最小权限 SSH 账号与主机指纹校验使用。
