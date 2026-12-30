import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { confirm, environmentError } from './confirm.mjs'
import { fileError, localError, locations } from './local.mjs'
import { resolveHub, serverInfo } from './details.mjs'
import { preToolUseTrustIssue } from './trust.mjs'
import {
  audit,
  clean,
  evaluateSshTool,
  nonempty,
  record,
  writePendingScript,
} from './ssh-policy.mjs'

function notify() {
  if (process.platform !== 'darwin' || process.env.ZLOFT_GUARD_NO_NOTIFY === '1') return
  try {
    const child = spawn('/usr/bin/osascript', ['-e', 'display notification "已拒绝操作，请查看 Codex" with title "ZLoft SSH 安检"'],
      { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch { /* Notification delivery cannot affect the denial. */ }
}

function errorCode(err) {
  const raw = typeof err?.code === 'string' && err.code.trim()
    ? err.code.trim()
    : typeof err?.name === 'string' && err.name.trim()
      ? err.name.trim()
      : 'Error'
  return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(raw) ? raw : 'Error'
}

function deny(reason) {
  notify()
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'ZLoft SSH 安检已拒绝。请人工核实，勿绕过或自动重试。\n' + clean(reason).slice(0, 4000),
    },
  }
}

export function run(input, confirmer = confirm) {
  let event, dirs
  let auditFailed = false
  const entry = { tool: 'invalid' }
  const safeAudit = payload => {
    try {
      audit(dirs.logs, payload)
    } catch (err) {
      auditFailed = true
      throw err
    }
  }
  try {
    dirs = locations()
    event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input))
    if (!record(event)) throw Error('无效事件')
    if (event.hook_event_name === 'SessionStart' && !('tool_name' in event || 'tool_input' in event)) {
      const issue = preToolUseTrustIssue(dirs)
      const additionalContext = issue
        ? `⛔ ZLoft SSH 安全警告：检测到 PreToolUse 安检尚未受信任、已禁用或配置更新后尚未重新信任（状态：${issue}），当前远程变更拦截未生效！本会话严禁执行任何远程写操作、删除、文件上传或取消后台任务；仅可做只读排查，并先提醒用户运行 /hooks 重新信任 zloft-ssh-guard 的 PreToolUse 后新开会话。`
        : 'ZLoft SSH 安检提示：只读排查自动放行；写操作、删除、文件上传、取消后台任务会触发本地人工确认弹窗，用户确认后可执行。执行远程变更前请确保用户已明确目标与操作；若调用时未弹出确认框，请立即停止后续变更并提醒用户在 /hooks 中核实 PreToolUse 信任状态。'
      return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }
    }
    const { tool_name: name, tool_input: args, cwd = process.cwd() } = event
    if (event.hook_event_name !== 'PreToolUse' || !nonempty(name) || !record(args) || !nonempty(cwd)) throw Error('无效事件')
    entry.tool = name.slice(0, 160)
    const ssh = /^mcp__(?:zloft|znote)[_-]ssh__(.*)$/i.exec(name)
    if (ssh) {
      for (const key of ['host', 'action', 'direction', 'job_id']) {
        if (nonempty(args[key])) entry[key] = args[key].slice(0, 128)
      }
      const pendingPath = path.join(dirs.logs, 'last_pending_cmd.sh')
      const decision = evaluateSshTool(ssh[1], args, {
        resolveServer: host => serverInfo(host, resolveHub(dirs.root)),
        pendingPath,
        checkDownloadPath: localPath => fileError(localPath, true, cwd),
        checkUploadPath: null,
      })
      if (decision.kind === 'confirm') {
        if (decision.pendingContent) writePendingScript(dirs.logs, decision.pendingContent)
        // Verify the audit sink before showing a dialog, then record the final decision before allowing.
        safeAudit({ ...entry, decision: 'pending' })
        const outcome = environmentError() || confirmer(decision.reason)
        const confirmed = outcome === 'confirmed'
        safeAudit({
          ...entry,
          decision: confirmed ? 'allow_confirmed' : 'deny',
          ...(confirmed ? {} : {
            reason_code: ['hard_deny', 'noninteractive', 'user_rejected', 'timeout', 'dialog_error'].includes(outcome)
              ? outcome
              : 'dialog_error',
          }),
        })
        return confirmed ? {} : deny(`确认未通过（${outcome}）。\n${decision.reason}`)
      }
      if (decision.kind === 'deny') {
        safeAudit({ ...entry, decision: 'deny', reason_code: 'invalid_or_protected' })
        return deny(decision.reason)
      }
      safeAudit({ ...entry, decision: 'allow' })
      return {}
    }

    const reason = localError(name, args, cwd)
    if (reason) {
      safeAudit({ ...entry, decision: 'deny', reason_code: 'invalid_or_protected' })
      return deny(reason)
    }
    return {}
  } catch (err) {
    if (!auditFailed && dirs) {
      try {
        audit(dirs.logs, { ...entry, decision: 'deny', error: 'guard_error', error_code: errorCode(err) })
      } catch { /* still deny */ }
    }
    const reason = '事件、参数、路径、清单或审计日志异常，安全检查失败'
    if (event?.hook_event_name === 'SessionStart' && !event?.tool_name) return { continue: false, stopReason: reason }
    return deny(reason)
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) try {
  process.stdout.write(JSON.stringify(run(fs.readFileSync(0))) + '\n')
} catch {
  process.stderr.write('ZLoft 安检异常，拒绝执行\n')
  process.exitCode = 2
}
