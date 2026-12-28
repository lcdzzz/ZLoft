import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { confirm, environmentError } from './confirm.mjs'
import { readonlyError } from './readonly.mjs'
import { fileError, localError, locations } from './local.mjs'
import { execCard, resolveHub, serverInfo } from './details.mjs'
import { preToolUseTrustIssue } from './trust.mjs'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && !!value.trim() && !value.includes('\0')
const clean = text => text.replace(/[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '�')

// Keep this small wire contract aligned with ssh-server/src/tools.ts. Reject new capabilities by default.
const schemas = {
  host_list: ['env tag keyword', ''],
  host_inspect: ['host path include_remote max_depth max_entries', 'host'],
  host_read: ['host path mode start_line end_line tail_lines pattern context_lines max_bytes', 'host path'],
  host_exec: ['host command workdir timeout_sec max_bytes background', 'host command'],
  host_transfer: ['host direction local_path remote_path overwrite', 'host direction local_path remote_path'],
  host_job: ['action job_id host status stream offset_bytes tail_lines max_bytes', 'action'],
}
function validate(tool, args) {
  if (!Object.hasOwn(schemas, tool)) return '未知 SSH 工具'
  const [keys, required] = schemas[tool]
  for (const key of required.split(' ').filter(Boolean)) if (!nonempty(args[key])) return '缺少有效参数 ' + key
  for (const [key, value] of Object.entries(args)) {
    if (!keys.split(' ').includes(key)) return '未知 SSH 参数'
    if (['overwrite', 'background', 'include_remote'].includes(key)) {
      if (typeof value !== 'boolean') return '无效布尔参数 ' + key
    } else if (/^(?:max_|offset_)|_lines?$|^timeout_sec$/.test(key)) {
      if (!Number.isSafeInteger(value) || value < 0) return '无效数值参数 ' + key
    } else if (typeof value !== 'string' || (key !== 'command' && /[\x00-\x1f]/.test(value))) return '无效文本参数 ' + key
  }
  if (args.mode !== undefined && !['range', 'tail', 'grep'].includes(args.mode)) return '未知读取模式'
  if (args.stream !== undefined && !['both', 'stdout', 'stderr'].includes(args.stream)) return '未知输出流'
}

function sshError(tool, args, cwd, dirs) {
  const error = validate(tool, args)
  if (error) return error
  // Only used on paths already denied. Missing or malformed metadata must not
  // suppress the command preview or turn a refusal into an approval.
  const server = () => {
    try { return serverInfo(args.host.trim(), resolveHub(dirs.root)) }
    catch { return { label: args.host + '（清单解析异常，按生产处理）' } }
  }
  switch (tool) {
    case 'host_list': case 'host_inspect': case 'host_read': return
    case 'host_job':
      if (args.action === 'list') return
      if (args.action === 'cancel') return nonempty(args.job_id) ? `服务器：${args.host ? server().label : '任务关联的服务器'}\n工作目录：任务原工作目录\n拦截原因：取消后台任务\n操作白话：取消异步任务 ${args.job_id}，可能向远端进程发送 SIGTERM 并关闭通道` : '缺少 job_id'
      if (!['status', 'output'].includes(args.action)) return '未知 host_job 操作'
      return nonempty(args.job_id) ? null : '缺少 job_id'
    case 'host_transfer':
      if (args.direction === 'download') return fileError(args.local_path, true, cwd)
      if (args.direction !== 'upload') return '未知文件传输方向'
      return [`服务器：${server().label}`, `工作目录：远端默认目录`, `拦截原因：上传文件`, `操作白话：上传本地文件（${args.overwrite ? '可能覆盖已有远端文件' : '未开启覆盖'}）`,
        `本地：${args.local_path}`, `远端：${args.remote_path}`].join('\n')
    case 'host_exec': {
      const reason = readonlyError(args.command)
      if (!reason) return
      const pendingPath = path.join(dirs.logs, 'last_pending_cmd.sh')
      const card = execCard(args, server(), reason, pendingPath)
      prepareLogs(dirs.logs)
      const temp = path.join(dirs.logs, randomUUID() + '.tmp')
      fs.writeFileSync(temp, card.pending, { flag: 'wx', mode: 0o600 })
      try { fs.renameSync(temp, pendingPath) }
      catch (err) { fs.unlinkSync(temp); throw err }
      return card.preview
    }
    default: return '未知 SSH 工具'
  }
}

function prepareLogs(logs) {
  fs.mkdirSync(logs, { recursive: true, mode: 0o700 })
  if (fs.lstatSync(logs).isSymbolicLink()) throw Error('不允许日志目录为符号链接')
}

function audit(logs, entry) {
  prepareLogs(logs)
  const file = path.join(logs, 'zloft_ssh_guard.log')
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('日志文件不安全')
  fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n',
    { mode: 0o600, flag: fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0) })
}

function notify() {
  if (process.platform !== 'darwin' || process.env.ZLOFT_GUARD_NO_NOTIFY === '1') return
  try {
    const child = spawn('/usr/bin/osascript', ['-e', 'display notification "已拒绝操作，请查看 Codex" with title "ZLoft SSH 安检"'],
      { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch { /* Notification delivery cannot affect the denial. */ }
}

function deny(reason) {
  notify()
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: 'ZLoft SSH 安检已拒绝。请人工核实，勿绕过或自动重试。\n' + clean(reason).slice(0, 4000) } }
}

export function run(input, confirmer = confirm) {
  let event, dirs
  const entry = { tool: 'invalid' }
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
      for (const key of ['host', 'action', 'direction', 'job_id']) if (nonempty(args[key])) entry[key] = args[key].slice(0, 128)
    }
    const reason = ssh ? sshError(ssh[1], args, cwd, dirs) : localError(name, args, cwd)
    const valid = ssh && !validate(ssh[1], args)
    const eligible = valid && reason && (ssh[1] === 'host_exec' ||
      (ssh[1] === 'host_transfer' && args.direction === 'upload') ||
      (ssh[1] === 'host_job' && args.action === 'cancel' && nonempty(args.job_id)))
    if (eligible) {
      // Verify the audit sink before showing a dialog, then record the final decision before allowing.
      audit(dirs.logs, { ...entry, decision: 'pending' })
      const outcome = environmentError() || confirmer(reason)
      const confirmed = outcome === 'confirmed'
      audit(dirs.logs, { ...entry, decision: confirmed ? 'allow_confirmed' : 'deny',
        ...(confirmed ? {} : { reason_code: ['hard_deny', 'noninteractive', 'user_rejected', 'timeout', 'dialog_error'].includes(outcome) ? outcome : 'dialog_error' }) })
      return confirmed ? {} : deny(`确认未通过（${outcome}）。\n${reason}`)
    }
    if (ssh || reason) audit(dirs.logs, { ...entry, decision: reason ? 'deny' : 'allow', ...(reason ? { reason_code: 'invalid_or_protected' } : {}) })
    return reason ? deny(reason) : {}
  } catch {
    try { audit(dirs.logs, { ...entry, decision: 'deny', error: 'guard_error' }) } catch { /* still deny */ }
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
