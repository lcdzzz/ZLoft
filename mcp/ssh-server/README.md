# zloft-ssh 0.3.3

本地 stdio SSH/SFTP MCP Server。普通用户无需克隆仓库或手动编译——直接下载安装 [ZLoft 正式版](https://github.com/lcdzzz/ZLoft/releases/latest) 后，在应用内打开 **「接入 AI 助手」** 即可自动探测本机 Node.js（需要 22.15+）、执行真实 MCP 握手自检，并安全写入 **Codex 桌面端**、**Antigravity 桌面端** 或 **WorkBuddy 桌面端** 配置与通用技能。

## 推荐方式：通过 ZLoft 桌面端一键接入

1. 安装并启动 ZLoft（首次启动无需先选笔记库）。
2. 在欢迎页或「服务器工作台」点击 **「接入 AI 助手」**。
3. 点击 **「测试 MCP 握手」** 确认 `zloft-ssh` 6 个工具就绪，再按对应桌面客户端一键写入或复制配置（同时支持勾选安装 **强安检 Hook `zloft-ssh-guard`**）：
   - **Codex 桌面端**：写入用户级 `config.toml`（Windows 默认 `%USERPROFILE%\.codex\config.toml`）、`~/.agents/skills/zloft-ssh/SKILL.md`，以及可选的 `~/.codex/hooks.json` 强安检 Hook（写入后彻底退出含后台进程重开，并在 `/hooks` 信任）。
   - **Antigravity 桌面端**：写入 `~/.gemini/config/mcp_config.json`、`~/.gemini/config/skills/zloft-ssh/SKILL.md`，以及可选的 `~/.gemini/config/scripts/zloft_ssh_guard.py` + `~/.gemini/config/hooks.json` 强安检 Hook。
   - **WorkBuddy 桌面端**：写入或复制 `mcp.json`（默认 `~/.workbuddy/mcp.json`），重启后在「连接器管理」点「信任」；技能包通过弹窗定位/另存随包 `zloft-ssh.zip` 在 WorkBuddy「技能 → 添加技能 → 上传技能」导入。WorkBuddy 目前不支持本地 `PreToolUse` Hook。

## 手动配置参考

若需手动接入（如 Cursor、Claude Desktop 或已有复杂配置冲突），请使用绝对路径直接调用 `node` 与 ZLoft 安装包内置的 `resources/mcp-ssh-server/dist/index.js`（Windows 路径建议在 TOML/JSON 中统一使用正斜杠 `/` 避免转义错误，并补充 `SYSTEMROOT` 与 `COMSPEC`）：

### Codex（`config.toml`）

```toml
[mcp_servers.zloft-ssh]
command = "C:/Program Files/nodejs/node.exe"
args = ["C:/Users/<User>/AppData/Local/ZLoft/resources/mcp-ssh-server/dist/index.js"]

[mcp_servers.zloft-ssh.env]
ZLOFT_SERVER_HUB = "C:/Users/<User>/.zloft"
SYSTEMROOT = 'C:\Windows'
COMSPEC = 'C:\Windows\System32\cmd.exe'
```

### Antigravity / WorkBuddy / 通用 MCP 客户端（JSON）

```json
{
  "mcpServers": {
    "zloft-ssh": {
      "command": "/absolute/path/to/node",
      "args": ["/Applications/ZLoft.app/Contents/Resources/resources/mcp-ssh-server/dist/index.js"],
      "env": {
        "ZLOFT_SERVER_HUB": "/absolute/path/to/home/.zloft"
      }
    }
  }
}
```

## 工具列表与安全边界

- **6 个无状态工具**：`host_list`、`host_inspect`、`host_read`、`host_exec`、`host_job`、`host_transfer`。
- **数据目录解析**：按显式参数、`ZLOFT_SERVER_HUB`、默认 `~/.zloft`（Windows `%USERPROFILE%\.zloft`）、旧目录回退与 `ZLOFT_SPACE` 顺序解析。
- **密码簿只读解密**：密码簿由桌面端加密写入（AES-256-GCM），MCP 仅解密读取，绝不输出明文凭据。macOS 默认使用钥匙串，Windows 使用仅当前用户可访问 ACL 的 `.vault.key`；不要将 `ZLOFT_VAULT_KEY_HEX` 写入客户端配置或日志。
- **主机指纹校验**：`known_hosts` 保存 SSH 信任记录，优先使用 `strict` 预先核验指纹；`tofu` 首次连接写入指纹。连接池有效期由 `ZLOFT_SSH_POOL_TTL_MS` 控制。
- **权限与审批边界**：内置 `guard.ts` 仅拦截有限的高危毁灭性命令并做密钥脱敏，通用 `SKILL.md` 属于提示词软约束，**不能替代机械拦截与服务器最小权限账号**。强烈建议为 Codex / Antigravity 安装 `zloft-ssh-guard` PreToolUse 安检 Hook，详见 [SSH 安全安检 Hook 指南](../../docs/ssh-guard-hooks.md) 与 [下载与接入指引](../../docs/ai-assistant-guide.md)。

## 仅限维护者：源码测试

```bash
npm --prefix mcp/ssh-server ci
npm --prefix mcp/ssh-server test
```

独立验包命令：`node scripts/verify-bundle.mjs "<已安装的 ZLoft 目录或 ZLoft.app>"`（仅连接本地模拟回环 SSH，不触碰真实主机）。
