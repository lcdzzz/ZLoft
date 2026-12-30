import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readonlyError } from './readonly.mjs'
import { execCard } from './details.mjs'

export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const nonempty = value => typeof value === 'string' && !!value.trim() && !value.includes('\0')
export const clean = text => String(text ?? '').replace(/[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '\uFFFD')

// Keep this small wire contract aligned with ssh-server/src/tools.ts. Reject new capabilities by default.
export const schemas = {
  host_list: ['env tag keyword', ''],
  host_inspect: ['host path include_remote max_depth max_entries', 'host'],
  host_read: ['host path mode start_line end_line tail_lines pattern context_lines max_bytes', 'host path'],
  host_exec: ['host command workdir timeout_sec max_bytes background', 'host command'],
  host_transfer: ['host direction local_path remote_path overwrite', 'host direction local_path remote_path'],
  host_job: ['action job_id host status stream offset_bytes tail_lines max_bytes', 'action'],
}

export function validateSshArgs(tool, args) {
  if (!Object.hasOwn(schemas, tool)) return '未知 SSH 工具'
  if (!record(args)) return '无效 SSH 参数对象'
  const [keys, required] = schemas[tool]
  for (const key of required.split(' ').filter(Boolean)) {
    if (!nonempty(args[key])) return '缺少有效参数 ' + key
  }
  const allowedKeys = keys.split(' ')
  for (const [key, value] of Object.entries(args)) {
    if (!allowedKeys.includes(key)) return '未知 SSH 参数'
    if (['overwrite', 'background', 'include_remote'].includes(key)) {
      if (typeof value !== 'boolean') return '无效布尔参数 ' + key
    } else if (/^(?:max_|offset_)|_lines?$|^timeout_sec$/.test(key)) {
      if (!Number.isSafeInteger(value) || value < 0) return '无效数值参数 ' + key
    } else if (typeof value !== 'string' || (key !== 'command' && /[\x00-\x1f]/.test(value))) {
      return '无效文本参数 ' + key
    }
  }
  if (args.mode !== undefined && !['range', 'tail', 'grep'].includes(args.mode)) return '未知读取模式'
  if (args.stream !== undefined && !['both', 'stdout', 'stderr'].includes(args.stream)) return '未知输出流'
  return null
}

/**
 * Pure policy evaluation for zloft-ssh MCP tools (no disk writes).
 * Returns { kind: 'allow' } | { kind: 'confirm', reason, pendingContent? } | { kind: 'deny', reason }.
 */
export function evaluateSshTool(tool, args, {
  resolveServer,
  pendingPath = 'last_pending_cmd.sh',
  checkDownloadPath,
  checkUploadPath = null,
}) {
  const error = validateSshArgs(tool, args)
  if (error) return { kind: 'deny', reason: error }

  const server = () => {
    try {
      const info = resolveServer(args.host.trim())
      if (info && typeof info.label === 'string' && info.label.trim()) return info
      return { label: `${args.host.trim()}（清单解析异常，按生产处理）` }
    } catch {
      return { label: `${args.host.trim()}（清单解析异常，按生产处理）` }
    }
  }

  switch (tool) {
    case 'host_list':
    case 'host_inspect':
    case 'host_read':
      return { kind: 'allow' }

    case 'host_job':
      if (args.action === 'list') return { kind: 'allow' }
      if (args.action === 'status' || args.action === 'output') {
        return nonempty(args.job_id) ? { kind: 'allow' } : { kind: 'deny', reason: '缺少 job_id' }
      }
      if (args.action === 'cancel') {
        if (!nonempty(args.job_id)) return { kind: 'deny', reason: '缺少 job_id' }
        const reason = `服务器：${args.host ? server().label : '任务关联的服务器'}\n工作目录：任务原工作目录\n拦截原因：取消后台任务\n操作白话：取消异步任务 ${args.job_id}，可能向远端进程发送 SIGTERM 并关闭通道`
        return { kind: 'confirm', reason }
      }
      return { kind: 'deny', reason: '未知 host_job 操作' }

    case 'host_transfer':
      if (args.direction === 'download') {
        const err = checkDownloadPath ? checkDownloadPath(args.local_path) : null
        return err ? { kind: 'deny', reason: err } : { kind: 'allow' }
      }
      if (args.direction === 'upload') {
        if (checkUploadPath) {
          const err = checkUploadPath(args.local_path)
          if (err) return { kind: 'deny', reason: err }
        }
        const reason = [
          `服务器：${server().label}`,
          '工作目录：远端默认目录',
          '拦截原因：上传文件',
          `操作白话：上传本地文件（${args.overwrite ? '可能覆盖已有远端文件' : '未开启覆盖'}）`,
          `本地：${args.local_path}`,
          `远端：${args.remote_path}`,
        ].join('\n')
        return { kind: 'confirm', reason }
      }
      return { kind: 'deny', reason: '未知文件传输方向' }

    case 'host_exec': {
      const reason = readonlyError(args.command)
      if (!reason) return { kind: 'allow' }
      const card = execCard(args, server(), reason, pendingPath)
      return { kind: 'confirm', reason: card.preview, pendingContent: card.pending }
    }

    default:
      return { kind: 'deny', reason: '未知 SSH 工具' }
  }
}

function checkAncestorSymlinks(targetDir, { platform = process.platform, home = os.homedir() } = {}) {
  const abs = path.resolve(targetDir)
  // On macOS, /tmp, /var, /etc are system root aliases to /private/*. Skip only those root symlinks.
  const normAbs = abs.replaceAll('\\', '/')
  let startPrefix = path.parse(abs).root
  if (platform === 'darwin') {
    for (const sysAlias of ['/var/', '/tmp/', '/etc/']) {
      if (normAbs.startsWith(sysAlias) || normAbs === sysAlias.slice(0, -1)) {
        startPrefix = sysAlias.slice(0, -1)
        break
      }
    }
  }
  // If targetDir lies inside home and home itself is already canonical, still check every component under home.
  let anchor = startPrefix
  try {
    const absHome = path.resolve(home)
    const relFromHome = path.relative(absHome, abs)
    if (relFromHome && !relFromHome.startsWith('..') && !path.isAbsolute(relFromHome)) {
      anchor = absHome
    }
  } catch { /* fall back to startPrefix */ }

  const rel = path.relative(anchor, abs)
  const parts = rel ? rel.split(path.sep).filter(Boolean) : []
  let cursor = anchor
  // Validate anchor itself unless it is a macOS system root alias.
  if (anchor !== startPrefix) {
    const anchorStat = fs.lstatSync(anchor, { throwIfNoEntry: false })
    if (anchorStat && (anchorStat.isSymbolicLink() || !anchorStat.isDirectory())) {
      throw Error('不允许日志锚点目录为符号链接或非目录')
    }
  }
  for (const part of parts) {
    cursor = path.join(cursor, part)
    const st = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (!st) break
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw Error('不允许日志目录或其祖先路径包含符号链接')
    }
  }
  return { anchor, parts }
}

