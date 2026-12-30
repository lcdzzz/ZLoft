import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'

export const HOOK_KEY = 'zloft-ssh-guard'
export const MATCHER = 'call_mcp_tool|mcp_.*|read_file|write_file|edit_file'
export const REQUIRED_AGY_MODULES = [
  'antigravity.mjs',
  'antigravity-core.mjs',
  'antigravity-context.mjs',
  'ssh-policy.mjs',
  'details.mjs',
  'local.mjs',
  'readonly.mjs',
]

const UNIX_PRE_FALLBACK_JSON = '{"decision":"deny","reason":"ZLoft SSH 安检启动失败（Node 或安检脚本不可用），已拒绝执行，请检查 ZLoft 安装。"}'
const UNIX_SESSION_FALLBACK_JSON = '{"injectSteps":[{"systemMessage":{"systemMessage":"","metadata":{"user_markdown":"⛔ **zloft-ssh 远程安检启动失败**：Node 或安检脚本不可用，请检查 ZLoft 安装并重新配置 Hook。"}}}]}'
const WIN_PRE_FALLBACK_JSON = '{"decision":"deny","reason":"ZLoft SSH guard failed to start. Please check ZLoft installation."}'
const WIN_SESSION_FALLBACK_JSON = '{"injectSteps":[{"systemMessage":{"systemMessage":"","metadata":{"user_markdown":"ZLoft SSH guard failed to start. Please check ZLoft installation."}}}]}'

const isObject = x => !!x && typeof x === 'object' && !Array.isArray(x)

/**
 * Lexical strict JSON parser that rejects duplicate decoded keys at every object level.
 */
export function parseStrictJson(rawText) {
  const s = rawText
  const len = s.length
  let i = 0

  const skipWs = () => {
    while (i < len && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++
  }

  const parseString = () => {
    if (s[i] !== '"') throw new SyntaxError('Expected string')
    const start = i
    i++
    while (i < len) {
      const ch = s[i]
      if (ch === '\\') {
        i += 2
        if (i > len) throw new SyntaxError('Unterminated escape')
        continue
      }
      if (ch === '"') {
        i++
        return JSON.parse(s.slice(start, i))
      }
      if (ch.charCodeAt(0) < 0x20) throw new SyntaxError('Unescaped control character in string')
      i++
    }
    throw new SyntaxError('Unterminated string')
  }

  const parseValue = () => {
    skipWs()
    if (i >= len) throw new SyntaxError('Unexpected end of JSON')
    const ch = s[i]
    if (ch === '{') return parseObject()
    if (ch === '[') return parseArray()
    if (ch === '"') return parseString()
    if (ch === 't' && s.startsWith('true', i)) { i += 4; return true }
    if (ch === 'f' && s.startsWith('false', i)) { i += 5; return false }
    if (ch === 'n' && s.startsWith('null', i)) { i += 4; return null }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(i))
    if (numMatch) {
      i += numMatch[0].length
      return Number(numMatch[0])
    }
    throw new SyntaxError(`Unexpected token at position ${i}`)
  }

  const parseArray = () => {
    i++ // '['
    const arr = []
    skipWs()
    if (s[i] === ']') { i++; return arr }
    while (true) {
      arr.push(parseValue())
      skipWs()
      if (s[i] === ',') { i++; continue }
      if (s[i] === ']') { i++; return arr }
      throw new SyntaxError(`Expected ',' or ']' at position ${i}`)
    }
  }

  const parseObject = () => {
    i++ // '{'
    const obj = {}
    const seen = new Set()
    skipWs()
    if (s[i] === '}') { i++; return obj }
    while (true) {
      skipWs()
      const key = parseString()
      if (seen.has(key)) throw new SyntaxError(`JSON 包含重复键: ${key}`)
      seen.add(key)
      skipWs()
      if (s[i] !== ':') throw new SyntaxError(`Expected ':' at position ${i}`)
      i++
      obj[key] = parseValue()
      skipWs()
      if (s[i] === ',') { i++; continue }
      if (s[i] === '}') { i++; return obj }
      throw new SyntaxError(`Expected ',' or '}' at position ${i}`)
    }
  }

  const result = parseValue()
  skipWs()
  if (i !== len) throw new SyntaxError(`Unexpected trailing content at position ${i}`)
  return result
}

