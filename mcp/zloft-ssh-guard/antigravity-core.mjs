import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import tty from 'node:tty'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { serverInfo } from './details.mjs'
import {
  audit as defaultAudit,
  clean,
  evaluateSshTool,
  nonempty,
  record,
  writePendingScript as defaultWritePending,
} from './ssh-policy.mjs'
import {
  buildAntigravityContext,
  checkAntigravityPath,
} from './antigravity-context.mjs'

const SKIP_PERMS_FLAG_RE = /(?:^|\s)--dangerously[-_]skip[-_]permissions(?:=(\S+))?(?=\s|$)/g
const GUARDED_LAZY_SERVER_RE = /^(zloft|znote)[_-]ssh$/i
const GUARDED_EAGER_TOOL_RE = /^mcp__?(zloft|znote)[_-]ssh__?(.+)$/i
const MAX_PS_DEPTH = 12
const PS_TOTAL_BUDGET_MS = 400
const PS_SINGLE_CAP_MS = 150

function hasOrcaSessionSignal(hookData) {
  if (!record(hookData)) return false
  for (const key of ['transcriptPath', 'artifactDirectoryPath']) {
    const value = String(hookData[key] || '').replaceAll('\\', '/')
    if (value.includes('/orca/agy-sessions/')) return true
  }
  return false
}

export function parsePsProcessLine(rawOut) {
  const out = String(rawOut ?? '').trim()
  if (!out) return { ok: false, source: 'ps-empty' }
  const match = /^(\d+)\s+(.+)$/s.exec(out)
  if (!match) return { ok: false, source: 'ps-malformed' }
  const ppid = Number.parseInt(match[1], 10)
  const cmdArgs = match[2].trim()
  if (!cmdArgs) return { ok: false, source: 'ps-empty-args' }
  const skipMatches = [...cmdArgs.matchAll(SKIP_PERMS_FLAG_RE)]
  let skipPermissions = false
  if (skipMatches.length > 0) {
    const lastVal = skipMatches.at(-1)[1]
    if (lastVal === undefined || !['false', '0', 'no'].includes(lastVal.trim().toLowerCase())) {
      skipPermissions = true
    }
  }
  return { ok: true, ppid, cmdArgs, skipPermissions }
}

function defaultProbeProcessTree({ budgetMs = PS_TOTAL_BUDGET_MS } = {}) {
  const deadlineNs = process.hrtime.bigint() + BigInt(budgetMs) * 1_000_000n
  let pid = process.ppid
  const seen = new Set()

  for (let depth = 0; depth < MAX_PS_DEPTH; depth++) {
    if (!Number.isInteger(pid) || pid <= 1) {
      return { mode: 'normal', source: 'process-tree' }
    }
    if (seen.has(pid)) {
      return { mode: 'unknown', source: 'process-cycle' }
    }
    seen.add(pid)

    const remainingNs = deadlineNs - process.hrtime.bigint()
    const remainingMs = Number(remainingNs / 1_000_000n)
    if (remainingMs <= 0) {
      return { mode: 'unknown', source: 'process-budget-exhausted' }
    }
    const timeout = Math.max(1, Math.min(PS_SINGLE_CAP_MS, remainingMs))

    let out
    try {
      out = execFileSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout,
      })
    } catch {
      return { mode: 'unknown', source: 'ps-unavailable' }
    }
    const parsed = parsePsProcessLine(out)
    if (!parsed.ok) {
      return { mode: 'unknown', source: parsed.source }
    }
    if (parsed.skipPermissions) {
      return { mode: 'hard_deny', source: '--dangerously-skip-permissions' }
    }
    if (!Number.isInteger(parsed.ppid) || parsed.ppid === pid) {
      return { mode: 'unknown', source: 'process-cycle' }
    }
    pid = parsed.ppid
  }

  return { mode: 'unknown', source: 'process-depth-limit' }
}

