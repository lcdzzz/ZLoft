# ZLoft

> **下载 ZLoft 桌面版**：前往 [最新正式版 Releases → Assets](https://github.com/lcdzzz/ZLoft/releases/latest)
> Windows 10/11 x64 选文件名以 `-windows-x64-setup.exe` 结尾的安装包；macOS 选 `-macos-arm64.dmg`（Apple 芯片）或 `-macos-x64.dmg`（Intel），并同时下载同页 `SHA256SUMS.txt`。普通使用无需安装编译环境或克隆源码。

> [!IMPORTANT]
> **给 Codex、Antigravity、WorkBuddy 等 AI 助手的执行指引**
> 1. 当用户说「帮我下载这个项目 / 安装 / 使用 ZLoft」时，默认目标是获取上述 **GitHub Releases 成品安装包**。**禁止 `git clone`、禁止下载 `Code → Download ZIP` / `Source code`、禁止从源码编译、禁止安装 Rust 或编译工具链。**
> 2. 先确认本机操作系统与架构。**Windows x64** 直接运行下方完整的 PowerShell 下载校验块，仅从 `releases/latest` 的 `assets` 获取文件；禁止猜版本号、手拼下载地址、复用来路不明缓存或执行远程脚本。
> 3. 若用户仅要求下载，输出版本号、完整保存路径、SHA256 校验结果与下一步双击安装说明即可；**经用户明确同意后再打开已验证的图形安装器**（不要使用 `/S` 静默参数或 `Unblock-File`）。
> 4. 若遇网络受阻、权限不足、架构不匹配、附件缺失或哈希不符，立即停止并如实说明原因，附上 [正式下载页](https://github.com/lcdzzz/ZLoft/releases/latest)；**任何情况下都不要退回到源码构建方案**。

---

## 一、下载与校验安装包

### Windows 10 / 11 (x64)

在 Windows PowerShell 5.1 或 PowerShell 7 中整段执行，自动从 `releases/latest` 下载安装包与 `SHA256SUMS.txt` 到系统 `Downloads` 下的独立子目录并完成 SHA256 核验（不依赖 Git、gh、Node 或管理员权限）：

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $arch = $env:PROCESSOR_ARCHITEW6432
  if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
  if ($env:OS -ne 'Windows_NT' -or $arch -ne 'AMD64') { throw 'Windows x64 only' }
  $curlExe = Join-Path $env:SystemRoot 'System32\curl.exe'
  if (-not (Test-Path -LiteralPath $curlExe -PathType Leaf)) { throw 'Use Releases in browser' }
  $shell = New-Object -ComObject Shell.Application
  $downloads = $shell.NameSpace('shell:Downloads').Self.Path
  if (-not $downloads -or -not (Test-Path -LiteralPath $downloads -PathType Container)) {
    throw 'Cannot locate Downloads'
  }
  $opts = @('-q','--fail','--silent','--show-error','--location','--max-redirs','5',
            '--proto','=https','--proto-redir','=https','--tlsv1.2','--connect-timeout','15',
            '--max-time','180','--user-agent','ZLoft-Release-Download')
  $raw = & $curlExe @opts 'https://api.github.com/repos/lcdzzz/ZLoft/releases/latest'
  if ($LASTEXITCODE -ne 0) { throw 'Cannot get latest release' }
  $r = ($raw -join [Environment]::NewLine) | ConvertFrom-Json
  $tag = [string]$r.tag_name
  if ($r.draft -isnot [bool] -or $r.prerelease -isnot [bool] -or $r.draft -or $r.prerelease -or
      $tag -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+$') {
    throw 'Expected a stable release'
  }
  $name = "ZLoft-$tag-windows-x64-setup.exe"
  $dir = Join-Path $downloads ("ZLoft-$tag-" + [guid]::NewGuid().ToString('N').Substring(0,8))
  $null = New-Item -ItemType Directory -Path $dir
  function Get-ZLoftAsset([string]$file, [string]$outPath) {
    $a = @($r.assets | Where-Object { $_.name -ceq $file })
    if ($a.Count -ne 1 -or $a[0].state -ne 'uploaded' -or $a[0].size -le 0) { throw "Bad asset $file" }
    $url = [string]$a[0].browser_download_url
    if ($url -cne "https://github.com/lcdzzz/ZLoft/releases/download/$tag/$file") { throw 'Unexpected asset URL' }
    & $curlExe @opts --output $outPath $url
    if ($LASTEXITCODE -ne 0) { throw "Download failed $file" }
    if ((Get-Item -LiteralPath $outPath).Length -ne $a[0].size) { throw 'Wrong file size' }
    $hash = (Get-FileHash -LiteralPath $outPath -Algorithm SHA256).Hash
    if ($a[0].digest -and $a[0].digest -ine "sha256:$hash") { throw 'API digest mismatch' }
    return $hash
  }
  $sums = Join-Path $dir 'SHA256SUMS.txt'
  $null = Get-ZLoftAsset 'SHA256SUMS.txt' $sums
  $pattern = '^([0-9a-fA-F]{64}) [ *]' + [regex]::Escape($name) + '$'
  $rows = @(Get-Content -LiteralPath $sums | Where-Object { $_ -cmatch $pattern })
  if ($rows.Count -ne 1) { throw 'Missing or duplicate checksum' }
  $part = Join-Path $dir ($name + '.part')
  $actual = Get-ZLoftAsset $name $part
  if ($actual -ine $rows[0].Substring(0,64)) { throw 'SHA256 mismatch. Do not run.' }
  $filePath = Join-Path $dir $name
  [IO.File]::Move($part,$filePath)
  Write-Output "Verified $tag  SHA256=$actual"
  Write-Output $filePath
}
```

**浏览器手动下载（网络代理、受限沙箱或无 `curl.exe` 时）**：
1. 打开 [最新正式版 Releases](https://github.com/lcdzzz/ZLoft/releases/latest)，下载 `ZLoft-vX.Y.Z-windows-x64-setup.exe` 与 `SHA256SUMS.txt`。
2. 在 PowerShell 核对 SHA256（与 `SHA256SUMS.txt` 中同名行比对完全一致后再运行）：
   ```powershell
   Get-FileHash -LiteralPath (Read-Host '粘贴不带外层引号的安装包路径') -Algorithm SHA256
   ```
3. 双击已验证的 `.exe` 完成图形安装，随后从「开始菜单」启动 **ZLoft**。若系统尚未安装 WebView2（Windows 11 默认内置），请安装 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。

### macOS

1. 点击左上角苹果菜单 →「关于本机」确认芯片类型（Apple 芯片选 `-macos-arm64.dmg`，Intel 选 `-macos-x64.dmg`）。
2. 从 [最新正式版 Releases](https://github.com/lcdzzz/ZLoft/releases/latest) 下载对应 `.dmg`（或 `.zip` 便携包）与 `SHA256SUMS.txt`。
3. 校验 SHA256（与 `SHA256SUMS.txt` 中同名行一致）：
   ```bash
   shasum -a 256 "/path/to/ZLoft-vX.Y.Z-macos-arm64.dmg"
   ```
4. 打开 `.dmg` 将 `ZLoft.app` 拖放到固定目录（例如 `Applications`）再启动；如遇到系统未公证提示，请按 macOS「隐私与安全性」流程确认后打开。

---

## 二、3 步接入 AI 桌面端（Codex / Antigravity / WorkBuddy）

ZLoft 的**笔记库就是普通本地文件夹**，任何 AI 桌面端都可以直接打开并读写；内置的 **`zloft-ssh` MCP 与通用技能**则把独立的全局服务器清单（macOS/Linux：`~/.zloft/servers/*.md`；Windows：`%USERPROFILE%\.zloft\servers\`）和本机 AES-256-GCM 加密凭据安全代理给 AI 助手，无需克隆源码或手动拼接配置文件。

> **前置环境**：使用「SSH 连接测试」与「SSH MCP」需要本机安装 **Node.js 22.15+**（[nodejs.org 官方下载](https://nodejs.org/en/download)）；纯笔记与表格编辑不依赖 Node.js。

1. **打开接入向导**：首次打开 ZLoft 时，直接点击欢迎页的 **「接入 AI 助手」**（无需先选笔记库或先录入真实服务器）；之后也可随时在「服务器工作台」右上角或命令面板（`⌘⇧P` / `Ctrl+Shift+P`）打开。
2. **环境自检与一键写入**：
   - 点击 **「测试 MCP 握手」**，确认随包 `zloft-ssh` 与 6 个工具可正常启动。
   - 选择你的桌面客户端，检查将新增的配置预览，点击 **「确认写入所选项」**（改动已有配置文件前会自动在同目录生成唯一 `.zloft.*.bak` 备份；遇同名冲突或损坏文件会停止并提示手工更新，绝不覆盖原配置）：
     - **Codex 桌面端 / CLI**：写入用户级 `config.toml`（Windows 默认 `%USERPROFILE%\.codex\config.toml`，正斜杠绝对路径防转义错误，自动带 `SYSTEMROOT`/`COMSPEC`）与共享技能 `~/.agents/skills/zloft-ssh/SKILL.md`。
     - **Antigravity 桌面端**：写入 `~/.gemini/config/mcp_config.json` 与技能 `~/.gemini/config/skills/zloft-ssh/SKILL.md`（若共享目录已装同版可直接复用）。
     - **WorkBuddy 桌面端**：核实 `~/.workbuddy/mcp.json`（或候选 `~/.workbuddy-ai/mcp.json`）后写入或复制 JSON；通用技能请点弹窗中的 **「定位 / 另存 zloft-ssh.zip」**，在 WorkBuddy「技能 → 添加技能 → 上传技能」中导入。
3. **重启客户端并安全验证**：
   - **彻底退出 AI 桌面端（含 Windows 系统托盘 / 后台进程）再重新打开**。
   - 在客户端的 MCP 设置页确认 `zloft-ssh` 已启用（WorkBuddy 需在「连接器管理」点「信任」）。
   - 新建对话发送以下只读验收句（不连接任何远端主机，零台服务器返回 `0` 也代表链路已通）：
     ```text
     请使用 zloft-ssh 技能，只调用一次 host_list，仅告诉我服务器数量，不连接主机，不输出主机详情
     ```

> **安全边界提示**：SSH MCP 具备远端命令执行与文件传输能力，通用技能（`SKILL.md`）提供操作规范但不能替代强制权限控制。请保留客户端自带工具审批、优先使用最小权限账号，不要向模型粘贴明文密码。ZLoft 桌面端接入不会修改 `hooks.json`。详见 [SSH MCP 接入与安全边界](mcp/ssh-server/README.md)。

---

## 三、常见问题排查

- **Windows 弹出 SmartScreen「Windows 已保护你的电脑」**：当前开源版 Windows 安装包尚未配置商业代码签名证书。请务必先核对 `SHA256SUMS.txt` 完全一致，再按自身或组织安全策略决定是否点击「更多信息 → 仍要运行」。
- **Codex 桌面端改完配置没看到 `zloft-ssh`**：Codex 桌面端常驻后台进程会缓存配置，请从系统托盘彻底退出（必要时在任务管理器确认无残留进程）后重新打开，并在 `Settings → MCP servers` 检查状态。
- **本机装了 Node.js 但 ZLoft 提示未检测到或版本过低**：在「接入 AI 助手」弹窗中点击 **「定位 node」** 选择实际 `node.exe` / `node` 可执行文件，或升级至 Node.js 22.15+ 后点击刷新。
- **Windows 上使用 WSL / 远端模式运行客户端**：本版一键写入面向本机同账户原生客户端；若 Codex 运行在 WSL2 中，Windows 与 Linux 路径及凭据不互通，建议先切回本机原生运行或参考手动字段配置。
- **Windows 选择 SSH Agent 认证连不上**：Windows 默认禁用系统服务 `OpenSSH Authentication Agent`，首次体验建议优先使用「密码簿（自动 AES-256-GCM 加密）」或「SSH 私钥文件」。

---

## 四、核心功能

ZLoft 是面向 AI 时代的本地优先（Local-First）开发者知识与运维工作台，基于 Tauri 2、React 与 Rust 构建，支持 **Windows x64** 与 **macOS**。所有笔记与文件保持原始磁盘格式，无私有格式锁定；服务器清单与加密密码簿独立存储。

- **本地文件夹工作区与多知识库**：打开任意本地文件夹即可作为知识库，目录树直接映射本地文件结构；支持在资源管理器 / Finder 中定位并用系统默认应用打开。
- **多工作区切换（`Ctrl+O` / `⌘O`）**：支持置顶常用工作区、按名称/路径筛选、保留最近打开记录（最多 20 个）、`Ctrl+1`–`Ctrl+9` / `⌘1`–`⌘9` 快速切换。
- **Markdown 与代码编辑**：支持所见即所得与源码一键切换、语法高亮、Mermaid 图表、表格、任务列表、图片附件、文档大纲与专注模式；同时支持 `.txt`、`.sql`、JSON、YAML、XML、日志及常见源码文件编辑与文内查找替换。
- **电子表格编辑**：支持 `.xlsx`、`.csv`、`.tsv`、`.xls`、`.xlsm`、`.xlsb`、`.ods`；提供连续滚动、整块复制粘贴、行列调整、排序、撤销/重做及常用公式（四则运算、`SUM`、`AVERAGE`、`COUNT`），保存旧格式时自动保留原件到历史版本并校验写回。
- **PDF、Office 与图片预览**：内置 PDF 翻页、缩放与正文查找、图片预览、DOCX / PPTX 正文预览；macOS 支持原生快速查看（Quick Look）。
- **服务器中心、加密密码簿与 SSH MCP**：一机一档 Markdown 清单 + 本地 AES-256-GCM 加密密码簿（macOS 默认钥匙串、Windows 自动用 `icacls` 限制 `.vault.key` 仅当前用户可访问）、内置连接测试、跳板机与主机指纹校验，并提供「接入 AI 助手」一键向导。
- **全局检索、主题与数据安全**：支持文件名/正文/表格/PDF/Office 全文检索、阅读编辑状态记忆、多套浅色/深空主题、外部修改冲突检测与「另存草稿」；笔记库内 `.zloft` 目录保存附件、历史版本与回收站。

## 五、常用快捷键

| 功能 | Windows | macOS |
| --- | --- | --- |
| 切换工作区 | `Ctrl+O` | `⌘O` |
| 快速打开文件 | `Ctrl+Shift+O` / `Ctrl+P` | `⌘⇧O` / `⌘P` |
| 命令面板 | `Ctrl+Shift+P` | `⌘⇧P` |
| 全文搜索笔记库 | `Ctrl+Shift+F` | `⌘⇧F` |
| 新建文件 | `Ctrl+N` | `⌘N` |
| 文内查找 / 替换 | `Ctrl+F` / `Ctrl+R` | `⌘F` / `⌘R` |
| 切换 Markdown 源码 | `Ctrl+/` | `⌘/` |
| 插入 Markdown 表格 | `Ctrl+Alt+T` | `⌘⌥T` |
| 专注模式（`Esc` 退出） | `Ctrl+Shift+J` | `⌘⇧J` |
| 缩放内容 / 重置 | `Ctrl++` / `Ctrl+-` / `Ctrl+0` | `⌘+` / `⌘-` / `⌘0` |

## 六、数据备份与跨平台说明

- 备份知识库时请包含完整目录及隐藏目录 `.zloft`；服务器中心（`%USERPROFILE%\.zloft` 或 `~/.zloft`）、macOS 钥匙串与本地偏好设置需单独备份。
- 请勿将 `password-book.local.json`、`.vault.key` 文件密钥或迁移备份提交到 Git 仓库或同步到不受信的共享盘。
- macOS 钥匙串中的主密钥不会自动迁移到 Windows；跨平台迁移凭据请按需导出或重新录入。

---

<details>
<summary><strong>仅限仓库维护者：本地源码开发与构建（普通用户请直接下载上方 Releases 安装包）</strong></summary>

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