export function antigravityPaths(env = process.env, home = os.homedir()) {
  const base = env.GEMINI_CONFIG_DIR?.trim()
    ? path.resolve(env.GEMINI_CONFIG_DIR.trim())
    : path.join(home, '.gemini', 'config')
  return {
    configDir: base,
    hooksFile: path.join(base, 'hooks.json'),
    logsDir: path.join(base, 'logs'),
  }
}

export function buildHookCommand(nodePath, scriptPath, sessionStart = false, platform = process.platform) {
  const nodeStr = String(nodePath || '').trim()
  const scriptStr = String(scriptPath || '').trim()
  if (!nodeStr || !scriptStr || /[\r\n\0]/.test(nodeStr) || /[\r\n\0]/.test(scriptStr)) {
    throw Error('Node 路径或脚本路径包含非法字符')
  }
  const suffix = sessionStart ? ' --session-start' : ''
  if (platform === 'win32') {
    if (/^\\\\[?.]\\/.test(nodeStr) || /^\\\\[?.]\\/.test(scriptStr) || /^(?:\\\\|\/\/)/.test(nodeStr) || /^(?:\\\\|\/\/)/.test(scriptStr)) {
      throw Error('Windows 不支持 UNC 或扩展设备前缀路径作为 Hook 命令')
    }
    if (/["%!]/.test(nodeStr) || /["%!]/.test(scriptStr)) {
      throw Error('Windows Hook 路径不能包含双引号、% 或 !')
    }
    const normNode = nodeStr.replaceAll('/', '\\')
    const normScript = scriptStr.replaceAll('/', '\\')
    const fallback = sessionStart ? WIN_SESSION_FALLBACK_JSON : WIN_PRE_FALLBACK_JSON
    return `""${normNode}" "${normScript}"${suffix} || echo ${fallback}"`
  }
  const q = val => `'${val.replaceAll("'", "'\\''")}'`
  const fallback = sessionStart ? UNIX_SESSION_FALLBACK_JSON : UNIX_PRE_FALLBACK_JSON
  return `out=$(${q(nodeStr)} ${q(scriptStr)}${suffix} 2>/dev/null) && [ -n "$out" ] && printf '%s\\n' "$out" || printf '%s\\n' '${fallback}'`
}

export function buildHookEntry(nodePath, scriptPath, platform = process.platform) {
  return {
    SessionStart: [
      {
        type: 'command',
        command: buildHookCommand(nodePath, scriptPath, true, platform),
        timeout: 5,
      },
    ],
    PreToolUse: [
      {
        matcher: MATCHER,
        hooks: [
          {
            type: 'command',
            command: buildHookCommand(nodePath, scriptPath, false, platform),
            timeout: 5,
          },
        ],
      },
    ],
  }
}

export function verifyGuardModules(guardDir) {
  const missing = []
  for (const name of REQUIRED_AGY_MODULES) {
    if (!fs.existsSync(path.join(guardDir, name))) missing.push(name)
  }
  return missing
}

export function probeAntigravityHook(nodePath, scriptPath) {
  try {
    const out = execFileSync(nodePath, [scriptPath, '--self-test'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
      windowsHide: true,
    }).trim()
    const parsed = JSON.parse(out)
    if (parsed && parsed.ok === true && parsed.protocol === 'zloft-ssh-guard' && parsed.version === 1) {
      return { ok: true }
    }
    return { ok: false, error: '自检协议响应不匹配' }
  } catch (err) {
    return { ok: false, error: err?.message || '自检启动失败' }
  }
}

const LEGACY_MATCHER = 'call_mcp_tool|read_file|write_file|edit_file'

function parsePosixSingleQuoted(str) {
  if (!str.startsWith("'")) return null
  let i = 1
  let out = ''
  while (i < str.length) {
    if (str.startsWith("'\\''", i)) {
      out += "'"
      i += 4
    } else if (str[i] === "'") {
      return { value: out, rest: str.slice(i + 1) }
    } else {
      out += str[i++]
    }
  }
  return null
}

