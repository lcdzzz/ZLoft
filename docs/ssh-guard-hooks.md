# SSH 安全安检 Hook 指南（Codex / Antigravity）

> [!TIP]
> **1 分钟互动动画演示**：想直观体验 **Skill（软约束）**、**MCP 三要素（本地 stdio 进程）**与 **PreToolUse Hook（红灯机械拦截弹窗）**如何协同完成一次线上部署？直接打开 **[在线互动动画演示](https://xueqiu.store/zloft-flow/)**（离线单文件见 [docs/ssh-deploy-demo.html](ssh-deploy-demo.html)）。

## 为什么仅靠 `SKILL.md` 的「请确认是否执行？」不够？

接入 `zloft-ssh` MCP 后，通用技能 `SKILL.md` 会约束 AI 助手在执行删除、修改、重启、上传等变更前先展示命令并询问用户。但按照业内安全工程标准，**提示词（Prompt / Skill）只属于软约束**：

1. **不可靠的执行保证**：长对话上下文稀释、模型偶发忽略指令，或远端日志/配置文件中夹带恶意文本（间接提示词注入），都可能让 AI 跳过对话确认直接调用 `host_exec` / `host_transfer`。
2. **无法保护本机凭据与配置**：提示词无法在工具执行前机械拦截对 `password-book.local.json`、`.vault.key`、`hooks.json`、`config.toml`、`known_hosts` 的读写尝试。
3. **缺少独立审计与体验失衡**：无 Hook 时要么依赖客户端粗粒度弹窗（每次只读排查都打断），要么靠 AI 在对话里反复问「请确认是否执行？」——体验繁琐却并不具备强制拦截能力。

因此，ZLoft 仓库同时提供 **Codex 版** 与 **Antigravity 版** 两套本地 `PreToolUse` + `SessionStart` 同步安检 Hook（`zloft-ssh-guard`），将安全边界下沉到工具执行前的**确定性代码拦截层**：

- **只读排查自动放行**：`host_list`、`host_inspect`、`host_read`、`host_job(list/status/output)`、`host_transfer(download)`（不覆盖受保护文件）及严格只读白名单内的 `host_exec` 自动放行并记录审计日志。
- **所有非只读变更强制拦截**：写文件、删文件、重启服务、上传文件、取消后台任务以及任何不在白名单内的命令，一律由本地 Hook 拦截，展示**目标服务器（生产环境带 `⚠️`）+ 逐步白话翻译 + 折行原脚本预览**，完整脚本落盘到 `last_pending_cmd.sh`，经人工明确确认后才放行。
- **本机敏感文件自保护**：拦截对密码簿、`.vault.key`、`known_hosts`、Hook 与客户端配置的静默读写或篡改。

---

## 防御分层与客户端支持矩阵

### 多层安全模型

| 防护层 | 组件 | 作用 | 性质 |
| --- | --- | --- | --- |
| L1 基础设施层 | 服务器最小权限账号 + `known_hosts` 指纹校验（`strict` / `tofu`）+ 本机 ACL/钥匙串 | 限制远端权限上限、防止中间人攻击与本机凭据泄露 | 强制边界 |
| L2 工具调用前拦截层 | **`zloft-ssh-guard`（PreToolUse Hook）** | 严格只读白名单放行；非只读变更强制弹窗 / 审批；自保护与审计日志 | **确定性机械拦截（强烈推荐）** |
| L3 MCP 服务内防线 | `mcp/ssh-server/src/guard.ts` | 阻断有限极端毁灭性命令、输出脱敏 | 兜底防线 |
| L4 协作规范层 | `agent-assets/skills/zloft-ssh/SKILL.md` | 规范工作流；未检测到 Hook 时在询问确认前主动提醒并引导安装 Hook | 软约束 |

### 各 AI 桌面客户端支持情况

| 客户端 | 强安检 Hook 实现 | 运行依赖 | 变更拦截方式 | 详情文档 |
| --- | --- | --- | --- | --- |
| **Codex 桌面端 / CLI**（0.177.1+） | `mcp/zloft-ssh-guard/`（Node.js） | Node.js 22.15+（无需 Python） | 本机系统置顶确认弹窗（macOS AppleScript / Windows WinForms），默认焦点在「拒绝」；`SessionStart` 自动核查 `/hooks` 信任状态 | [Codex 版文档](../mcp/zloft-ssh-guard/README.md) |
| **Antigravity 桌面端 / CLI** | `mcp/zloft-ssh-guard/antigravity.mjs`（共享 Node.js 核心 + 独立守护进程） | Node.js 22.15+（无需 Python） | 覆盖 Lazy (`call_mcp_tool`) + Eager (`mcp_*`) 路由；密码簿与受保护配置硬拒绝 `deny`；合法远程变更触发原生 `force_ask` 审批卡片；`ZLOFT_GUARD_HARD_DENY=1` 或自动批准模式升级 `deny` | [Antigravity 版文档](../mcp/zloft-ssh-guard/antigravity/README.md) |
| **WorkBuddy 桌面端** | 暂不支持本地 `PreToolUse` Hook | — | WorkBuddy 当前无公开的本地 `PreToolUse` Hook 拦截接口；请务必保持 WorkBuddy 工具审批确认开启，生产主机优先配只读账号 | — |

---

## 安装方式

### 方式一：通过 ZLoft 桌面端一键安装（推荐，无需克隆仓库）

1. 打开 ZLoft，进入 **「接入 AI 助手」**（欢迎页或「服务器工作台」右上角）。
2. 选择 **Codex 桌面端 / CLI** 或 **Antigravity 桌面端**。
3. 勾选 **「安装强安检 Hook（zloft-ssh-guard，强烈推荐）」**，预览将写入的配置后点击 **「确认写入所选项」**（改动已有 `hooks.json` 前自动生成 `.zloft.<时间戳>.bak` 备份，保留已有其他 Hook）。
4. 按弹窗提示完成生效步骤：
   - **Codex**：彻底退出并重开 Codex → 输入 `/hooks` → 逐一审阅并信任 `zloft-ssh-guard` 的 `SessionStart` 与 `PreToolUse` → 新开会话生效。
   - **Antigravity**：新开会话，确认顶部出现 `🛡️ zloft-ssh 远程安检已开启` 徽章即可。

### 方式二：从 GitHub 仓库命令行安装

#### Codex 版（macOS / Windows）

```bash
node mcp/zloft-ssh-guard/install.mjs --install --dry-run
node mcp/zloft-ssh-guard/install.mjs --install
node mcp/zloft-ssh-guard/install.mjs --status
```

安装后运行 `codex`，输入 `/hooks` 审阅并信任 `SessionStart` 与 `PreToolUse`，退出并新开会话。若 Windows 下 Codex 实际回退到 `cmd.exe`，安装命令末尾加 `--shell=cmd`。完整说明见 [mcp/zloft-ssh-guard/README.md](../mcp/zloft-ssh-guard/README.md)。

#### Antigravity 版（macOS / Linux / Windows，无需 Python）

```bash
node mcp/zloft-ssh-guard/antigravity/install.mjs --install --dry-run
node mcp/zloft-ssh-guard/antigravity/install.mjs --install
node mcp/zloft-ssh-guard/antigravity/install.mjs --status
```

安装器会自检共享 Node.js 核心（`antigravity.mjs --self-test`）并安全合并 `~/.gemini/config/hooks.json`（保留 `host-connector-guard` 等其他 Hook；若已存在旧版 `zloft_ssh_guard.py` 配置会保守保留并提示迁移）。如需显式指定 Node 22.15+ 路径，追加 `--node=/path/to/node`。完整说明见 [mcp/zloft-ssh-guard/antigravity/README.md](../mcp/zloft-ssh-guard/antigravity/README.md)。

---

## 已安装 vs 未安装 Hook 的体验对比

- **已安装并生效**：
  - 只读排查（查清单、读日志、`ps`、`df`、`docker ps`、`systemctl status` 等）全程自动放行并记审计日志。
  - 你下达明确变更指令（如「删除测试空目录」「重启某服务」）时，助手先用 Markdown 说明目标主机、步骤与脚本，随后直接发起工具调用，由本机 Hook 弹出确定性审批窗/卡片供你点选确认，不再出现纯文字「软确认」。
- **未安装 Hook**：
  - 通用 `SKILL.md` 会在每次需要你确认变更命令之前，主动提醒当前仅处于提示词软约束状态，先询问你是否安装更安全的 `zloft-ssh-guard` Hook，再由你决定先安装还是本次确认执行。

## 安全边界说明

Hook 是客户端调用链上的重要防线，但**不能替代操作系统与 SSH 层的最小权限治理**：
- 客户端绕过 Hook 的通道（如已打开终端的交互输入、Antigravity 中不拦截的本地 `run_command`、其他未装 Hook 的客户端或任意自定义脚本 I/O）不受本 Hook 约束。
- Antigravity 用户级 `hooks.json` 在宿主外部因超时强杀（`SIGKILL`）时原生为 fail-open；本方案通过 4s 内部隔离超时（`SIGKILL`）+ 独立守护进程严格 JSON 校验 + 外层 Shell `||` 启动兜底将用户级 Hook 防护做到协议上限，但应用被移动/卸载后请重新写入或卸载清理配置。
- Windows 下无 `ps` 进程树且默认依赖用户目录 ACL（无法提供与 Unix `O_NOFOLLOW`/`0o600` 完全等价的文件锁权限）；Windows 下无法判断自动批准模式时默认保持 `force_ask`，如需强制硬拦截请显式设置 `ZLOFT_GUARD_HARD_DENY=1`。
- 远端命令的 shell 别名、符号链接替换、动态拼接或部分扩展参数（如 `kubectl --server/-s/--proxy-url`）无法靠纯静态词法分析 100% 识别（本 Hook 采用与 Codex 共享的严格只读白名单 + 未知一律拦策略）。
- 请始终结合最小权限 SSH 账号、`strict` / `tofu` 主机指纹核验与本机凭据文件权限使用。