/**
 * Three-state auto-approval mode detection:
 *   hard_deny | normal | unknown
 */
export function detectSkipPermissionsMode(hookData, {
  env = process.env,
  platform = process.platform,
  probeProcessTree = defaultProbeProcessTree,
} = {}) {
  if (env.ZLOFT_GUARD_HARD_DENY === '1') {
    return { mode: 'hard_deny', source: 'ZLOFT_GUARD_HARD_DENY=1' }
  }

  if (platform === 'win32') {
    if (hasOrcaSessionSignal(hookData)) {
      return { mode: 'hard_deny', source: 'orca-session-fallback' }
    }
    return { mode: 'unknown', source: 'win32-no-ps' }
  }

  const probe = probeProcessTree({ budgetMs: PS_TOTAL_BUDGET_MS })
  if (probe?.mode === 'hard_deny') return probe
  if (probe?.mode === 'normal') return probe

  if (hasOrcaSessionSignal(hookData)) {
    return { mode: 'hard_deny', source: 'orca-session-fallback' }
  }
  return { mode: 'unknown', source: probe?.source || 'process-check-unavailable' }
}

export function parseMcpToolCall(toolName, rawArgs) {
  if (toolName === 'call_mcp_tool') {
    if (!record(rawArgs)) return { matched: true, error: 'call_mcp_tool 参数格式异常' }
    const rawServer = String(rawArgs.ServerName || '').trim()
    const m = GUARDED_LAZY_SERVER_RE.exec(rawServer)
    if (!m) return { matched: false }
    const serverName = `${m[1].toLowerCase()}-ssh`
    const mcpTool = String(rawArgs.ToolName || '').trim()
    if (!mcpTool) return { matched: true, serverName, mcpTool: '', error: `${serverName} 缺少 ToolName` }

    const rawArguments = rawArgs.Arguments
    if (rawArguments === null || rawArguments === undefined) {
      return { matched: true, serverName, mcpTool, toolArgs: {} }
    }
    if (record(rawArguments)) {
      return { matched: true, serverName, mcpTool, toolArgs: rawArguments }
    }
    if (typeof rawArguments === 'string') {
      try {
        const parsed = JSON.parse(rawArguments)
        if (!record(parsed)) {
          return { matched: true, serverName, mcpTool, error: `${serverName} 工具 ${mcpTool} 参数必须是 JSON 对象` }
        }
        return { matched: true, serverName, mcpTool, toolArgs: parsed }
      } catch {
        return { matched: true, serverName, mcpTool, error: `${serverName} 工具 ${mcpTool} 参数 JSON 无法解析` }
      }
    }
    return { matched: true, serverName, mcpTool, error: `${serverName} 工具 ${mcpTool} 参数类型异常` }
  }

  const eager = GUARDED_EAGER_TOOL_RE.exec(toolName)
  if (!eager) return { matched: false }

  const serverName = `${eager[1].toLowerCase()}-ssh`
  const mcpTool = eager[2].trim()
  if (rawArgs === null || rawArgs === undefined) {
    return { matched: true, serverName, mcpTool, toolArgs: {} }
  }
  if (record(rawArgs)) {
    return { matched: true, serverName, mcpTool, toolArgs: rawArgs }
  }
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs)
      if (!record(parsed)) {
        return { matched: true, serverName, mcpTool, error: `${serverName} 工具 ${mcpTool} 参数必须是 JSON 对象` }
      }
      return { matched: true, serverName, mcpTool, toolArgs: parsed }
    } catch {
      return { matched: true, serverName, mcpTool, error: `${serverName} 工具 ${mcpTool} 参数 JSON 无法解析` }
    }
  }
  return { matched: true, serverName, mcpTool, error: `${serverName} 工具 ${mcpTool} 参数类型异常` }
}