export function prepareLogs(logs, options = {}) {
  const { anchor, parts } = checkAncestorSymlinks(logs, options)
  const existing = fs.lstatSync(logs, { throwIfNoEntry: false })
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw Error('不允许日志目录为符号链接或非目录')
    }
    return
  }
  fs.mkdirSync(logs, { recursive: true, mode: 0o700 })
  let cursor = anchor
  for (const part of parts) {
    cursor = path.join(cursor, part)
    const st = fs.lstatSync(cursor)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw Error('不允许日志目录链路包含符号链接')
    }
  }
}

export function writePendingScript(logs, content) {
  prepareLogs(logs)
  const pendingPath = path.join(logs, 'last_pending_cmd.sh')
  const existing = fs.lstatSync(pendingPath, { bigint: true, throwIfNoEntry: false })
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1n)) {
    throw Error('挂起脚本文件不安全')
  }
  const temp = path.join(logs, randomUUID() + '.tmp')
  fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
  try {
    fs.renameSync(temp, pendingPath)
  } catch (err) {
    try { fs.unlinkSync(temp) } catch { /* ignore */ }
    throw err
  }
  return pendingPath
}

const AUDIT_FIELDS = ['tool', 'host', 'action', 'direction', 'job_id', 'decision', 'reason_code', 'error', 'error_code']

function sanitizeAuditEntry(entry) {
  const payload = { time: new Date().toISOString() }
  if (record(entry)) {
    for (const key of AUDIT_FIELDS) {
      if (typeof entry[key] === 'string' && entry[key]) {
        payload[key] = clean(entry[key]).slice(0, 160)
      }
    }
  }
  return payload
}

/**
 * Append one sanitized JSONL audit record with pre-open lstat, post-open BigInt fstat,
 * O_APPEND on both exclusive-create and append paths, and strict short-write rejection.
 */
export function audit(logs, entry, { writeSync = fs.writeSync } = {}) {
  prepareLogs(logs)
  const file = path.join(logs, 'zloft_ssh_guard.log')
  const buf = Buffer.from(JSON.stringify(sanitizeAuditEntry(entry)) + '\n', 'utf8')
  const noFollow = fs.constants.O_NOFOLLOW || 0
  const nonBlock = fs.constants.O_NONBLOCK || 0

  for (let attempt = 0; attempt < 2; attempt++) {
    const preStat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (preStat && (!preStat.isFile() || preStat.isSymbolicLink() || preStat.nlink !== 1n)) {
      throw Error('日志文件不安全')
    }
    let fd
    try {
      const flags = preStat
        ? (fs.constants.O_APPEND | fs.constants.O_WRONLY | noFollow | nonBlock)
        : (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | noFollow | nonBlock)
      fd = fs.openSync(file, flags, 0o600)
    } catch (err) {
      if (!preStat && err?.code === 'EEXIST' && attempt === 0) continue
      throw err
    }
    try {
      const postStat = fs.fstatSync(fd, { bigint: true })
      if (!postStat.isFile() || postStat.nlink !== 1n) throw Error('日志文件不安全')
      if (preStat && (preStat.dev !== postStat.dev || preStat.ino !== postStat.ino)) {
        throw Error('日志文件身份在打开过程中发生变化')
      }
      const written = writeSync(fd, buf, 0, buf.length)
      if (written !== buf.length) throw Error('审计日志写入不完整')
      return
    } finally {
      fs.closeSync(fd)
    }
  }
  throw Error('无法安全打开审计日志')
}
