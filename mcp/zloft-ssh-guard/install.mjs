import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { locations, shellTools, fileTools } from './local.mjs'
import {
  clearStaleTrustState, findOwnedPreToolUse, hookStateKey,
  label, ownedHook, readHookTrustState, writeStaleTrustState,
} from './trust.mjs'

const events = ['SessionStart', 'PreToolUse']
const matcher = `(?i)^(?:mcp__(?:zloft|znote)[_-]ssh__.*|(?:mcp__.+__)?(?:${shellTools}|${fileTools}))$`
const object = x => !!x && typeof x === 'object' && !Array.isArray(x)

export function commandFor(node, script, shell) {
  const args = [node, script]
  if (args.some(a => /[\r\n\0]/.test(a))) throw Error('路径包含控制字符')
  if (shell === 'cmd') {
    if (args.some(a => /["%!]/.test(a))) throw Error('cmd 路径不能包含双引号、% 或 !')
    return args.map(a => '"' + a + '"').join(' ')
  }
  if (shell === 'powershell') {
    // PowerShell also treats typographic single quotes as delimiters.
    if (args.some(a => /[\u2018-\u201b]/.test(a))) throw Error('请使用不含弯单引号的路径')
    return '& ' + args.map(a => "'" + a.replaceAll("'", "''") + "'").join(' ')
  }
  if (shell !== 'posix') throw Error('不支持的 shell')
  return args.map(a => "'" + a.replaceAll("'", "'\\''") + "'").join(' ')
}

export function merge(config, command, install) {
  if (!object(config) || ('hooks' in config && !object(config.hooks))) throw Error('无效 hooks.json')
  const next = structuredClone(config)
  if (install) next.hooks ??= {}
  for (const event of events) {
    const groups = next.hooks?.[event]
    if (groups === undefined && !install) continue
    if (groups !== undefined && !Array.isArray(groups)) throw Error('无效事件组 ' + event)
    const result = []
    for (const group of groups ?? []) {
      if (!object(group) || !Array.isArray(group.hooks) || !group.hooks.every(object)) throw Error('无效 hook 组')
      const hooks = group.hooks.filter(h => !ownedHook(h))
      if (hooks.length === group.hooks.length) result.push(group)
      else if (hooks.length) result.push({ ...group, hooks })
    }
    if (install) {
      const handler = { type: 'command', command, timeout: event === 'PreToolUse' ? 120 : 10, statusMessage: label, onFailure: 'block' }
      result.push({ ...(event === 'PreToolUse' ? { matcher } : {}), hooks: [handler] })
    }
    if (result.length || groups?.length === 0) next.hooks[event] = result
    else delete next.hooks[event]
  }
  return next
}

function read(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!st) return
  if (!st.isFile() || st.nlink !== 1) throw Error('拒绝替换链接或非普通文件')
  return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))
}

function main(argv) {
  const modes = argv.filter(a => ['--install', '--uninstall', '--status'].includes(a))
  if (modes.length !== 1 || argv.some(a => ![...modes, '--dry-run', '--shell=cmd'].includes(a))) {
    throw Error('node mcp/zloft-ssh-guard/install.mjs --install|--status|--uninstall [--dry-run] [--shell=cmd]')
  }
  const shell = argv.includes('--shell=cmd') ? 'cmd' : process.platform === 'win32' ? 'powershell' : 'posix'
  const dirs = locations()
  const file = path.join(dirs.root, 'hooks.json')
  const raw = read(file)
  const config = raw === undefined ? {} : JSON.parse(raw)
  const script = path.join(import.meta.dirname, 'guard.mjs')
  if (modes[0] === '--install') fs.accessSync(script, fs.constants.R_OK)
  const command = commandFor(process.execPath, script, shell)
  const uninstall = modes[0] === '--uninstall'
  const prevPre = findOwnedPreToolUse(config)
  const next = merge(config, command, !uninstall)
  const nextPre = findOwnedPreToolUse(next)
  const changed = !isDeepStrictEqual(next, config)
  const preChanged = !uninstall && !isDeepStrictEqual(prevPre, nextPre)
  const status = !changed && !uninstall ? 'installed' :
    isDeepStrictEqual(config, merge(config, command, false)) ? 'absent' : 'present'
  const write = modes[0] !== '--status' && !argv.includes('--dry-run') && changed
  let retrustRequired = false
  if (write) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const temp = file + '.' + randomUUID() + '.tmp'
    const text = (JSON.stringify(next, null, 2) + '\n').replaceAll('\n', raw?.includes('\r\n') ? '\r\n' : '\n')
    fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
    try {
      if (read(file) !== raw) throw Error('hooks.json 已被其他程序修改，请重试')
      fs.renameSync(temp, file)
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp)
    }
    if (uninstall) {
      clearStaleTrustState(dirs.logs)
    } else if (preChanged && nextPre) {
      const trust = readHookTrustState(dirs.root, file, nextPre.groupIndex, nextPre.hookIndex)
      if (trust.trustedHash) {
        writeStaleTrustState(dirs.logs, {
          key: hookStateKey(file, 'pre_tool_use', nextPre.groupIndex, nextPre.hookIndex),
          staleHash: trust.trustedHash,
        })
        retrustRequired = true
      } else {
        clearStaleTrustState(dirs.logs)
        retrustRequired = true
      }
    }
  }
  console.log(JSON.stringify({ file, command, status: write ? uninstall ? 'absent' : 'installed' : status,
    written: write, ...(argv.includes('--dry-run') ? { wouldChange: modes[0] !== '--status' && changed } : {}),
    ...(retrustRequired ? { retrustRequired: true } : {}),
    trust: retrustRequired
      ? 'PreToolUse 配置已更新，必须打开 Codex /hooks 重新信任 PreToolUse 并新开会话后安检才会生效'
      : '请在 Codex /hooks 中检查两项信任状态' }, null, 2))
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && path.relative(fs.realpathSync(process.argv[1]), import.meta.filename) === '') {
  try { main(process.argv.slice(2)) }
  catch (err) { console.error(err instanceof SyntaxError ? 'hooks.json 不是有效 JSON，未修改' : err.message); process.exitCode = 1 }
}