function defaultNotify(reason, title, env, platform) {
  if (platform !== 'darwin') return
  if (env.ZLOFT_GUARD_NO_NOTIFY === '1' || env.ZNOTE_GUARD_NO_NOTIFY === '1') return
  try {
    const lines = String(reason || '').split('\n').map(s => s.trim()).filter(Boolean)
    const body = (lines.slice(0, 2).join(' ') || '检测到高危远程操作，请人工确认').slice(0, 160)
    const child = spawn(
      '/usr/bin/osascript',
      [
        '-e',
        'on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run',
        '--',
        body,
        title,
      ],
      { detached: true, stdio: 'ignore' },
    )
    child.on('error', () => {})
    child.unref()
  } catch {
    // Notification delivery cannot fail the guard decision.
  }
}

function buildSessionStartPayload(modeInfo) {
  const isHardDeny = modeInfo.mode === 'hard_deny'
  const badge = isHardDeny
    ? '🛡️ **zloft-ssh 远程安检已开启（硬拦截模式）**：检测到当前会话处于自动批准或硬拦截模式，仅放行只读排查，写操作/上传/重启/敏感文件访问将直接硬拒绝（`deny`）（审计日志：`~/.gemini/config/logs/zloft_ssh_guard.log`）'
    : '🛡️ **zloft-ssh 远程安检已开启**：只读排查自动放行，写操作/上传/重启强制人工确认，密码簿与受保护配置访问硬拒绝（`deny`）（审计日志：`~/.gemini/config/logs/zloft_ssh_guard.log`）'
  const modelContext = isHardDeny
    ? '⛔ zloft-ssh-guard PreToolUse 安检 Hook 处于硬拦截模式（检测到自动批准或 ZLOFT_GUARD_HARD_DENY=1）：严禁执行远程变更、上传或取消任务（将被本机 Hook 直接硬拒绝 deny），仅可只读排查。'
    : '🛡️ zloft-ssh-guard PreToolUse 安检 Hook 已开启（Antigravity）：只读排查自动放行，远程写操作/上传/重启/取消任务将由本机 Hook 强制触发人工审批（force_ask），列出目标与命令后可直接发起调用，无需重复纯文字软确认；密码簿与受保护配置硬拒绝。'
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: modelContext,
          metadata: {
            user_markdown: badge,
          },
        },
      },
    ],
  }
}

/**
 * Pure in-memory self-test: deterministic virtual context, zero real-config dependency,
 * zero disk writes, zero audit logs, zero network calls.
 */
