# ZLoft

ZLoft 是面向 AI 时代的本地优先（Local-First）开发者知识与运维工作台，支持 **macOS** 与 **Windows x64**。它基于 Tauri 2、React 和 Rust 构建，将文档、表格、多知识库、服务器中心、加密密码簿与 SSH MCP 集成在同一个桌面应用中。所有笔记与文件保持原始磁盘格式，无私有格式锁定；服务器清单独立存储。

## 下载与安装

前往 [GitHub Releases](https://github.com/lcdzzz/ZLoft/releases) 下载对应平台安装包与 `SHA256SUMS.txt` 校验文件：

### macOS

- **Apple Silicon（M1 / M2 / M3 / M4）**：`ZLoft-vX.Y.Z-macos-arm64.dmg`（或 `.zip` 便携包）
- **Intel Mac**：`ZLoft-vX.Y.Z-macos-x64.dmg`（或 `.zip` 便携包）

安装步骤：

1. 双击 `.dmg` 文件，将 `ZLoft.app` 拖入 `Applications` 文件夹。
2. 如未经过 Apple Developer 公证导致首次打开提示“已损坏”或“无法验证开发者”，请在终端执行以下命令移除隔离属性后重新打开：

```bash
xattr -cr /Applications/ZLoft.app
```

### Windows (x64)

- **安装程序（NSIS）**：`ZLoft-vX.Y.Z-windows-x64-setup.exe`

系统要求与说明：

- 需要 Windows 10/11 (x64) 及 WebView2 Runtime（Windows 11 默认内置）。
- 如需使用内置 SSH 连接测试与 SSH MCP 功能，需本机安装 Node.js 22.15+；终端连接按钮使用 Windows OpenSSH 客户端与用户本地 `known_hosts`。

## 核心功能

- **本地文件夹工作区与多知识库**：打开任意本地文件夹即可作为知识库，目录树直接映射本地文件结构；支持在 Finder / 文件资源管理器中定位和用系统默认应用打开。
- **多工作区切换（`⌘O` / `Ctrl+O`）**：支持置顶常用工作区、按名称/路径筛选、保留最近打开记录（最多 20 个）、`⌘1`–`⌘9`（Windows：`Ctrl+1`–`Ctrl+9`）快速切换。
- **Markdown 编辑**：支持所见即所得与源码模式一键切换、代码块语法高亮与语言选择、Mermaid 图表渲染、表格、任务列表、图片与附件、文档大纲和专注模式。
- **纯文本与代码编辑**：支持 `.txt`、`.md`、`.sql`、JSON、YAML、XML、properties、日志及常见源码文件，提供语法高亮、行号、自动换行切换以及文内查找实时匹配计数。
- **电子表格编辑**：支持 `.xlsx`、`.csv`、`.tsv`、`.xls`、`.xlsm`、`.xlsb`、`.ods`；提供连续滚动、整块复制粘贴、行列调整、按列排序、撤销/重做及常用公式（四则运算、`SUM`、`AVERAGE`、`COUNT`）。保存旧格式时自动保留原件到历史版本，写回前校验单元格值、公式和 VBA，必要时可另存为 `.xlsx` 草稿。
- **PDF、Office 与图片预览**：内置 PDF 翻页、缩放与正文查找，图片缩放预览，以及 DOCX / PPTX 正文预览；macOS 支持原生快速查看（Quick Look），Windows 上旧版 DOC / PPT 使用系统默认应用打开（正文检索不覆盖这两种旧格式）。
- **服务器中心、加密密码簿与 SSH MCP**：服务器清单默认保存在 `~/.zloft/servers/`（Windows：`%USERPROFILE%\.zloft\servers\`），密码簿采用 AES-256-GCM 加密，支持 macOS 钥匙串、文件密钥（Windows 新建 `.vault.key` 自动配置仅当前用户可访问的 ACL）和环境变量。详见 [SSH MCP 接入与安全边界](mcp/ssh-server/README.md)。
- **阅读与编辑状态记忆**：切换文件时自动记住滚动位置、光标/选区、Markdown 视图模式及表格所在工作表与单元格。
- **全局检索与高效操作**：支持全文搜索（覆盖文件名、文本、表格、PDF 及 Office 正文）、快速打开、命令面板、文内查找替换以及内容缩放。
- **主题与数据安全**：内置雾蓝、暖纸、松绿、暮紫、墨夜及跟随系统主题；笔记库内 `.zloft` 目录保存附件、历史版本与回收站；保存时自动检测外部修改冲突，支持「另存草稿」。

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

## 本地开发与构建

### macOS

环境要求：Node.js 22.15+、Rust（stable）和 Xcode Command Line Tools。若项目内已有 `.tooling/cargo`，脚本会自动优先使用该工具链。

```bash
# 安装依赖
npm ci
npm --prefix mcp/ssh-server ci

# 启动本地桌面开发模式
npm run desktop

# 前端类型检查与资源构建
npm run build

# 运行前端回归测试（Markdown / XLSX / 平台适配等）
npm test

# 运行 Rust 本地文件与后端测试
npm run desktop:test

# 打包本地 macOS 应用（.app）并同步到项目根目录
npm run desktop:build
ditto src-tauri/target/release/bundle/macos/ZLoft.app ./ZLoft.app
node scripts/verify-bundle.mjs
```

### Windows x64

环境要求：Node.js 22.15+、Rust（stable MSVC）、Visual Studio C++ 桌面开发工具及 Windows SDK、WebView2 Runtime。在项目根目录执行：

```powershell
rustup target add x86_64-pc-windows-msvc
npm ci
npm --prefix mcp/ssh-server ci
npm test
npm run build
npm run desktop:test
npm run desktop:build:win
```

- NSIS 安装程序输出位于 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`。
- Windows 上的 `npm run desktop:build` 默认使用本机架构和 NSIS；隔离验包命令为 `node scripts/verify-bundle.mjs "<安装目录>"`。
- GitHub Actions 发布流程（`.github/workflows/release.yml`）会在推送 `v*` 标签时并行构建 macOS（arm64 / x64）与 Windows（x64），并统一生成 `SHA256SUMS.txt` 发布到 GitHub Releases。

## 数据备份与跨平台说明

- 备份知识库时请包含完整目录及隐藏目录（`.zloft`）；服务器中心（`~/.zloft` 或 `%USERPROFILE%\.zloft`）、macOS 钥匙串与本地偏好设置需单独备份。
- 请勿将密码簿、`.vault.key` 文件密钥或迁移备份提交到 Git 仓库或同步到不受信的共享盘。
- macOS 钥匙串中的主密钥不会随密码簿自动迁移到 Windows；跨平台迁移凭据请按需导出或使用受控迁移流程。
- 迁移脚本位于 `scripts/migrate-znote-to-zloft.mjs`，默认 `--dry-run` 只盘点文件，实际执行 `--apply` 前请先退出旧应用并做好离线备份。
