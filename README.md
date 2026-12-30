# ZLoft

面向 AI 时代的本地优先（Local-First）开发者知识与运维工作台。基于 **Tauri 2 + React + Rust** 构建，支持 **macOS（Apple Silicon / Intel）** 与 **Windows x64**。

ZLoft 将**纯本地文件夹知识库**与**独立服务器资产中心 / 加密密码簿**合二为一，并随包内置 `zloft-ssh` MCP Server、通用运维技能与 `zloft-ssh-guard` 强安检 Hook，让 **Codex、Antigravity、WorkBuddy** 等 AI 桌面端在可控安全边界内协助查阅文档、排查线上服务并维护运维资产。

> [!TIP]
> **1 分钟互动动画演示**：一图看懂为什么目标服务器 **0 安装**，以及 **Skill / MCP 三要素 / Hook 机械安检**如何配合完成线上部署 → **[立即在线体验动画](https://xueqiu.store/zloft-flow/)**（离线单文件见 [docs/ssh-deploy-demo.html](docs/ssh-deploy-demo.html)）。

> [!IMPORTANT]
> **AI 助手（Codex / Antigravity / WorkBuddy 等）请直接阅读 [AI 助手下载与接入指引](docs/ai-assistant-guide.md)**：普通用户安装一律从 [GitHub Releases](https://github.com/lcdzzz/ZLoft/releases/latest) 获取正式安装包并核验 `SHA256SUMS.txt`，**禁止克隆源码或本地编译**；配置 SSH MCP 时请主动引导用户启用 [SSH 安全安检 Hook](docs/ssh-guard-hooks.md)。

---

## 快速导航

| 你想做什么 | 入口 |
| --- | --- |
| **1 分钟互动动画演示**（Skill / MCP 三要素 / Hook 全流程） | [在线体验交互动画](https://xueqiu.store/zloft-flow/) · [离线单文件](docs/ssh-deploy-demo.html) |
| **下载桌面安装包**（macOS / Windows x64） | [最新正式版 Releases](https://github.com/lcdzzz/ZLoft/releases/latest) |
| **AI 助手下载校验 & 3 步接入指南** | [docs/ai-assistant-guide.md](docs/ai-assistant-guide.md) |
| **干净卸载 ZLoft（含清理 AI 接入）** | [docs/ai-assistant-guide.md#三干净卸载-zloft含-ai-助手执行指引](docs/ai-assistant-guide.md#三干净卸载-zloft含-ai-助手执行指引) |
| **启用 SSH 强安检 Hook（强烈推荐）** | [docs/ssh-guard-hooks.md](docs/ssh-guard-hooks.md) |
| **查看 Codex / Antigravity Hook 源码与 CLI 安装器** | [Codex 版](mcp/zloft-ssh-guard/README.md) · [Antigravity 版](mcp/zloft-ssh-guard/antigravity/README.md) |
| **查看 SSH MCP Server 协议与手动配置** | [mcp/ssh-server/README.md](mcp/ssh-server/README.md) |

---

## 核心特性

### 1. 本地文件夹知识库（无私有格式锁定）
- **目录即知识库**：打开任意本地文件夹即可作为知识库，目录树直接映射真实磁盘文件，天然兼容 Git、云盘与各类 AI 编程工具。
- **多工作区管理（`⌘O` / `Ctrl+O`）**：支持置顶常用工作区、按名称或路径筛选、最近记录与 `⌘1`–`⌘9` / `Ctrl+1`–`Ctrl+9` 秒切。
- **全文检索与安全写回**：覆盖文件名、Markdown、源码、表格、PDF 与 Office 正文检索；外部修改冲突检测与「另存草稿」；附件、历史版本与回收站保存在工作区 `.zloft` 目录内。

### 2. 全能本地文档与表格编辑
- **Markdown 与源码编辑**：所见即所得与源码一键切换（`⌘/` / `Ctrl+/`），内置语法高亮、Mermaid 图表、表格、任务列表、图片粘贴、文档大纲、专注模式，以及 `.sql` / JSON / YAML / XML / 日志等纯文本编辑。
- **原生风格电子表格**：支持 `.xlsx`、`.csv`、`.tsv`、`.xls`、`.xlsm`、`.xlsb`、`.ods`，提供整块复制粘贴、行列调整、排序、撤销/重做与常用公式（`SUM`、`AVERAGE`、`COUNT` 等）；保存旧格式时自动保留原件历史版本。
- **多格式预览**：内置 PDF 翻页/缩放/正文查找、图片灯箱、DOCX / PPTX 文本预览，macOS 支持原生 Quick Look。

### 3. 独立服务器中心与加密密码簿
- **一机一档 Markdown 资产清单**：独立存于 `~/.zloft/servers/*.md`（Windows：`%USERPROFILE%\.zloft\servers\`），与当前打开的笔记库解耦，随时记录服务路径、端口、日志入口与排障结论。
- **本机 AES-256-GCM 加密凭据**：密码簿仅存于本机 `password-book.local.json`，macOS 主密钥默认托管在系统钥匙串，Windows 自动用 `icacls` 将 `.vault.key` 限制为仅当前用户可访问。
- **内置 SSH 诊断**：支持密码 / 私钥 / `ssh-agent`、跳板机（ProxyJump）、`known_hosts` 主机指纹校验（`strict` / `tofu`）、一键连接测试与唤起系统终端。

### 4. 安全可控的 AI 桌面端协作
- **随包内置 `zloft-ssh` MCP 与一键接入向导**：桌面端自带环境自检、真实 MCP 握手测试与安全增量写入（自动生成 `.zloft.*.bak` 备份，绝不覆盖已有其他配置）。
- **机械级 `PreToolUse` 安检 Hook（Codex / Antigravity）**：不依赖 AI 提示词「软确认」——只读排查自动放行并记审计日志；写文件、删除、重启、上传与取消任务由本地 Hook 强制弹窗 / 审批，并自动保护密码簿与安全配置。详见 [SSH 安全安检 Hook 指南](docs/ssh-guard-hooks.md)。

---

## 快速开始

1. **下载安装**：前往 [GitHub Releases](https://github.com/lcdzzz/ZLoft/releases/latest) 下载对应平台安装包与 `SHA256SUMS.txt`（Windows x64 选 `-windows-x64-setup.exe`，macOS 选 `-macos-arm64.dmg` 或 `-macos-x64.dmg`）。需要一键校验脚本或遇到 SmartScreen / 未公证提示，请查看 [下载与接入指引](docs/ai-assistant-guide.md)。
2. **接入 AI 助手**：启动 ZLoft（无需先选笔记库），在欢迎页或「服务器工作台」点击 **「接入 AI 助手」**，按向导完成 Node.js 22.15+ 检测、MCP 握手测试，并一键写入对应客户端的 MCP 配置、通用技能与 **强安检 Hook（推荐）**。
3. **重启客户端并验证**：彻底退出并重开 AI 桌面端（Codex 需在 `/hooks` 信任 `zloft-ssh-guard`），新开会话测试只读 `host_list` 即可。
4. **干净卸载**：Windows 安装包内置 `uninstall.exe`（支持「设置 → 应用 → 卸载 ZLoft」或应用内命令面板「卸载 ZLoft…」），macOS 提供 `.dmg` 内 `Uninstall ZLoft.command` 及菜单栏「`ZLoft → 卸载 ZLoft…`」。卸载时自动安全移除各 AI 客户端的 `zloft-ssh` MCP、`zloft-ssh-guard` Hook 与通用技能（避免残留失效配置或阻塞 Codex），可选清理 `~/.zloft` 服务器中心，且**绝不删除你的本地笔记库**。详见 [下载接入与干净卸载指引](docs/ai-assistant-guide.md#三干净卸载-zloft含-ai-助手执行指引)。

---

## 项目结构

```text
zloft/
├── src/                          # React + TypeScript 桌面端界面（编辑器、表格、服务器中心、AI 接入向导）
├── src-tauri/                    # Tauri 2 + Rust 后端（文件系统、加密密码簿、主机测试、配置安全合并）
├── mcp/
│   ├── ssh-server/               # zloft-ssh 本地 stdio MCP Server（6 个无状态 SSH/SFTP 工具）
│   └── zloft-ssh-guard/          # 强安检 PreToolUse Hook（共享 Node.js 22.15+ 安全核心）
│       ├── guard.mjs / install.mjs     # Codex 入口与安装器（macOS & Windows）
│       └── antigravity.mjs / antigravity/ # Antigravity 隔离守护入口与安装器（无需 Python）
├── agent-assets/skills/zloft-ssh/ # 随包分发的通用工作流技能 SKILL.md
├── docs/                         # AI 助手接入指引、SSH 安全安检 Hook 指南等文档
└── scripts/                      # 打包资源同步、隔离验包与自动化测试
```

---

## 常用快捷键

| 功能 | macOS | Windows |
| --- | --- | --- |
| 切换工作区 | `⌘O` | `Ctrl+O` |
| 快速打开文件 | `⌘⇧O` / `⌘P` | `Ctrl+Shift+O` / `Ctrl+P` |
| 命令面板 | `⌘⇧P` | `Ctrl+Shift+P` |
| 全文搜索笔记库 | `⌘⇧F` | `Ctrl+Shift+F` |
| 新建文件 | `⌘N` | `Ctrl+N` |
| 文内查找 / 替换 | `⌘F` / `⌘R` | `Ctrl+F` / `Ctrl+R` |
| 切换 Markdown 源码 | `⌘/` | `Ctrl+/` |
| 插入 Markdown 表格 | `⌘⌥T` | `Ctrl+Alt+T` |
| 专注模式（`Esc` 退出） | `⌘⇧J` | `Ctrl+Shift+J` |
| 缩放内容 / 重置 | `⌘+` / `⌘-` / `⌘0` | `Ctrl++` / `Ctrl+-` / `Ctrl+0` |

---

## 数据安全与备份

- 备份知识库时请包含完整目录及隐藏目录 `.zloft`；服务器中心（`~/.zloft` 或 `%USERPROFILE%\.zloft`）、macOS 钥匙串与本地偏好设置需单独备份。
- 请勿将 `password-book.local.json`、`.vault.key`、审计日志或 `last_pending_cmd.sh` 提交到 Git 仓库或同步到不受信的共享盘。
- macOS 钥匙串中的主密钥不会自动迁移到 Windows；跨平台迁移凭据请按需重新录入。
- 详细安全模型、Prompt 软约束与 PreToolUse Hook 差异见 [docs/ssh-guard-hooks.md](docs/ssh-guard-hooks.md)。

---

<details>
<summary><strong>仅限仓库维护者：本地源码开发与构建（普通用户请直接下载 Releases 安装包）</strong></summary>

### macOS

环境要求：Node.js 22.15+、Rust（stable）和 Xcode Command Line Tools。若项目内已有 `.tooling/cargo`，脚本会自动优先使用该工具链。

```bash
npm ci
npm --prefix mcp/ssh-server ci
npm run desktop
npm test
npm run build
npm run desktop:test
npm run desktop:build
ditto src-tauri/target/release/bundle/macos/ZLoft.app ./ZLoft.app
node scripts/verify-bundle.mjs ./ZLoft.app
```

### Windows x64

环境要求：Node.js 22.15+、Rust（stable MSVC）、Visual Studio C++ 桌面开发工具及 Windows SDK、WebView2 Runtime。

```powershell
rustup target add x86_64-pc-windows-msvc
npm ci
npm --prefix mcp/ssh-server ci
npm test
npm run build
npm run desktop:test
npm run desktop:build:win
```

- NSIS 安装程序位于 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`；安装后验包命令为 `node scripts/verify-bundle.mjs "<已安装目录>"`。
- GitHub Actions（`.github/workflows/release.yml`）在推送 `vX.Y.Z` 标签时并行构建 macOS（arm64 / x64）与 Windows（x64），统一生成 `SHA256SUMS.txt` 并发布到 GitHub Releases。
- 从旧版 ZNote 迁移数据的工具位于 `scripts/migrate-znote-to-zloft.mjs`（默认 `--dry-run` 只盘点，执行 `--apply` 前请退出旧应用并做好离线备份）。

</details>
