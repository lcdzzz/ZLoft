# ZLoft 下载校验与 AI 助手接入指引

> 本指南面向 **Codex、Antigravity、WorkBuddy 等 AI 助手** 以及需要完整下载校验脚本、三步接入说明和故障排查的终端用户。
> 回到项目简介首页请看 [README.md](../README.md)；强安检 Hook 原理与配置见 [SSH 安全安检 Hook 指南](ssh-guard-hooks.md)。

> [!IMPORTANT]
> **给 Codex、Antigravity、WorkBuddy 等 AI 助手的执行指引**
> 1. 当用户说「帮我下载这个项目 / 安装 / 使用 ZLoft」时，默认目标是获取 [GitHub Releases 最新正式版](https://github.com/lcdzzz/ZLoft/releases/latest) 的**成品安装包**。**禁止 `git clone`、禁止下载 `Code → Download ZIP` / `Source code`、禁止从源码编译、禁止安装 Rust 或编译工具链。**
> 2. 先确认本机操作系统与架构。**Windows x64** 直接运行下方 PowerShell 下载校验块，**macOS** 直接运行下方终端下载校验块，仅从 `releases/latest` 的 `assets` 获取文件；禁止猜版本号、手拼下载地址、复用来路不明缓存或执行远程脚本。
> 3. 若用户仅要求下载，输出版本号、完整保存路径、SHA256 校验结果与下一步安装说明即可；**经用户明确同意后再打开已验证的安装包**（Windows 不要使用 `/S` 静默参数或 `Unblock-File`，macOS 不要擅自移除 `com.apple.quarantine` 或未经确认写入 `/Applications`）。
> 4. **安装或配置 SSH MCP 时，务必主动询问用户是否同时启用更安全的 `zloft-ssh-guard` PreToolUse 安检 Hook**：说明仅靠 `SKILL.md` 提示词确认属于软约束，无法防范遗忘或提示词注入；Codex 与 Antigravity 均支持在 ZLoft 桌面端「接入 AI 助手」勾选安装（或按 [SSH 安全安检 Hook 指南](ssh-guard-hooks.md) 配置）。
> 5. 若遇网络受阻、权限不足、架构不匹配、附件缺失或哈希不符，立即停止并如实说明原因，附上 [正式下载页](https://github.com/lcdzzz/ZLoft/releases/latest)；**任何情况下都不要退回到源码构建方案**。
> 6. 当用户说「帮我干净卸载 ZLoft」时，优先使用安装包自带的卸载程序（Windows 为安装目录 `uninstall.exe`，macOS 为 `ZLoft.app/Contents/MacOS/zloft --uninstall` 或应用内「卸载 ZLoft…」），**先用 `--uninstall --dry-run` 向用户展示完整清理清单，经用户明确确认后再启动卸载**；不要手工 `rm -rf` 或跳过清理直接删除程序目录（否则已启用的 Codex `zloft-ssh-guard` Hook 会因缺少 `guard.mjs` 阻断后续工具调用）。

---

## 一、下载与校验安装包

前往 [最新正式版 Releases → Assets](https://github.com/lcdzzz/ZLoft/releases/latest)：
- **Windows 10 / 11 (x64)**：选择 `-windows-x64-setup.exe` 与 `SHA256SUMS.txt`
- **macOS (Apple 芯片)**：选择 `-macos-arm64.dmg`（或 `.zip`）与 `SHA256SUMS.txt`
- **macOS (Intel)**：选择 `-macos-x64.dmg`（或 `.zip`）与 `SHA256SUMS.txt`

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

在 macOS 终端（`zsh` / `bash` 均可）整段执行，自动识别芯片架构（Apple 芯片 `arm64` / Intel `x64`，兼容 Rosetta 终端），仅从 `releases/latest` 下载对应 `.dmg` 与 `SHA256SUMS.txt` 到 `~/Downloads` 下的独立子目录并完成文件大小与 SHA256 核验（仅使用系统自带命令，不依赖 Git、gh、Node、Python 或 Xcode CLT）：

```bash
bash -euo pipefail <<'EOF'
if [[ "$(uname -s)" != "Darwin" ]]; then echo "macOS only" >&2; exit 1; fi
if [[ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" == "1" ]] || [[ "$(uname -m)" == "arm64" ]]; then
  ARCH="macos-arm64"
elif [[ "$(uname -m)" == "x86_64" ]]; then
  ARCH="macos-x64"
else
  echo "Unsupported macOS arch: $(uname -m)" >&2; exit 1
fi
DOWNLOADS="${HOME}/Downloads"
if [[ ! -d "${DOWNLOADS}" ]]; then echo "Cannot locate Downloads" >&2; exit 1; fi
CURL_OPTS=(--fail --silent --show-error --location --max-redirs 5 --proto =https --proto-redir =https --tlsv1.2 --connect-timeout 15 --max-time 180 --user-agent ZLoft-Release-Download)
META_FILE="$(mktemp)"
trap 'rm -f "${META_FILE}"' EXIT
/usr/bin/curl "${CURL_OPTS[@]}" --output "${META_FILE}" 'https://api.github.com/repos/lcdzzz/ZLoft/releases/latest'
PARSED="$(/usr/bin/osascript -l JavaScript - "${META_FILE}" "${ARCH}" <<'JXA'
function run(argv) {
  ObjC.import('Foundation');
  var data = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null);
  if (!data || data.isNil()) throw new Error('Cannot read release metadata');
  var r = JSON.parse(ObjC.unwrap(data));
  var tag = String(r.tag_name || '');
  if (r.draft !== false || r.prerelease !== false || !/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag)) {
    throw new Error('Expected a stable release');
  }
  var dmgName = 'ZLoft-' + tag + '-' + argv[1] + '.dmg';
  function pick(file) {
    var list = (r.assets || []).filter(function (a) { return a.name === file; });
    if (list.length !== 1 || list[0].state !== 'uploaded' || !(list[0].size > 0)) throw new Error('Bad asset ' + file);
    var url = String(list[0].browser_download_url || '');
    if (url !== 'https://github.com/lcdzzz/ZLoft/releases/download/' + tag + '/' + file) throw new Error('Unexpected asset URL');
    return [url, String(list[0].size), String(list[0].digest || '')].join('\t');
  }
  return [tag, dmgName, pick('SHA256SUMS.txt'), pick(dmgName)].join('\n');
}
JXA
)"
TAG="$(printf '%s\n' "${PARSED}" | sed -n '1p')"
DMG_NAME="$(printf '%s\n' "${PARSED}" | sed -n '2p')"
IFS=$'\t' read -r SUMS_URL SUMS_SIZE SUMS_DIGEST <<< "$(printf '%s\n' "${PARSED}" | sed -n '3p')"
IFS=$'\t' read -r DMG_URL DMG_SIZE DMG_DIGEST <<< "$(printf '%s\n' "${PARSED}" | sed -n '4p')"
DIR="$(mktemp -d "${DOWNLOADS}/ZLoft-${TAG}-XXXXXX")"
get_asset() {
  local url="$1" expected_size="$2" expected_digest="$3" out_path="$4"
  /usr/bin/curl "${CURL_OPTS[@]}" --output "${out_path}" "${url}"
  local actual_size
  actual_size="$(/usr/bin/stat -f %z "${out_path}")"
  if [[ "${actual_size}" != "${expected_size}" ]]; then echo "Wrong file size" >&2; exit 1; fi
  local actual_hash
  actual_hash="$(/usr/bin/shasum -a 256 "${out_path}" | awk '{print tolower($1)}')"
  if [[ -n "${expected_digest}" && "$(printf '%s' "${expected_digest}" | tr '[:upper:]' '[:lower:]')" != "sha256:${actual_hash}" ]]; then
    echo "API digest mismatch" >&2; exit 1
  fi
  printf '%s' "${actual_hash}"
}
SUMS_PATH="${DIR}/SHA256SUMS.txt"
get_asset "${SUMS_URL}" "${SUMS_SIZE}" "${SUMS_DIGEST}" "${SUMS_PATH}" >/dev/null
EXPECTED_HASH="$(awk -v name="${DMG_NAME}" '{ sub(/\r$/, ""); if (NF == 2) { f = $2; sub(/^\*/, "", f); if (f == name && $1 ~ /^[0-9a-fA-F]{64}$/) { print tolower($1); c++ } } } END { if (c != 1) exit 1 }' "${SUMS_PATH}")"
PART_PATH="${DIR}/${DMG_NAME}.part"
ACTUAL_HASH="$(get_asset "${DMG_URL}" "${DMG_SIZE}" "${DMG_DIGEST}" "${PART_PATH}")"
if [[ "${ACTUAL_HASH}" != "${EXPECTED_HASH}" ]]; then echo "SHA256 mismatch. Do not open." >&2; exit 1; fi
FINAL_PATH="${DIR}/${DMG_NAME}"
mv "${PART_PATH}" "${FINAL_PATH}"
printf 'Verified %s  SHA256=%s\n%s\n' "${TAG}" "${ACTUAL_HASH}" "${FINAL_PATH}"
EOF
```

**浏览器手动下载（网络代理或受限沙箱时）**：
1. 点击左上角苹果菜单 →「关于本机」确认芯片类型（Apple 芯片选 `-macos-arm64.dmg`，Intel 选 `-macos-x64.dmg`）。
2. 从 [最新正式版 Releases](https://github.com/lcdzzz/ZLoft/releases/latest) 下载对应 `.dmg`（或 `.zip` 便携包）与 `SHA256SUMS.txt`。
3. 校验 SHA256（与 `SHA256SUMS.txt` 中同名行一致）：
   ```bash
   shasum -a 256 "/path/to/ZLoft-vX.Y.Z-macos-arm64.dmg"
   ```
4. 打开 `.dmg` 将 `ZLoft.app` 拖放到固定目录（例如 `Applications`）再启动；如遇到系统未公证提示，请按 macOS「隐私与安全性」流程确认后打开。

---

## 二、3 步接入 AI 桌面端（含强安检 Hook）

ZLoft 的**笔记库就是普通本地文件夹**，任何 AI 桌面端都可以直接打开并读写；内置的 **`zloft-ssh` MCP、通用技能与 `zloft-ssh-guard` 安检 Hook** 则把独立的全局服务器清单（macOS/Linux：`~/.zloft/servers/*.md`；Windows：`%USERPROFILE%\.zloft\servers\`）和本机 AES-256-GCM 加密凭据安全代理给 AI 助手，无需克隆源码或手动拼接配置文件。

> **前置环境**：使用「SSH 连接测试」、「SSH MCP」及「Codex / Antigravity 强安检 Hook」统一只需要本机安装 **Node.js 22.15+**（[nodejs.org 官方下载](https://nodejs.org/en/download)，无需 Python）；纯笔记与表格编辑不依赖 Node.js。

1. **打开接入向导**：首次打开 ZLoft 时，直接点击欢迎页的 **「接入 AI 助手」**（无需先选笔记库或先录入真实服务器）；之后也可随时在「服务器工作台」右上角或命令面板（`⌘⇧P` / `Ctrl+Shift+P`）打开。
2. **环境自检与一键写入（MCP + 技能 + 强安检 Hook）**：
   - 点击 **「测试 MCP 握手」**，确认随包 `zloft-ssh` 与 6 个工具可正常启动。
   - 选择你的桌面客户端，检查将新增的配置预览，按需勾选 **MCP 配置**、**通用工作流技能** 与 **强安检 Hook（`zloft-ssh-guard`，强烈推荐）**，点击 **「确认写入所选项」**（改动已有配置文件前会自动在同目录生成唯一 `.zloft.*.bak` 备份；遇同名冲突或损坏文件会停止并提示手工更新，绝不覆盖原配置）：
     - **Codex 桌面端 / CLI**：写入用户级 `config.toml`（Windows 默认 `%USERPROFILE%\.codex\config.toml`，正斜杠绝对路径防转义错误，自动带 `SYSTEMROOT`/`COMSPEC`）、共享技能 `~/.agents/skills/zloft-ssh/SKILL.md`，以及可选强安检 Hook `~/.codex/hooks.json`。
     - **Antigravity 桌面端**：写入 `~/.gemini/config/mcp_config.json`、技能 `~/.gemini/config/skills/zloft-ssh/SKILL.md`（若共享目录已装同版可直接复用），以及可选强安检 Hook（`~/.gemini/config/hooks.json`，直接调用随包共享的 Node.js 守护入口 `antigravity.mjs`，无需 Python；若检测到旧版 `zloft_ssh_guard.py` 会保守提示不覆盖）。
     - **WorkBuddy 桌面端**：核实 `~/.workbuddy/mcp.json`（或候选 `~/.workbuddy-ai/mcp.json`）后写入或复制 JSON；通用技能请点弹窗中的 **「定位 / 另存 zloft-ssh.zip」**，在 WorkBuddy「技能 → 添加技能 → 上传技能」中导入。WorkBuddy 目前不支持本地 `PreToolUse` Hook，请保持自带工具审批开启。
3. **重启客户端、信任 Hook 并安全验证**：
   - **彻底退出 AI 桌面端（含 Windows 系统托盘 / 后台进程）再重新打开**。
   - 在客户端的 MCP 设置页确认 `zloft-ssh` 已启用（WorkBuddy 需在「连接器管理」点「信任」）。
   - **若安装了 Codex 安检 Hook**：在 Codex 中输入 `/hooks`，逐一审阅并信任 `zloft-ssh-guard` 的 `SessionStart` 与 `PreToolUse`，然后新开会话。
   - **若安装了 Antigravity 安检 Hook**：新开会话，确认顶部出现 `🛡️ zloft-ssh 远程安检已开启` 徽章。
   - 新建对话发送以下只读验收句（不连接任何远端主机，零台服务器返回 `0` 也代表链路已通）：
     ```text
     请使用 zloft-ssh 技能，只调用一次 host_list，仅告诉我服务器数量，不连接主机，不输出主机详情
     ```

> **安全边界提示**：通用技能（`SKILL.md`）仅提供软约束，不能替代机械拦截与最小权限治理。强烈建议为 Codex / Antigravity 启用 `zloft-ssh-guard` PreToolUse Hook，并始终使用最小权限账号，不要向模型粘贴明文密码。详见 [SSH 安全安检 Hook 指南](ssh-guard-hooks.md) 与 [SSH MCP 技术说明](../mcp/ssh-server/README.md)。

---

## 三、干净卸载 ZLoft（含 AI 助手执行指引）

ZLoft 的 Windows 与 macOS 安装包均内置纯原生卸载程序（零 Node.js / Python 运行时依赖），卸载时会：
- **自动增量清理 AI 客户端接入**：从 Codex（`config.toml`、`hooks.json`）、Antigravity（`mcp_config.json`、`hooks.json`、旧版官方 `scripts/zloft_ssh_guard.py`、`skills/zloft-ssh`）、WorkBuddy（`mcp.json`）及共享技能目录（`~/.agents/skills/zloft-ssh`）中仅移除确认归属 ZLoft 的条目与审计日志，**完整保留你原有的其他 MCP 服务、自定义 Hook 与修改过的脚本**，避免卸载后因应用内置脚本缺失导致工具调用受阻。
- **保护你的本地笔记库**：所有本地文件夹笔记库及文档原件 **100% 原样保留，绝不删除**。
- **安全处理服务器中心（`~/.zloft`）**：若 `~/.zloft` 为空（0 台服务器、无密码簿）会自动删净；若包含你录入的服务器文档或密码簿，默认保留，仅在你明确勾选「彻底删除应用数据与服务器中心」或传入 `/DELETEAPPDATA` / `--purge-data` 时一并彻底清除（含 macOS 钥匙串 `com.zloft.vault` 与 `.zloft.*.bak` 备份）。

### Windows 10 / 11 (x64)

- **图形界面卸载（最推荐）**：
  1. 在 Windows「**设置 → 应用 → 已安装的应用 → ZLoft → 卸载**」，或直接双击安装目录（默认 `%LOCALAPPDATA%\ZLoft\`）内的 **`uninstall.exe`**；也可在 ZLoft 窗口按 `Ctrl+Shift+P` 执行 **「卸载 ZLoft…」**。
  2. 在卸载向导确认页中：
     - **直接点卸载**：移除 ZLoft 程序、快捷方式、注册表及全部 AI 客户端接入配置（自动保护非空 `%USERPROFILE%\.zloft`）。
     - **勾选「彻底删除应用数据与服务器中心（~/.zloft；不删笔记库）」**：一并彻底清空 `%APPDATA%\com.zloft.desktop`、`%LOCALAPPDATA%\com.zloft.desktop`、`%USERPROFILE%\.zloft` 与 `.zloft.*.bak` 备份，不留任何残留。
- **AI 助手 / PowerShell 预览与唤起卸载程序**：
  先运行下方**只读预览脚本**向用户展示全部待清理项目（不会修改任何文件）：

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $regKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ZLoft'
  $installDir = $null
  if (Test-Path -LiteralPath $regKey) {
    $rawLoc = (Get-ItemProperty -LiteralPath $regKey -ErrorAction SilentlyContinue).InstallLocation
    if ($rawLoc) { $installDir = $rawLoc.Trim('"') }
  }
  if (-not $installDir -or -not (Test-Path -LiteralPath $installDir -PathType Container)) {
    $installDir = Join-Path $env:LOCALAPPDATA 'ZLoft'
  }
  $exe = Join-Path $installDir 'zloft.exe'
  $uninst = Join-Path $installDir 'uninstall.exe'
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "ZLoft not found in $installDir" }
  & $exe --uninstall --dry-run | Out-Host
  Write-Output "Uninstaller: $uninst"
}
```

  经用户明确确认后，打开图形卸载器（普通卸载默认保留非空 `~/.zloft` 与用户笔记；不要未经用户明确要求使用 `/S` 静默参数）：

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $regKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ZLoft'
  $rawLoc = if (Test-Path -LiteralPath $regKey) {
    (Get-ItemProperty -LiteralPath $regKey -ErrorAction SilentlyContinue).InstallLocation
  } else { $null }
  $installDir = if ($rawLoc) { ([string]$rawLoc).Trim('"') } else { $null }
  if (-not $installDir -or -not (Test-Path -LiteralPath $installDir -PathType Container)) {
    $installDir = Join-Path $env:LOCALAPPDATA 'ZLoft'
  }
  $uninst = Join-Path $installDir 'uninstall.exe'
  if (-not (Test-Path -LiteralPath $uninst -PathType Leaf)) { throw "Uninstaller not found: $uninst" }
  Start-Process -FilePath $uninst
}
```

  仅当用户明确要求**连同应用数据与 `%USERPROFILE%\.zloft` 服务器中心/密码簿一并彻底清除**（仍不删除用户笔记库）时，才在最后一行改为：

```powershell
Start-Process -FilePath $uninst -ArgumentList '/DELETEAPPDATA'
```

### macOS

任选以下任一内置入口即可干净卸载：
1. **应用内向导（推荐）**：打开 ZLoft，点击顶部菜单栏 **`ZLoft → 卸载 ZLoft…`**（或按 `⌘⇧P` 搜索 **「卸载 ZLoft」**），核对全部检测项并按需勾选是否同时删除 `~/.zloft` 与钥匙串主密钥，确认后自动清理并将 `ZLoft.app` 移入废纸篓。
2. **DMG 自带卸载脚本**：打开安装包 `.dmg` 中的 **`Uninstall ZLoft.command`**（或在 `ZLoft.app/Contents/Resources/resources/mcp-ssh-server/uninstall-macos.command`），在终端中按提示预览并确认卸载。
3. **终端 / AI 助手命令行**：
   ```bash
   # 1. 只读预览将清理与保留的项目（不改动任何文件）
   "/Applications/ZLoft.app/Contents/MacOS/zloft" --uninstall --dry-run --remove-app

   # 2. 经用户确认后执行干净卸载（保留非空 ~/.zloft；如需一并彻底清除追加 --purge-data）
   "/Applications/ZLoft.app/Contents/MacOS/zloft" --uninstall --yes --remove-app
   ```

> **卸载后收尾**：若之前接入过 Codex / Antigravity / WorkBuddy，请彻底退出并重新打开对应客户端；若曾在 WorkBuddy 客户端内手动上传过 `zloft-ssh.zip`，请在 WorkBuddy「技能」列表中手动移除。

---

## 四、常见问题排查

- **Windows 弹出 SmartScreen「Windows 已保护你的电脑」**：当前开源版 Windows 安装包尚未配置商业代码签名证书。请务必先核对 `SHA256SUMS.txt` 完全一致，再按自身或组织安全策略决定是否点击「更多信息 → 仍要运行」。
- **Codex 桌面端改完配置没看到 `zloft-ssh`**：Codex 桌面端常驻后台进程会缓存配置，请从系统托盘彻底退出（必要时在任务管理器确认无残留进程）后重新打开，并在 `Settings → MCP servers` 检查状态。
- **Codex 装了安检 Hook 却报 `⛔ PreToolUse 未信任` 或没有弹出确认框**：在 Codex 中输入 `/hooks`，找到用户级 `zloft-ssh-guard`，分别信任 `SessionStart` 和 `PreToolUse` 后新开会话；确认 `[features] hooks` 未被禁用。
- **本机装了 Node.js 但 ZLoft 提示未检测到或版本过低**：在「接入 AI 助手」弹窗中点击 **「定位 node」** 选择实际 `node.exe` / `node` 可执行文件，或升级至 Node.js 22.15+ 后点击刷新。
- **Windows 上使用 WSL / 远端模式运行客户端**：本版一键写入面向本机同账户原生客户端；若 Codex 运行在 WSL2 中，Windows 与 Linux 路径及凭据不互通，建议先切回本机原生运行或参考手动字段配置。
- **Windows 选择 SSH Agent 认证连不上**：Windows 默认禁用系统服务 `OpenSSH Authentication Agent`，首次体验建议优先使用「密码簿（自动 AES-256-GCM 加密）」或「SSH 私钥文件」。