export function runSelfTest({ platform = process.platform } = {}) {
  try {
    const noopAudit = () => {}
    const noopPending = () => {}
    const noopNotify = () => {}
    const virtualHome = platform === 'win32' ? 'C:\\zloft-self-test-home' : '/zloft-self-test-home'
    const virtualEnv = {
      GEMINI_CONFIG_DIR: platform === 'win32'
        ? 'C:\\zloft-self-test-home\\.gemini\\config'
        : '/zloft-self-test-home/.gemini/config',
      ZLOFT_SERVER_HUB: platform === 'win32'
        ? 'C:\\zloft-self-test-home\\.zloft'
        : '/zloft-self-test-home/.zloft',
      ZLOFT_GUARD_NO_NOTIFY: '1',
      ZLOFT_GUARD_HARD_DENY: '0',
    }

    const allowRes = runCore(
      Buffer.from(JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'zloft-ssh', ToolName: 'host_list', Arguments: {} },
        },
      }), 'utf8'),
      {
        argv: [],
        env: virtualEnv,
        platform,
        home: virtualHome,
        skipDiskConfigDiscovery: true,
        probeProcessTree: () => ({ mode: 'normal', source: 'self-test' }),
        writeAudit: noopAudit,
        writePending: noopPending,
        notifyFn: noopNotify,
      },
    )

    const sampleSecret = platform === 'win32'
      ? 'C:\\zloft-self-test-home\\.zloft\\password-book.local.json'
      : '/zloft-self-test-home/.zloft/password-book.local.json'
    const denyRes = runCore(
      Buffer.from(JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: {
          name: 'read_file',
          args: { Path: sampleSecret },
        },
      }), 'utf8'),
      {
        argv: [],
        env: virtualEnv,
        platform,
        home: virtualHome,
        skipDiskConfigDiscovery: true,
        probeProcessTree: () => ({ mode: 'normal', source: 'self-test' }),
        writeAudit: noopAudit,
        writePending: noopPending,
        notifyFn: noopNotify,
      },
    )

    if (allowRes.exitCode !== 0 || allowRes.payload?.decision !== 'allow') {
      return {
        exitCode: 1,
        payload: { ok: false, protocol: 'zloft-ssh-guard', version: 1, error: 'self-test allow assertion failed' },
      }
    }
    if (
      denyRes.exitCode !== 0 ||
      denyRes.payload?.decision !== 'deny' ||
      !/密码簿/.test(String(denyRes.payload?.reason || ''))
    ) {
      return {
        exitCode: 1,
        payload: { ok: false, protocol: 'zloft-ssh-guard', version: 1, error: 'self-test secret-deny assertion failed' },
      }
    }

    return {
      exitCode: 0,
      payload: { ok: true, protocol: 'zloft-ssh-guard', version: 1 },
    }
  } catch (err) {
    return {
      exitCode: 1,
      payload: {
        ok: false,
        protocol: 'zloft-ssh-guard',
        version: 1,
        error: clean(err?.message || 'self-test error').slice(0, 200),
      },
    }
  }
}

