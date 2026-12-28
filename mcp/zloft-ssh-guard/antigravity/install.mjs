import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'

export const HOOK_KEY = 'zloft-ssh-guard'
export const MATCHER = 'call_mcp_tool|read_file|write_file|edit_file'
const SCRIPT_NAME = 'zloft_ssh_guard.py'

const isObject = x => !!x && typeof x === 'object' && !Array.isArray(x)

export function antigravityPaths(env = process.env, home = os.homedir()) {
  const base = env.GEMINI_CONFIG_DIR?.trim()
    ? path.resolve(env.GEMINI_CONFIG_DIR.trim())
    : path.join(home, '.gemini', 'config')
  return {
    configDir: base,
    hooksFile: path.join(base, 'hooks.json'),
    scriptsDir: path.join(base, 'scripts'),
    scriptFile: path.join(base, 'scripts', SCRIPT_NAME),
    logsDir: path.join(base, 'logs'),
  }
}

export function detectPython(explicit, platform = process.platform) {
  if (explicit?.trim()) return explicit.trim()
  const candidates = platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']
  for (const bin of candidates) {
    try {
      const args = bin === 'py' ? ['-3', '--version'] : ['--version']
      const out = execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000 })
      if (/Python\s+3\./i.test(out)) return bin === 'py' ? 'py -3' : bin
    } catch { /* try next */ }
  }
  return platform === 'win32' ? 'python' : 'python3'
}

export function buildHookCommand(pythonCmd, scriptPath, sessionStart = false, platform = process.platform) {
  const py = pythonCmd.trim()
  if (!py || /[\r\n\0]/.test(py) || /[\r\n\0]/.test(scriptPath)) {
    throw Error('Python 路径或脚本路径包含非法字符')
  }
  const suffix = sessionStart ? ' --session-start' : ''
  if (platform === 'win32') {
    const normalized = scriptPath.replaceAll('/', '\\')
    if (/["]/.test(normalized)) throw Error('Windows 脚本路径不能包含双引号')
    const quotedPy = /\s/.test(py) && !/^py\s+-3$/i.test(py) && !/^".*"$/.test(py) ? `"${py}"` : py
    return `${quotedPy} "${normalized}"${suffix}`
  }
  const needsQuote = /[^A-Za-z0-9_./:@%+=,-]/.test(scriptPath)
  const quotedScript = needsQuote ? `'${scriptPath.replaceAll("'", "'\\''")}'` : scriptPath
  const quotedPy = /[^A-Za-z0-9_./:@%+=,-]/.test(py) ? `'${py.replaceAll("'", "'\\''")}'` : py
  return `${quotedPy} ${quotedScript}${suffix}`
}

export function buildHookEntry(pythonCmd, scriptPath, platform = process.platform) {
  return {
    SessionStart: [
      {
        type: 'command',
        command: buildHookCommand(pythonCmd, scriptPath, true, platform),
        timeout: 5,
      },
    ],
    PreToolUse: [
      {
        matcher: MATCHER,
        hooks: [
          {
            type: 'command',
            command: buildHookCommand(pythonCmd, scriptPath, false, platform),
            timeout: 5,
          },
        ],
      },
    ],
  }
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
  if (!st.isFile() || st.nlink !== 1) throw Error(`拒绝操作链接或非普通文件：${file}`)
  return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))
}

function backupIfExists(file, rawText) {
  if (rawText === undefined) return null
  const backup = `${file}.zloft.${Math.floor(Date.now() / 1000)}-${randomUUID().slice(0, 8)}.bak`
  fs.writeFileSync(backup, rawText, { flag: 'wx', mode: 0o600 })
  return backup
}

