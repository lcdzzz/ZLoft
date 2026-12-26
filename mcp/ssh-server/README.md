# zloft-ssh 0.2.0

本地 stdio 服务。需要 Node.js 22.15+。在项目根目录运行 `npm --prefix mcp/ssh-server ci && npm --prefix mcp/ssh-server test`。构建后的桌面包还提供独立生产依赖，连接测试使用本机 Node.js。

在客户端配置中注册以下服务，将示例绝对路径替换成实际路径。迁移时等双名称 Hook 生效和数据校验完成后再切换客户端。

```json
{
  "mcpServers": {
    "zloft-ssh": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/zloft/mcp/ssh-server/dist/index.js"],
      "env": { "ZLOFT_SERVER_HUB": "/absolute/path/to/home/.zloft" }
    }
  }
}
```

- 根目录按显式参数、`ZLOFT_SERVER_HUB`、默认中心、旧中心、`ZLOFT_SPACE` 顺序解析。新变量空白时回退旧前缀。旧中心仅供读取，迁移未完成时禁止写入。
- `host_list`、`host_inspect`、`host_read`、`host_exec`、`host_job`、`host_transfer` 分别提供清单、检查、读取、执行、任务与文件传输。执行和上传前确认目标、影响范围和授权。服务退出前先检查后台任务。
- 密码簿由桌面端写入。MCP 只解密读取，密钥不可用或认证失败直接报错。默认使用 macOS 钥匙串，可通过 `ZLOFT_VAULT_KEY_BACKEND=file` 指定密钥文件。不要把 `ZLOFT_VAULT_KEY_HEX` 写入客户端配置或日志。
- `known_hosts` 保存 SSH 信任记录。优先使用 strict 并预先核验主机指纹。TOFU 首次连接会写入指纹，旧中心只读期间无法新增。连接池有效期由 `ZLOFT_SSH_POOL_TTL_MS` 控制。
- 内置 guard 仅检查执行命令中的危险模式。Antigravity Hook 负责客户端审批与审计，Codex 使用自身工具策略。请单独配置上传、取消任务、敏感路径的审批。
- 桌面探测入口可通过 `ZLOFT_SSH_MCP_ENTRY` 显式指定可信文件。独立验收运行 `node scripts/verify-bundle.mjs`，仅连接模拟的回环服务器。