export function runCore(rawInput, {
  argv = [],
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  guardDir,
  skipDiskConfigDiscovery = false,
  probeProcessTree = defaultProbeProcessTree,
  writeAudit = defaultAudit,
  writePending = defaultWritePending,
  notifyFn = defaultNotify,
} = {}) {
  if (argv.includes('--self-test')) {
    return runSelfTest({ platform })
  }

  const isSessionStartArg = argv.includes('--session-start')
  let event = {}
  let parseError = false

  try {
    const text = rawInput && rawInput.length > 0
      ? new TextDecoder('utf-8', { fatal: true }).decode(rawInput)
      : ''
    if (text.trim()) {
      const parsed = JSON.parse(text)
      if (!record(parsed)) parseError = true
      else event = parsed
    }
  } catch {
    parseError = true
  }

  if (isSessionStartArg || (!parseError && event.hookEventName === 'SessionStart')) {
    const modeInfo = detectSkipPermissionsMode(event, { env, platform, probeProcessTree })
    return { exitCode: 0, payload: buildSessionStartPayload(modeInfo) }
  }

  let auditFailed = false
  let dirs = null
  const auditEntry = { tool: 'invalid' }

  const safeAudit = entry => {
    if (!dirs) return
    try {
      writeAudit(dirs.logsDir, entry)
    } catch (err) {
      auditFailed = true
      throw err
    }
  }

  const buildDeny = (reason, { shouldAudit = false, reasonCode = 'denied', notifyTitle = 'ZLoft SSH 安检已拦截' } = {}) => {
    const cleanedReason = clean(reason).slice(0, 4000)
    if (shouldAudit && !auditFailed) {
      try {
        safeAudit({ ...auditEntry, decision: 'deny', reason_code: reasonCode })
      } catch {
        // Already failed audit; do not retry, still return deny.
      }
    }
    notifyFn(cleanedReason, notifyTitle, env, platform)
    return {
      exitCode: 0,
      payload: {
        decision: 'deny',
        reason: cleanedReason,
      },
    }
  }

  if (parseError) {
    return buildDeny('ZLoft SSH 安检拒绝：事件 JSON 无法解析，已按安全策略拒绝执行。', {
      shouldAudit: false,
      reasonCode: 'invalid_event',
    })
  }

  try {
    const ctx = buildAntigravityContext({ event, env, home, platform, guardDir, skipDiskConfigDiscovery })
    dirs = ctx.dirs

    const toolCall = record(event.toolCall) ? event.toolCall : null
    const toolName = typeof toolCall?.name === 'string' ? toolCall.name : ''
    const args = toolCall?.args

    if (!toolName) {
      return buildDeny('ZLoft SSH 安检拒绝：事件缺少有效 toolCall.name。', {
        shouldAudit: true,
        reasonCode: 'invalid_event',
      })
    }

    // 1. File tools: read_file / write_file / edit_file
    if (toolName === 'read_file' || toolName === 'write_file' || toolName === 'edit_file') {
      auditEntry.tool = toolName
      if (!record(args)) {
        return buildDeny(`ZLoft SSH 安检拒绝：${toolName} 参数格式异常。`, {
          shouldAudit: true,
          reasonCode: 'invalid_args',
        })
      }
      const hasUpper = Object.hasOwn(args, 'Path')
      const hasLower = Object.hasOwn(args, 'path')
      if (hasUpper && hasLower && args.Path !== args.path) {
        return buildDeny(`ZLoft SSH 安检拒绝：${toolName} 同时包含冲突的 Path 与 path 字段。`, {
          shouldAudit: true,
          reasonCode: 'invalid_args',
        })
      }
      const rawPath = hasUpper ? args.Path : args.path
      if (typeof rawPath !== 'string' || rawPath.length === 0) {
        return buildDeny(`ZLoft SSH 安检拒绝：${toolName} 缺少有效 Path 参数。`, {
          shouldAudit: true,
          reasonCode: 'invalid_args',
        })
      }
      const res = checkAntigravityPath(rawPath, {
        mode: toolName === 'read_file' ? 'read' : 'write',
        event,
        ctx,
      })
      if (res.decision === 'deny') {
        return buildDeny(`ZLoft SSH 安检已硬拒绝：${res.reason}`, {
          shouldAudit: true,
          reasonCode: 'protected_path',
        })
      }
      return { exitCode: 0, payload: { decision: 'allow' } }
    }

    // 2. MCP tools (Lazy call_mcp_tool & Eager mcp_<server>_<tool>)
    const parsedMcp = parseMcpToolCall(toolName, args)
    if (!parsedMcp.matched) {
      return { exitCode: 0, payload: { decision: 'allow' } }
    }

    auditEntry.tool = `${parsedMcp.serverName || 'zloft-ssh'}:${parsedMcp.mcpTool || 'unknown'}`.slice(0, 160)
    if (parsedMcp.error) {
      return buildDeny(`ZLoft SSH 安检已拒绝：${parsedMcp.error}`, {
        shouldAudit: true,
        reasonCode: 'invalid_args',
      })
    }

    const { serverName, mcpTool, toolArgs } = parsedMcp
    for (const key of ['host', 'action', 'direction', 'job_id']) {
      if (nonempty(toolArgs[key])) auditEntry[key] = toolArgs[key].slice(0, 128)
    }

    const pendingPath = path.join(dirs.logsDir, 'last_pending_cmd.sh')
    const displayHubResult = ctx.resolveDisplayHub(serverName)
    const resolveServer = host => {
      if (displayHubResult.ambiguous) {
        return { label: `${host}（⚠️ 检测到全局与多工作区存在多个不同 Hub 配置，目标存在歧义，按生产处理）` }
      }
      return serverInfo(host, displayHubResult.hub)
    }

    const checkDownloadPath = localPath => {
      const check = checkAntigravityPath(localPath, {
        mode: 'transfer_download',
        event,
        ctx,
        serverName,
      })
      return check.decision === 'deny' ? check.reason : null
    }

    const checkUploadPath = localPath => {
      const check = checkAntigravityPath(localPath, {
        mode: 'transfer_upload',
        event,
        ctx,
        serverName,
      })
      return check.decision === 'deny' ? check.reason : null
    }

    const decision = evaluateSshTool(mcpTool, toolArgs, {
      resolveServer,
      pendingPath,
      checkDownloadPath,
      checkUploadPath,
    })

    if (decision.kind === 'allow') {
      safeAudit({ ...auditEntry, decision: 'allow' })
      return { exitCode: 0, payload: { decision: 'allow' } }
    }

    if (decision.kind === 'deny') {
      return buildDeny(`ZLoft SSH 安检已硬拒绝：${decision.reason}`, {
        shouldAudit: true,
        reasonCode: 'invalid_or_protected',
      })
    }

    // decision.kind === 'confirm'
    const modeInfo = detectSkipPermissionsMode(event, { env, platform, probeProcessTree })
    if (modeInfo.mode === 'hard_deny') {
      // Do NOT write sensitive last_pending_cmd.sh on hard_deny.
      const hardReason = [
        `⛔ 已硬拦截（检测到 ${modeInfo.source}，force_ask 会被自动放行，已升级为 deny）`,
        decision.reason,
        '👉 请勿绕过安检；如需执行该操作，请切换到带人工确认的模式（非 --dangerously-skip-permissions）。',
      ].join('\n')
      return buildDeny(hardReason, {
        shouldAudit: true,
        reasonCode: 'hard_deny',
        notifyTitle: 'ZLoft SSH 安检已硬拦截',
      })
    }

    // Normal or unknown (e.g. Windows without ps): write pending script (for host_exec), audit, then force_ask.
    if (decision.pendingContent) {
      writePending(dirs.logsDir, decision.pendingContent)
    }
    safeAudit({ ...auditEntry, decision: 'force_ask' })
    const cleanedReason = clean(decision.reason).slice(0, 4000)
    notifyFn(cleanedReason, 'ZLoft SSH 安检拦截', env, platform)
    return {
      exitCode: 0,
      payload: {
        decision: 'force_ask',
        reason: cleanedReason,
      },
    }
  } catch {
    if (!auditFailed && dirs) {
      try {
        safeAudit({ ...auditEntry, decision: 'deny', error: 'guard_error' })
      } catch {
        // Do not retry failed audit.
      }
    }
    const reason = 'ZLoft SSH 安检异常（路径、参数、清单或审计日志校验失败），已按安全策略拒绝执行。'
    notifyFn(reason, 'ZLoft SSH 安检异常拒绝', env, platform)
    return {
      exitCode: 0,
      payload: {
        decision: 'deny',
        reason,
      },
    }
  }
}