function atomicWrite(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}.tmp`
  fs.writeFileSync(temp, content, { flag: 'wx', mode })
  try {
    fs.renameSync(temp, file)
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp)
  }
}

function main(argv) {
  const modes = argv.filter(a => ['--install', '--uninstall', '--status'].includes(a))
  const pyArg = argv.find(a => a.startsWith('--python='))
  const allowed = new Set([...modes, '--dry-run', ...(pyArg ? [pyArg] : [])])
  if (modes.length !== 1 || argv.some(a => !allowed.has(a))) {
    throw Error('用法: node mcp/zloft-ssh-guard/antigravity/install.mjs --install|--status|--uninstall [--dry-run] [--python=python3]')
  }

  const mode = modes[0]
  const dryRun = argv.includes('--dry-run')
  const dirs = antigravityPaths()
  const sourceScript = path.join(import.meta.dirname, SCRIPT_NAME)
  const sourceText = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(sourceScript)).replaceAll('\r\n', '\n')
  const pythonCmd = detectPython(pyArg?.slice('--python='.length))

  const rawHooks = readRegularUtf8(dirs.hooksFile)
  const currentHooks = rawHooks === undefined ? {} : JSON.parse(rawHooks)
  const rawScript = readRegularUtf8(dirs.scriptFile)

  const entry = buildHookEntry(pythonCmd, dirs.scriptFile)
  const uninstall = mode === '--uninstall'
  const nextHooks = mergeAntigravityHooks(currentHooks, entry, !uninstall)
  const hooksChanged = !isDeepStrictEqual(nextHooks, currentHooks)
  const scriptMatches = rawScript !== undefined && rawScript.replaceAll('\r\n', '\n') === sourceText
  const scriptNeedsWrite = !uninstall && !scriptMatches

  const hasEntry = Object.hasOwn(currentHooks, HOOK_KEY)
  const status = !hooksChanged && !uninstall && scriptMatches
    ? 'installed'
    : !hasEntry && rawScript === undefined
      ? 'absent'
      : 'present'

  const shouldWrite = mode !== '--status' && !dryRun && (hooksChanged || scriptNeedsWrite)
  let hooksBackup = null
  let scriptBackup = null

  if (shouldWrite) {
    if (scriptNeedsWrite) {
      fs.mkdirSync(dirs.scriptsDir, { recursive: true, mode: 0o700 })
      scriptBackup = backupIfExists(dirs.scriptFile, rawScript)
      atomicWrite(dirs.scriptFile, sourceText, 0o755)
    }
    if (hooksChanged) {
      fs.mkdirSync(dirs.configDir, { recursive: true, mode: 0o700 })
      if (readRegularUtf8(dirs.hooksFile) !== rawHooks) {
        throw Error('hooks.json 已被其他程序修改，请重试')
      }
      hooksBackup = backupIfExists(dirs.hooksFile, rawHooks)
      const eol = rawHooks?.includes('\r\n') ? '\r\n' : '\n'
      const nextText = (JSON.stringify(nextHooks, null, 2) + '\n').replaceAll('\n', eol)
      atomicWrite(dirs.hooksFile, nextText, 0o600)
    }
  }

  console.log(JSON.stringify({
    hooksFile: dirs.hooksFile,
    scriptFile: dirs.scriptFile,
    python: pythonCmd,
    status: shouldWrite ? (uninstall ? 'absent' : 'installed') : status,
    scriptMatches: shouldWrite && !uninstall ? true : scriptMatches,
    written: shouldWrite,
    ...(dryRun ? { wouldChange: mode !== '--status' && (hooksChanged || scriptNeedsWrite) } : {}),
    ...(hooksBackup ? { hooksBackup } : {}),
    ...(scriptBackup ? { scriptBackup } : {}),
    nextStep: uninstall
      ? '已从 hooks.json 移除 zloft-ssh-guard，重启 Antigravity 或新开会话生效（已保留日志与脚本备份）'
      : '请新开 Antigravity 会话，确认顶部出现「🛡️ zloft-ssh 远程安检已开启」徽章',
  }, null, 2))
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && path.relative(fs.realpathSync(process.argv[1]), import.meta.filename) === '') {
  try {
    main(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof SyntaxError ? 'hooks.json 不是有效 JSON，未修改' : err.message)
    process.exitCode = 1
  }
}