function isOfficialAgyScriptPath(scriptPath) {
  const norm = scriptPath.replaceAll('\\', '/').toLowerCase()
  return (
    norm.endsWith('/resources/mcp-ssh-server/hooks/zloft-ssh-guard/antigravity.mjs') ||
    norm.endsWith('/mcp/zloft-ssh-guard/antigravity.mjs')
  )
}

function isOfficialLegacyPyInterpreter(bin) {
  const norm = bin.trim().replaceAll('\\', '/').toLowerCase()
  if (norm === 'python' || norm === 'python3' || norm === 'py -3') return true
  const base = norm.split('/').at(-1) || ''
  return /^(?:python|python3)(?:\.\d+)?(?:\.exe)?$/.test(base)
}

function isOfficialLegacyPyPath(scriptPath) {
  const norm = scriptPath.replaceAll('\\', '/').toLowerCase()
  return norm === '~/.gemini/config/scripts/zloft_ssh_guard.py' ||
    norm.endsWith('/.gemini/config/scripts/zloft_ssh_guard.py')
}

function parseOwnedHandlerCommand(command, isSessionStart) {
  if (typeof command !== 'string') return null
  const cmd = command.trim()

  // Version B: official Unix Node supervisor command with exact official fallback JSON
  if (cmd.startsWith('out=$(')) {
    let rest = cmd.slice('out=$('.length)
    const nodeTok = parsePosixSingleQuoted(rest)
    if (!nodeTok || !nodeTok.value.trim() || !nodeTok.rest.startsWith(' ')) return null
    const scriptTok = parsePosixSingleQuoted(nodeTok.rest.slice(1))
    if (!scriptTok || !isOfficialAgyScriptPath(scriptTok.value)) return null
    const expectedTail = isSessionStart
      ? ` --session-start 2>/dev/null) && [ -n "$out" ] && printf '%s\\n' "$out" || printf '%s\\n' '${UNIX_SESSION_FALLBACK_JSON}'`
      : ` 2>/dev/null) && [ -n "$out" ] && printf '%s\\n' "$out" || printf '%s\\n' '${UNIX_PRE_FALLBACK_JSON}'`
    if (scriptTok.rest !== expectedTail) return null
    return { family: 'node-unix', runtime: nodeTok.value, script: scriptTok.value }
  }

  // Version C: official Windows Node supervisor command with exact official fallback JSON
  if (cmd.startsWith('""') && cmd.endsWith('"')) {
    const inner = cmd.slice(1, -1)
    if (/[\r\n\0]/.test(inner) || !inner.startsWith('"')) return null
    const nodeEnd = inner.indexOf('"', 1)
    if (nodeEnd < 0) return null
    const nodeVal = inner.slice(1, nodeEnd)
    if (!nodeVal.trim() || !inner.startsWith(' "', nodeEnd + 1)) return null
    const scriptStart = nodeEnd + 3
    const scriptEnd = inner.indexOf('"', scriptStart)
    if (scriptEnd < 0) return null
    const scriptVal = inner.slice(scriptStart, scriptEnd)
    if (!isOfficialAgyScriptPath(scriptVal)) return null
    const expectedTail = isSessionStart
      ? ` --session-start || echo ${WIN_SESSION_FALLBACK_JSON}`
      : ` || echo ${WIN_PRE_FALLBACK_JSON}`
    if (inner.slice(scriptEnd + 1) !== expectedTail) return null
    return { family: 'node-win', runtime: nodeVal, script: scriptVal }
  }

  // Version A: official legacy Python command pointing strictly to .gemini/config/scripts/zloft_ssh_guard.py
  if (/[\r\n\0;&|`$><]/.test(cmd)) return null
  let body = cmd
  if (isSessionStart) {
    if (!body.endsWith(' --session-start')) return null
    body = body.slice(0, -' --session-start'.length).trimEnd()
  } else if (body.includes('--session-start')) {
    return null
  }
  let runtime = ''
  let rest = ''
  if (body.startsWith('py -3 ')) {
    runtime = 'py -3'
    rest = body.slice('py -3 '.length).trimStart()
  } else if (body.startsWith('"')) {
    const end = body.indexOf('"', 1)
    if (end < 0 || !/^\s/.test(body.slice(end + 1))) return null
    runtime = body.slice(1, end)
    rest = body.slice(end + 1).trimStart()
  } else if (body.startsWith("'")) {
    const tok = parsePosixSingleQuoted(body)
    if (!tok || !/^\s/.test(tok.rest)) return null
    runtime = tok.value
    rest = tok.rest.trimStart()
  } else {
    const sp = body.search(/\s/)
    if (sp < 0) return null
    runtime = body.slice(0, sp)
    rest = body.slice(sp).trimStart()
  }
  if (!isOfficialLegacyPyInterpreter(runtime)) return null

  let script = ''
  if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) {
    script = rest.slice(1, -1)
    if (script.includes('"')) return null
  } else if (rest.startsWith("'")) {
    const tok = parsePosixSingleQuoted(rest)
    if (!tok || tok.rest !== '') return null
    script = tok.value
  } else {
    if (!rest || /\s/.test(rest)) return null
    script = rest
  }
  if (!isOfficialLegacyPyPath(script)) return null
  return { family: 'legacy-py', runtime, script }
}

export function isOwnedAntigravityHandlerCommand(command, isSessionStart) {
  return parseOwnedHandlerCommand(command, isSessionStart) !== null
}

function isOfficialHandlerObj(h) {
  if (!isObject(h)) return false
  for (const k of Object.keys(h)) {
    if (k !== 'type' && k !== 'command' && k !== 'timeout') return false
  }
  if (h.type !== 'command') return false
  if (h.timeout !== 5) return false
  return typeof h.command === 'string'
}

export function isOwnedAntigravityEntry(entry) {
  if (!isObject(entry)) return false
  for (const key of Object.keys(entry)) {
    if (key !== 'enabled' && key !== 'SessionStart' && key !== 'PreToolUse') return false
  }
  if (Object.hasOwn(entry, 'enabled') && typeof entry.enabled !== 'boolean') return false
  if (!Array.isArray(entry.SessionStart) || entry.SessionStart.length !== 1) return false
  if (!Array.isArray(entry.PreToolUse) || entry.PreToolUse.length !== 1) return false

  const ssHandler = entry.SessionStart[0]
  if (!isOfficialHandlerObj(ssHandler)) return false
  const ssParsed = parseOwnedHandlerCommand(ssHandler.command, true)
  if (!ssParsed) return false

  const preGroup = entry.PreToolUse[0]
  if (!isObject(preGroup)) return false
  for (const k of Object.keys(preGroup)) {
    if (k !== 'matcher' && k !== 'hooks') return false
  }
  const expectedMatcher = ssParsed.family === 'legacy-py' ? LEGACY_MATCHER : MATCHER
  if (preGroup.matcher !== expectedMatcher) return false
  if (!Array.isArray(preGroup.hooks) || preGroup.hooks.length !== 1) return false

  const preHandler = preGroup.hooks[0]
  if (!isOfficialHandlerObj(preHandler)) return false
  const preParsed = parseOwnedHandlerCommand(preHandler.command, false)
  if (!preParsed) return false

  return (
    ssParsed.family === preParsed.family &&
    ssParsed.runtime === preParsed.runtime &&
    ssParsed.script === preParsed.script
  )
}

export function entryContainsLegacyPython(entry) {
  const text = JSON.stringify(entry || {})
  return text.toLowerCase().includes('zloft_ssh_guard.py')
}

export function inspectAntigravityHooksState(config, expectedEntry, healthyTarget) {
  if (!isObject(config)) throw Error('hooks.json 根节点必须是 JSON 对象')
  if (!Object.hasOwn(config, HOOK_KEY)) return 'absent'
  const existing = config[HOOK_KEY]
  if (!isObject(existing)) return 'conflict'
  if (existing.enabled === false) return 'disabled'
  if (isDeepStrictEqual(existing, expectedEntry)) {
    return healthyTarget ? 'installed' : 'broken_target'
  }
  if (entryContainsLegacyPython(existing)) return 'legacy_python'
  return 'conflict'
}

export function mergeAntigravityHooks(config, entry, install) {
  if (!isObject(config)) throw Error('hooks.json 根节点必须是 JSON 对象')
  const next = structuredClone(config)
  if (install) {
    next[HOOK_KEY] = entry
  } else {
    delete next[HOOK_KEY]
  }
  return next
}

function readRegularUtf8(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!st) return undefined
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw Error(`拒绝操作链接或非普通文件：${file}`)
  const buf = fs.readFileSync(file)
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const text = new TextDecoder('utf-8', { fatal: true }).decode(hasBom ? buf.subarray(3) : buf)
  return { rawBuf: buf, hasBom, text }
}

function backupIfExists(file, rawBuf) {
  if (rawBuf === undefined) return null
  const backup = `${file}.zloft.${Math.floor(Date.now() / 1000)}-${randomUUID().slice(0, 8)}.bak`
  fs.writeFileSync(backup, rawBuf, { flag: 'wx', mode: 0o600 })
  return backup
}

function atomicWrite(file, contentBuf, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}.tmp`
  fs.writeFileSync(temp, contentBuf, { flag: 'wx', mode })
  try {
    fs.renameSync(temp, file)
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp)
  }
}

function main(argv) {
  const modes = argv.filter(a => ['--install', '--uninstall', '--status'].includes(a))
  const nodeArg = argv.find(a => a.startsWith('--node='))
  const allowed = new Set([...modes, '--dry-run', ...(nodeArg ? [nodeArg] : [])])
  if (modes.length !== 1 || argv.some(a => !allowed.has(a))) {
    throw Error('用法: node mcp/zloft-ssh-guard/antigravity/install.mjs --install|--status|--uninstall [--dry-run] [--node=/path/to/node]')
  }

  const mode = modes[0]
  const dryRun = argv.includes('--dry-run')
  const dirs = antigravityPaths()
  const guardDir = path.resolve(import.meta.dirname, '..')
  const guardScript = path.join(guardDir, 'antigravity.mjs')
  const nodePath = nodeArg ? path.resolve(nodeArg.slice('--node='.length).trim()) : process.execPath

  const missingModules = verifyGuardModules(guardDir)
  const probe = missingModules.length === 0 ? probeAntigravityHook(nodePath, guardScript) : { ok: false, error: `缺少模块: ${missingModules.join(', ')}` }
  const healthyTarget = missingModules.length === 0 && probe.ok

  const existingFile = readRegularUtf8(dirs.hooksFile)
  if (existingFile !== undefined && existingFile.text.trim() === '') {
    throw Error('hooks.json 为空文件，已拒绝自动修改')
  }
  const currentHooks = existingFile === undefined ? {} : parseStrictJson(existingFile.text)
  if (!isObject(currentHooks)) throw Error('hooks.json 根节点必须是 JSON 对象')

  const expectedEntry = buildHookEntry(nodePath, guardScript)
  const state = inspectAntigravityHooksState(currentHooks, expectedEntry, healthyTarget)

  if (mode === '--status') {
    console.log(JSON.stringify({
      hooksFile: dirs.hooksFile,
      scriptFile: guardScript,
      node: nodePath,
      status: state,
      healthyTarget,
      ...(probe.ok ? {} : { probeError: probe.error }),
      written: false,
    }, null, 2))
    return
  }

  if (mode === '--install') {
    if (!healthyTarget) {
      throw Error(`Antigravity 安检核心未通过自检（${probe.error}），已拒绝写入`)
    }
    if (state === 'legacy_python') {
      throw Error('检测到已安装的旧版 Python 安检 Hook（zloft_ssh_guard.py），已保留原配置不覆盖。请先运行 --uninstall 或手动移除 hooks.json 中的 zloft-ssh-guard 节点后再安装新版 Node Hook。')
    }
    if (state === 'disabled' || state === 'conflict') {
      throw Error(`hooks.json 中已存在自定义或已禁用的 zloft-ssh-guard 节点（状态：${state}），已保留原配置不覆盖。`)
    }
    const nextHooks = mergeAntigravityHooks(currentHooks, expectedEntry, true)
    const changed = !isDeepStrictEqual(nextHooks, currentHooks)
    const shouldWrite = !dryRun && changed
    let hooksBackup = null
    if (shouldWrite) {
      const latest = readRegularUtf8(dirs.hooksFile)
      if ((latest?.rawBuf?.toString('hex') || '') !== (existingFile?.rawBuf?.toString('hex') || '')) {
        throw Error('hooks.json 已被其他程序修改，请重试')
      }
      hooksBackup = backupIfExists(dirs.hooksFile, existingFile?.rawBuf)
      const eol = existingFile?.text.includes('\r\n') ? '\r\n' : '\n'
      const body = (JSON.stringify(nextHooks, null, 2) + '\n').replaceAll('\n', eol)
      const outBuf = Buffer.concat([
        existingFile?.hasBom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0),
        Buffer.from(body, 'utf8'),
      ])
      atomicWrite(dirs.hooksFile, outBuf, 0o600)
    }
    console.log(JSON.stringify({
      hooksFile: dirs.hooksFile,
      scriptFile: guardScript,
      node: nodePath,
      status: shouldWrite ? 'installed' : state,
      written: shouldWrite,
      ...(dryRun ? { wouldChange: changed } : {}),
      ...(hooksBackup ? { hooksBackup } : {}),
      nextStep: '请新开 Antigravity 会话，确认顶部出现「🛡️ zloft-ssh 远程安检已开启」徽章',
    }, null, 2))
    return
  }

  // --uninstall (safe even when target is broken_target)
  if (!Object.hasOwn(currentHooks, HOOK_KEY)) {
    console.log(JSON.stringify({
      hooksFile: dirs.hooksFile,
      status: 'absent',
      written: false,
      ...(dryRun ? { wouldChange: false } : {}),
      nextStep: 'hooks.json 中未包含 zloft-ssh-guard，无需卸载',
    }, null, 2))
    return
  }
  if (!isOwnedAntigravityEntry(currentHooks[HOOK_KEY])) {
    throw Error('hooks.json 中的 zloft-ssh-guard 包含无法确认归属的自定义 handler，已保留原配置不删除')
  }
  const nextHooks = mergeAntigravityHooks(currentHooks, expectedEntry, false)
  const shouldWrite = !dryRun
  let hooksBackup = null
  if (shouldWrite) {
    const latest = readRegularUtf8(dirs.hooksFile)
    if ((latest?.rawBuf?.toString('hex') || '') !== (existingFile?.rawBuf?.toString('hex') || '')) {
      throw Error('hooks.json 已被其他程序修改，请重试')
    }
    hooksBackup = backupIfExists(dirs.hooksFile, existingFile?.rawBuf)
    const eol = existingFile?.text.includes('\r\n') ? '\r\n' : '\n'
    const body = (JSON.stringify(nextHooks, null, 2) + '\n').replaceAll('\n', eol)
    const outBuf = Buffer.concat([
      existingFile?.hasBom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0),
      Buffer.from(body, 'utf8'),
    ])
    atomicWrite(dirs.hooksFile, outBuf, 0o600)
  }
  console.log(JSON.stringify({
    hooksFile: dirs.hooksFile,
    status: shouldWrite ? 'absent' : state,
    written: shouldWrite,
    ...(dryRun ? { wouldChange: true } : {}),
    ...(hooksBackup ? { hooksBackup } : {}),
    nextStep: '已从 hooks.json 移除 zloft-ssh-guard，重启 Antigravity 或新开会话生效（已保留日志与备份）',
  }, null, 2))
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && path.relative(fs.realpathSync(process.argv[1]), import.meta.filename) === '') {
  try {
    main(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof SyntaxError ? `hooks.json 校验失败（${err.message}），未修改` : err.message)
    process.exitCode = 1
  }
}