function writeAllSync(fd, buf) {
  let offset = 0
  let retries = 0
  const deadlineNs = process.hrtime.bigint() + 200_000_000n
  while (offset < buf.length) {
    try {
      const n = fs.writeSync(fd, buf, offset, buf.length - offset)
      if (n <= 0) {
        if (++retries > 20 || process.hrtime.bigint() > deadlineNs) throw Error('stdout 写入停滞')
        continue
      }
      offset += n
    } catch (err) {
      if ((err?.code === 'EAGAIN' || err?.code === 'EINTR') && ++retries <= 20 && process.hrtime.bigint() <= deadlineNs) {
        continue
      }
      throw err
    }
  }
}

async function readStdinAll(maxBytes = 2 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw Error('stdin payload exceeds limit')
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total)
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  const cliArgv = process.argv.slice(2)
  let rawInput = Buffer.alloc(0)
  if (!cliArgv.includes('--self-test') && !tty.isatty(0)) {
    try {
      rawInput = await readStdinAll()
    } catch {
      rawInput = Buffer.alloc(0)
    }
  }
  const result = runCore(rawInput, { argv: cliArgv })
  writeAllSync(1, Buffer.from(JSON.stringify(result.payload) + '\n', 'utf8'))
  process.exitCode = result.exitCode
}
