# zloft-ssh-guard · Antigravity 版

面向 **Antigravity 桌面端 / CLI** 的同步 `SessionStart` + `PreToolUse` 安全安检 Hook。使用 Python 3 标准库实现，零第三方依赖；安装脚本使用 Node.js 22.15+ 内置模块。

> 若使用 **Codex**，请改用上层目录的 Node.js 版本：[mcp/zloft-ssh-guard/README.md](../README.md)。
> 关于为什么仅靠 `SKILL.md` 提示词确认不够，详见 [docs/ssh-guard-hooks.md](../../../docs/ssh-guard-hooks.md)。

## 能力总览

- **SessionStart 顶部徽章**：在会话顶部展示仅用户可见的 `🛡️ zloft-ssh 远程安检已开启` 徽章（不占用模型上下文）。
- **只读白名单自动放行**：`host_list`、`host_inspect`、`host_read`、`host_job(list/status/output)`、`host_transfer(download)`（目标不碰受保护路径）及严格只读的 `host_exec` 自动 `allow` 并写审计日志。
- **高危操作强制 `force_ask`**：写文件、删文件、重启服务、上传文件（`host_transfer(upload)`）、取消后台任务（`host_job(cancel)`）、以及任何不在只读白名单内的 `host_exec`，一律强制弹出人工审批卡片，附带：
  - 目标服务器标签（名称、IP、环境，生产环境带 `⚠️` 警示）
  - 逐步白话翻译
  - 折行原脚本预览（完整格式化脚本同步落盘到 `~/.gemini/config/logs/last_pending_cmd.sh`）
- **本地敏感文件自保护**：拦截 `read_file` 读取 `password-book.local.json` / `.vault.key`，拦截 `write_file` / `edit_file` 修改 `hooks.json`、安检脚本、`mcp_config.json`、`known_hosts` 及密码簿。
- **自动批准模式硬拦截**：检测到父进程链路启用 `--dangerously-skip-permissions` 或环境变量 `ZLOFT_GUARD_HARD_DENY=1` 时，`force_ask` 自动升级为硬拒绝 `deny`，防止无人值守模式自动放行远程变更。
- **Fail-Closed 兜底**：参数格式异常或脚本解析异常时默认返回 `force_ask`（自动批准模式下升级为 `deny`），不会 fail-open。

## 安装方式

### 方式一：通过 ZLoft 桌面端一键安装（推荐）

打开 ZLoft → **「接入 AI 助手」** → 选择 **Antigravity 桌面端**，勾选 **「安装强安检 Hook（zloft-ssh-guard）」** 后点击写入即可，无需克隆仓库。

### 方式二：从仓库命令行安装

前置要求：本机已安装 **Python 3**（macOS / Linux 通常自带 `python3`，Windows 可安装 Python 3 并加入 PATH）与 **Node.js 22.15+**。

```bash
python3 --version
node mcp/zloft-ssh-guard/antigravity/install.mjs --install --dry-run
node mcp/zloft-ssh-guard/antigravity/install.mjs --install
node mcp/zloft-ssh-guard/antigravity/install.mjs --status
```

如需显式指定 Python 解释器（例如 Windows 或自定义 venv）：

```bash
node mcp/zloft-ssh-guard/antigravity/install.mjs --install --python=/usr/bin/python3
```

安装器会执行以下操作（均先生成 `.zloft.<时间戳>.bak` 备份且保留其他 Hook）：
1. 将 `zloft_ssh_guard.py` 复制到 `~/.gemini/config/scripts/zloft_ssh_guard.py`。
2. 在 `~/.gemini/config/hooks.json` 中合并 `zloft-ssh-guard` 节点（完整样例见 [hooks.example.json](hooks.example.json)）。

卸载（仅移除 `zloft-ssh-guard` 节点，保留其他 Hook 与审计日志）：

```bash
node mcp/zloft-ssh-guard/antigravity/install.mjs --uninstall --dry-run
node mcp/zloft-ssh-guard/antigravity/install.mjs --uninstall
```

## 验收步骤

1. 新开一个 Antigravity 会话，确认顶部出现 **`🛡️ zloft-ssh 远程安检已开启`** 徽章。
2. 发起一次只读调用（例如 `host_list`），确认自动放行，且 `~/.gemini/config/logs/zloft_ssh_guard.log` 新增一条 `[ALLOW]` 记录。
3. 尝试让助手读取一个虚构路径下的 `password-book.local.json`，或对测试机执行非只读命令（如 `touch /tmp/zloft-guard-check`），确认触发 `force_ask` 审批卡片（可点拒绝）且审计日志记录 `[FORCE_ASK]`。

## 日志与环境变量

- 审计日志：`~/.gemini/config/logs/zloft_ssh_guard.log`
- 最近一次待确认的完整脚本：`~/.gemini/config/logs/last_pending_cmd.sh`（只供审阅，可能包含敏感参数，请勿提交）
- `ZLOFT_GUARD_HARD_DENY=1`：将所有 `force_ask` 强制升级为 `deny`
- `ZLOFT_GUARD_NO_NOTIFY=1`：关闭 macOS 系统桌面通知

## 安全边界

- 本 Hook 仅覆盖 Antigravity 分发的 `call_mcp_tool`、`read_file`、`write_file`、`edit_file` 事件；不拦截本地 `run_command`（避免误伤常规本地开发命令）。
- 静态命令分析无法替代服务器最小权限账号、主机指纹核验（`strict` / `tofu`）与操作系统文件权限控制。
