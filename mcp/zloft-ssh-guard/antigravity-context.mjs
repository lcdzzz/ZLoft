import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SECRET_NAMES = /^(?:password-book\.local\.json|\.vault\.key)$/i
const CONFIG_NAMES = /^(?:hooks\.json|mcp_config\.json|known_hosts|zloft_ssh_guard\.log|last_pending_cmd\.sh)$/i
const LEGACY_SCRIPT_NAMES = ['zloft_ssh_guard.py', 'znote_ssh_guard.py', 'host_guard.py']
const WORKSPACE_CONFIG_DIRS = ['.agents', '.agent', '_agents', '_agent']
const DEFAULT_GUARD_DIR = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)))

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const pathLib = platform => (platform === 'win32' ? path.win32 : path.posix)

/**
 * Exact match with mcp/ssh-server/src/hub.ts:21-24.
 * Never rewrites POSIX backslashes into slashes.
 */
export function expandHomeForPlatform(inputPath, platform = process.platform, home = os.homedir()) {
  if (inputPath === '~') return home
  if (inputPath.startsWith('~/')) return pathLib(platform).join(home, inputPath.slice(2))
  if (platform === 'win32' && inputPath.startsWith('~\\')) return path.win32.join(home, inputPath.slice(2))
  return inputPath
}

export function classifyPathForm(rawPath, platform = process.platform) {
  if (platform === 'win32') {
    if (/^\\\\[?.]\\/.test(rawPath)) return 'device'
    if (/^(?:\\\\|\/\/)/.test(rawPath)) return 'unc'
    if (/^[A-Za-z]:[\\/]/.test(rawPath)) return 'absolute'
    if (/^[A-Za-z]:/.test(rawPath)) return 'drive_relative'
    if (/^[\\/]/.test(rawPath)) return 'root_relative'
    if (rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')) return 'home'
    return 'relative'
  }
  if (rawPath === '~' || rawPath.startsWith('~/')) return 'home'
  if (rawPath.startsWith('/')) return 'absolute'
  return 'relative'
}

export function normalizeComparePath(filePath, platform = process.platform) {
  const norm = pathLib(platform).normalize(filePath)
  if (platform === 'win32') {
    const trimmed = norm.length > 3 ? norm.replace(/[\\/]+$/, '') : norm
    return trimmed.toLowerCase()
  }
  return norm.length > 1 ? norm.replace(/\/+$/, '') : norm
}

function extractBaseName(filePath, platform = process.platform) {
  if (platform === 'win32') {
    const stripped = filePath.replace(/[\\/]+$/, '')
    const seg = stripped.split(/[\\/]/).at(-1) || ''
    return seg.split(':')[0].replace(/[ .]+$/, '')
  }
  const stripped = filePath.replace(/\/+$/, '')
  return stripped.split('/').at(-1) || ''
}

function classifyByName(filePath, platform = process.platform) {
  const base = extractBaseName(filePath, platform)
  if (!base) return null
  if (SECRET_NAMES.test(base)) return 'secret'
  if (CONFIG_NAMES.test(base)) return 'config'
  return null
}

function isMissingErr(err) {
  return err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')
}

function canonicalPath(absPath) {
  const suffix = []
  let probe = absPath
  while (true) {
    let exists = false
    try {
      fs.lstatSync(probe)
      exists = true
    } catch (err) {
      if (!isMissingErr(err)) throw err
    }
    if (exists) {
      const real = fs.realpathSync.native(probe)
      return suffix.length ? path.join(real, ...suffix) : real
    }
    const parent = path.dirname(probe)
    if (parent === probe) throw Error('无法解析本地路径')
    suffix.unshift(path.basename(probe))
    probe = parent
  }
}

export function antigravityLocations(env = process.env, home = os.homedir(), platform = process.platform) {
  const pl = pathLib(platform)
  const rawConfig = env.GEMINI_CONFIG_DIR?.trim()
  let configDir
  if (rawConfig) {
    const form = classifyPathForm(rawConfig, platform)
    if (form !== 'absolute' && form !== 'home') throw Error('GEMINI_CONFIG_DIR 须为绝对路径')
    configDir = pl.resolve(expandHomeForPlatform(rawConfig, platform, home))
  } else {
    configDir = pl.join(home, '.gemini', 'config')
  }

  const rawLogs = env.ZLOFT_GUARD_LOG_DIR?.trim()
  let logsDir
  if (rawLogs) {
    const form = classifyPathForm(rawLogs, platform)
    if (form !== 'absolute' && form !== 'home') throw Error('ZLOFT_GUARD_LOG_DIR 须为绝对路径')
    logsDir = pl.resolve(expandHomeForPlatform(rawLogs, platform, home))
  } else {
    logsDir = pl.join(configDir, 'logs')
  }

  return {
    configDir,
    logsDir,
    scriptsDir: pl.join(configDir, 'scripts'),
  }
}

function isValidAbsoluteDir(raw, platform = process.platform) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) return false
  return classifyPathForm(raw, platform) === 'absolute'
}

export function resolveTrustedBaseDir(event, platform = process.platform) {
  if (isObject(event) && isValidAbsoluteDir(event.cwd, platform)) {
    return pathLib(platform).resolve(event.cwd)
  }
  const workspaces = isObject(event) && Array.isArray(event.workspacePaths)
    ? event.workspacePaths.filter(p => isValidAbsoluteDir(p, platform))
    : []
  const unique = [...new Set(workspaces.map(p => pathLib(platform).resolve(p)))]
  if (unique.length === 1) return unique[0]
  return null
}

function collectRootsToGit(startDir, platform = process.platform) {
  const pl = pathLib(platform)
  const dirs = []
  let current = pl.resolve(startDir)
  let indeterminate = false
  for (let depth = 0; depth < 16; depth++) {
    dirs.push(current)
    try {
      const st = fs.lstatSync(pl.join(current, '.git'))
      if (st) break
    } catch (err) {
      if (!isMissingErr(err)) {
        indeterminate = true
        break
      }
    }
    const parent = pl.dirname(current)
    if (parent === current) break
    current = parent
  }
  return { dirs, indeterminate }
}

export function discoverAntigravityConfigFiles(configDir, event, platform = process.platform) {
  const pl = pathLib(platform)
  const hooksFiles = new Set([pl.join(configDir, 'hooks.json')])
  const mcpFiles = new Set([pl.join(configDir, 'mcp_config.json')])
  let discoveryIndeterminate = false

  const seeds = []
  if (isObject(event)) {
    if (isValidAbsoluteDir(event.cwd, platform)) seeds.push(event.cwd)
    if (Array.isArray(event.workspacePaths)) {
      for (const wp of event.workspacePaths) {
        if (isValidAbsoluteDir(wp, platform)) seeds.push(wp)
      }
    }
  }

  const visitedDirs = new Set()
  for (const seed of seeds) {
    const { dirs, indeterminate } = collectRootsToGit(seed, platform)
    if (indeterminate) discoveryIndeterminate = true
    for (const dir of dirs) {
      const key = normalizeComparePath(dir, platform)
      if (visitedDirs.has(key)) continue
      visitedDirs.add(key)
      for (const sub of WORKSPACE_CONFIG_DIRS) {
        hooksFiles.add(pl.join(dir, sub, 'hooks.json'))
        mcpFiles.add(pl.join(dir, sub, 'mcp_config.json'))
      }
    }
  }

  return {
    hooksFiles: [...hooksFiles],
    mcpFiles: [...mcpFiles],
    discoveryIndeterminate,
  }
}

/**
 * Three-state MCP config reader:
 *   absent | resolved | indeterminate
 */
function readMcpConfigServers(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if (isMissingErr(err)) return { status: 'absent' }
    return { status: 'indeterminate', reason: err?.code || 'read_error' }
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!isObject(parsed)) return { status: 'indeterminate', reason: 'non_object_root' }
    if (parsed.mcpServers === undefined) return { status: 'resolved', servers: {} }
    if (!isObject(parsed.mcpServers)) return { status: 'indeterminate', reason: 'invalid_mcp_servers' }
    return { status: 'resolved', servers: parsed.mcpServers }
  } catch {
    return { status: 'indeterminate', reason: 'invalid_json' }
  }
}

function isPopulatedHub(dir) {
  let lst
  try {
    lst = fs.lstatSync(dir)
  } catch (err) {
    if (isMissingErr(err)) return { populated: false, indeterminate: false }
    return { populated: false, indeterminate: true }
  }
  try {
    const st = lst.isSymbolicLink() ? fs.statSync(dir) : lst
    if (!st.isDirectory()) return { populated: false, indeterminate: lst.isSymbolicLink() }
    return { populated: fs.readdirSync(dir).some(name => name !== '.DS_Store'), indeterminate: false }
  } catch (err) {
    if (isMissingErr(err) && !lst.isSymbolicLink()) return { populated: false, indeterminate: false }
    return { populated: false, indeterminate: true }
  }
}

function hasServersDirectory(dir) {
  try {
    return { ok: Boolean(fs.statSync(path.join(dir, 'servers')).isDirectory()), indeterminate: false }
  } catch (err) {
    if (isMissingErr(err)) return { ok: false, indeterminate: false }
    return { ok: false, indeterminate: true }
  }
}

function resolveEnvPathStrict(raw, platform, home) {
  const trimmed = raw.trim()
  const form = classifyPathForm(trimmed, platform)
  if (form !== 'absolute' && form !== 'home') {
    return { status: 'indeterminate', path: null }
  }
  return {
    status: 'resolved',
    path: pathLib(platform).resolve(expandHomeForPlatform(trimmed, platform, home)),
  }
}

/**
 * Resolve effective home directory for an MCP server process given its env overrides.
 * Matches Node os.homedir() precedence: Windows USERPROFILE -> HOME; POSIX HOME.
 */
export function resolveEffectiveHomeForEnv(envMap, fallbackHome, platform = process.platform) {
  const pl = pathLib(platform)
  const keys = platform === 'win32' ? ['USERPROFILE', 'HOME'] : ['HOME']
  for (const key of keys) {
    if (!Object.hasOwn(envMap || {}, key)) continue
    const raw = envMap[key]
    if (typeof raw !== 'string' || !raw.trim()) {
      return { status: 'indeterminate', home: null }
    }
    const trimmed = raw.trim()
    if (classifyPathForm(trimmed, platform) !== 'absolute') {
      return { status: 'indeterminate', home: null }
    }
    return { status: 'resolved', home: pl.resolve(trimmed) }
  }
  return { status: 'resolved', home: pl.resolve(fallbackHome) }
}

/**
 * Exact two-stage hub resolution aligned with mcp/ssh-server/src/hub.ts:7-9, 28-43.
 * Returns { status: 'resolved', hub } | { status: 'indeterminate', hub: null }.
 */
export function computeEffectiveHubForEnvDetailed(envMap, home = os.homedir(), platform = process.platform) {
  const pl = pathLib(platform)
  const explicit = envMap?.ZLOFT_SERVER_HUB?.trim() || envMap?.ZNOTE_SERVER_HUB?.trim()
  if (explicit) {
    const resolved = resolveEnvPathStrict(explicit, platform, home)
    if (resolved.status !== 'resolved') return { status: 'indeterminate', hub: null }
    return { status: 'resolved', hub: resolved.path }
  }
  const current = pl.join(home, '.zloft')
  const legacy = pl.join(home, '.znote')
  const curState = isPopulatedHub(current)
  if (curState.indeterminate) return { status: 'indeterminate', hub: null }
  if (curState.populated) return { status: 'resolved', hub: current }
  const legState = isPopulatedHub(legacy)
  if (legState.indeterminate) return { status: 'indeterminate', hub: null }
  if (legState.populated) return { status: 'resolved', hub: legacy }

  const space = envMap?.ZLOFT_SPACE?.trim() || envMap?.ZNOTE_SPACE?.trim()
  if (space) {
    const resolvedSpace = resolveEnvPathStrict(space, platform, home)
    if (resolvedSpace.status !== 'resolved') return { status: 'indeterminate', hub: null }
    const srvState = hasServersDirectory(resolvedSpace.path)
    if (srvState.indeterminate) return { status: 'indeterminate', hub: null }
    if (srvState.ok) return { status: 'resolved', hub: resolvedSpace.path }
  }
  return { status: 'resolved', hub: current }
}

export function computeEffectiveHubForEnv(envMap, home = os.homedir(), platform = process.platform) {
  const res = computeEffectiveHubForEnvDetailed(envMap, home, platform)
  return res.hub ?? pathLib(platform).join(home, '.zloft')
}

function matchingServerEntries(mcpServers, targetServerName) {
  if (!isObject(mcpServers)) return []
  const wantPrefix = targetServerName.toLowerCase().startsWith('znote') ? 'znote' : 'zloft'
  const entries = []
  for (const [name, cfg] of Object.entries(mcpServers)) {
    const m = /^(zloft|znote)[_-]ssh$/i.exec(name.trim())
    if (!m || !isObject(cfg)) continue
    if (targetServerName === '*' || m[1].toLowerCase() === wantPrefix) {
      entries.push({ name: `${m[1].toLowerCase()}-ssh`, env: isObject(cfg.env) ? cfg.env : {} })
    }
  }
  return entries
}

function collectGuardDirFiles(guardDir) {
  const files = []
  let realGuardDir = guardDir
  try {
    realGuardDir = fs.realpathSync.native(guardDir)
    for (const entry of fs.readdirSync(realGuardDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(?:mjs|js|json)$/i.test(entry.name)) {
        files.push(path.join(realGuardDir, entry.name))
      }
    }
  } catch {
    for (const name of [
      'antigravity.mjs', 'antigravity-core.mjs', 'antigravity-context.mjs',
      'ssh-policy.mjs', 'guard.mjs', 'readonly.mjs', 'details.mjs', 'local.mjs',
      'confirm.mjs', 'trust.mjs', 'install.mjs',
    ]) {
      files.push(path.join(realGuardDir, name))
    }
  }
  return { realGuardDir, files }
}

export function buildAntigravityContext({
  event = {},
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
  guardDir = DEFAULT_GUARD_DIR,
  skipDiskConfigDiscovery = false,
} = {}) {
  const pl = pathLib(platform)
  const dirs = antigravityLocations(env, home, platform)
  const discovered = skipDiskConfigDiscovery
    ? { hooksFiles: [pl.join(dirs.configDir, 'hooks.json')], mcpFiles: [], discoveryIndeterminate: false }
    : discoverAntigravityConfigFiles(dirs.configDir, event, platform)
  const { hooksFiles, mcpFiles } = discovered
  let hubDiscoveryIndeterminate = discovered.discoveryIndeterminate

  const serverConfigs = []
  for (const file of mcpFiles) {
    const cfgRes = readMcpConfigServers(file)
    if (cfgRes.status === 'indeterminate') {
      hubDiscoveryIndeterminate = true
      continue
    }
    if (cfgRes.status !== 'resolved') continue
    for (const item of matchingServerEntries(cfgRes.servers, '*')) {
      const homeRes = resolveEffectiveHomeForEnv(item.env, home, platform)
      if (homeRes.status === 'indeterminate') {
        hubDiscoveryIndeterminate = true
      }
      serverConfigs.push({
        file,
        ...item,
        effectiveHome: homeRes.status === 'resolved' ? homeRes.home : null,
      })
    }
  }

  // Union of all candidate homes & hubs for defensive security protection.
  const allCandidateHomes = new Set([pl.resolve(home)])
  const allCandidateHubs = new Set([
    pl.join(home, '.zloft'),
    pl.join(home, '.znote'),
  ])

  const addEnvCandidates = (envObj, targetHome) => {
    if (!isObject(envObj) || !targetHome) return
    for (const key of ['ZLOFT_SERVER_HUB', 'ZNOTE_SERVER_HUB', 'ZLOFT_SPACE', 'ZNOTE_SPACE']) {
      const val = typeof envObj[key] === 'string' ? envObj[key].trim() : ''
      if (!val) continue
      const res = resolveEnvPathStrict(val, platform, targetHome)
      if (res.status === 'resolved') allCandidateHubs.add(res.path)
      else hubDiscoveryIndeterminate = true
    }
  }

  const baseHubRes = computeEffectiveHubForEnvDetailed(env, home, platform)
  if (baseHubRes.status === 'resolved') allCandidateHubs.add(baseHubRes.hub)
  else hubDiscoveryIndeterminate = true
  addEnvCandidates(env, home)

  for (const sc of serverConfigs) {
    const scHome = sc.effectiveHome
    if (!scHome) {
      hubDiscoveryIndeterminate = true
      continue
    }
    allCandidateHomes.add(scHome)
    allCandidateHubs.add(pl.join(scHome, '.zloft'))
    allCandidateHubs.add(pl.join(scHome, '.znote'))
    addEnvCandidates(sc.env, scHome)
    const mergedRes = computeEffectiveHubForEnvDetailed({ ...env, ...sc.env }, scHome, platform)
    if (mergedRes.status === 'resolved') allCandidateHubs.add(mergedRes.hub)
    else hubDiscoveryIndeterminate = true
  }

  const normalizedHome = normalizeComparePath(pl.resolve(home), platform)

  function resolveDisplayHub(serverName) {
    if (hubDiscoveryIndeterminate) {
      return { ambiguous: true, hubs: [], reason: 'config_indeterminate' }
    }
    const normalizedTarget = serverName.toLowerCase().startsWith('znote') ? 'znote-ssh' : 'zloft-ssh'
    const matched = serverConfigs.filter(sc => sc.name === normalizedTarget)
    const effective = new Map()
    const recordHub = hubPath => {
      const key = normalizeComparePath(hubPath, platform)
      if (!effective.has(key)) effective.set(key, hubPath)
    }

    if (matched.length === 0) {
      const res = computeEffectiveHubForEnvDetailed(env, home, platform)
      if (res.status !== 'resolved') return { ambiguous: true, hubs: [], reason: 'hub_indeterminate' }
      recordHub(res.hub)
    } else {
      const inheritedRes = computeEffectiveHubForEnvDetailed(env, home, platform)
      if (inheritedRes.status !== 'resolved') return { ambiguous: true, hubs: [], reason: 'hub_indeterminate' }
      const hasInheritedExplicit = Boolean(
        env?.ZLOFT_SERVER_HUB?.trim() || env?.ZNOTE_SERVER_HUB?.trim() ||
        env?.ZLOFT_SPACE?.trim() || env?.ZNOTE_SPACE?.trim(),
      )
      for (const sc of matched) {
        if (!sc.effectiveHome) return { ambiguous: true, hubs: [], reason: 'home_indeterminate' }
        const mergedRes = computeEffectiveHubForEnvDetailed({ ...env, ...sc.env }, sc.effectiveHome, platform)
        if (mergedRes.status !== 'resolved') return { ambiguous: true, hubs: [], reason: 'hub_indeterminate' }
        recordHub(mergedRes.hub)
        const hasConfigExplicit = Boolean(
          sc.env?.ZLOFT_SERVER_HUB?.trim() || sc.env?.ZNOTE_SERVER_HUB?.trim() ||
          sc.env?.ZLOFT_SPACE?.trim() || sc.env?.ZNOTE_SPACE?.trim(),
        )
        if (hasConfigExplicit) {
          const ownRes = computeEffectiveHubForEnvDetailed(sc.env, sc.effectiveHome, platform)
          if (ownRes.status !== 'resolved') return { ambiguous: true, hubs: [], reason: 'hub_indeterminate' }
          recordHub(ownRes.hub)
          if (hasInheritedExplicit) recordHub(inheritedRes.hub)
        }
      }
    }

    const list = [...effective.values()]
    if (list.length === 1) return { ambiguous: false, hub: list[0] }
    return { ambiguous: true, hubs: list }
  }

  function hasConflictingHomeOverride(serverName) {
    if (hubDiscoveryIndeterminate) return true
    const normalizedTarget = serverName.toLowerCase().startsWith('znote') ? 'znote-ssh' : 'zloft-ssh'
    const matched = serverConfigs.filter(sc => sc.name === normalizedTarget)
    for (const sc of matched) {
      if (!sc.effectiveHome) return true
      if (normalizeComparePath(sc.effectiveHome, platform) !== normalizedHome) return true
    }
    return false
  }

  let protectedCache = null

  function getProtectedState() {
    if (protectedCache) return protectedCache

    const secretLexical = new Set()
    const secretCanonical = new Set()
    const secretInodes = new Set()
    let secretInspectError = hubDiscoveryIndeterminate

    const configLexical = new Set()
    const configCanonical = new Set()
    const configInodes = new Set()
    let configInspectError = hubDiscoveryIndeterminate

    const registerCandidate = (filePath, kind) => {
      const lexSet = kind === 'secret' ? secretLexical : configLexical
      const canSet = kind === 'secret' ? secretCanonical : configCanonical
      const inoSet = kind === 'secret' ? secretInodes : configInodes
      lexSet.add(normalizeComparePath(filePath, platform))
      if (skipDiskConfigDiscovery) return
      let lst
      try {
        lst = fs.lstatSync(filePath, { bigint: true })
      } catch (err) {
        if (!isMissingErr(err)) {
          if (kind === 'secret') secretInspectError = true
          else configInspectError = true
        }
        return
      }
      try {
        const st = lst.isSymbolicLink() ? fs.statSync(filePath, { bigint: true }) : lst
        inoSet.add(`${st.dev}:${st.ino}`)
        const real = fs.realpathSync.native(filePath)
        canSet.add(normalizeComparePath(real, platform))
      } catch (err) {
        if (lst.isSymbolicLink() || !isMissingErr(err)) {
          if (kind === 'secret') secretInspectError = true
          else configInspectError = true
        }
      }
    }

    for (const hub of allCandidateHubs) {
      registerCandidate(pl.join(hub, 'password-book.local.json'), 'secret')
      registerCandidate(pl.join(hub, '.vault.key'), 'secret')
      registerCandidate(pl.join(hub, 'known_hosts'), 'config')
    }
    for (const h of allCandidateHomes) {
      registerCandidate(pl.join(h, '.ssh', 'known_hosts'), 'config')
    }

    for (const f of hooksFiles) registerCandidate(f, 'config')
    for (const f of mcpFiles) registerCandidate(f, 'config')
    for (const name of LEGACY_SCRIPT_NAMES) registerCandidate(pl.join(dirs.scriptsDir, name), 'config')

    const logDirs = new Set([dirs.logsDir, pl.join(dirs.configDir, 'logs')])
    for (const ld of logDirs) {
      registerCandidate(pl.join(ld, 'zloft_ssh_guard.log'), 'config')
      registerCandidate(pl.join(ld, 'last_pending_cmd.sh'), 'config')
    }

    const { realGuardDir, files: guardFiles } = collectGuardDirFiles(guardDir)
    const guardDirNorm = normalizeComparePath(realGuardDir, platform)
    for (const gf of guardFiles) registerCandidate(gf, 'config')

    protectedCache = {
      secretLexical,
      secretCanonical,
      secretInodes,
      secretInspectError,
      configLexical,
      configCanonical,
      configInodes,
      configInspectError,
      guardDirNorm,
    }
    return protectedCache
  }

  return {
    dirs,
    home,
    platform,
    hooksFiles,
    mcpFiles,
    hubDiscoveryIndeterminate,
    allCandidateHubs: [...allCandidateHubs],
    resolveDisplayHub,
    hasConflictingHomeOverride,
    getProtectedState,
  }
}

/**
 * Three-state file sensitivity check for Antigravity:
 *   confirmed_secret -> always deny
 *   indeterminate    -> always deny (never allow based on nlink === 1n or missing target)
 *   confirmed_safe   -> allow
 */
export function checkAntigravityPath(rawPath, {
  mode,
  event = {},
  ctx,
  serverName = 'zloft-ssh',
}) {
  const { platform, home } = ctx
  const pl = pathLib(platform)
  const isTransfer = mode === 'transfer_download' || mode === 'transfer_upload'
  const isWrite = mode === 'write' || mode === 'transfer_download'

  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    return { status: 'indeterminate', decision: 'deny', reason: '无效文件路径' }
  }
  const target = isTransfer ? rawPath.trim() : rawPath
  if (!target) {
    return { status: 'indeterminate', decision: 'deny', reason: '文件路径为空' }
  }

  const form = classifyPathForm(target, platform)
  if (form === 'device' || form === 'unc') {
    return { status: 'indeterminate', decision: 'deny', reason: '禁止访问网络或设备路径' }
  }
  if (form === 'drive_relative' || form === 'root_relative') {
    return { status: 'indeterminate', decision: 'deny', reason: '禁止使用 Windows 驱动器相对或根相对路径，请提供完整绝对路径' }
  }

  let absPath
  if (isTransfer) {
    if (form !== 'absolute' && form !== 'home') {
      return { status: 'indeterminate', decision: 'deny', reason: '远程文件传输必须使用绝对路径或 ~/ 路径（MCP 服务端工作目录与当前会话可能不同）' }
    }
    if (form === 'home' && ctx.hasConflictingHomeOverride(serverName)) {
      return { status: 'indeterminate', decision: 'deny', reason: '检测到 MCP 配置覆盖了不同的 HOME/USERPROFILE 或无法确认配置，请改用显式绝对路径' }
    }
    absPath = pl.resolve(expandHomeForPlatform(target, platform, home))
  } else if (form === 'relative') {
    const baseDir = resolveTrustedBaseDir(event, platform)
    if (!baseDir) {
      return { status: 'indeterminate', decision: 'deny', reason: '缺少唯一可信工作目录，无法安全解析相对路径，请使用绝对路径' }
    }
    absPath = pl.resolve(baseDir, target)
  } else {
    absPath = pl.resolve(expandHomeForPlatform(target, platform, home))
  }

  // 1. Lexical basename check (secret first).
  const rawNameKind = classifyByName(target, platform) || classifyByName(absPath, platform)
  if (rawNameKind === 'secret') {
    return { status: 'confirmed_secret', decision: 'deny', reason: '禁止读取、修改或传输 ZLoft 密码簿和密钥文件' }
  }

  // 2. Resolve canonical real path without swallowing EACCES/ELOOP.
  let resolvedPath
  try {
    resolvedPath = canonicalPath(absPath)
  } catch {
    return { status: 'indeterminate', decision: 'deny', reason: '无法安全解析本地文件路径，已保守拒绝' }
  }

  const canNameKind = classifyByName(resolvedPath, platform)
  if (canNameKind === 'secret') {
    return { status: 'confirmed_secret', decision: 'deny', reason: '禁止读取、修改或传输 ZLoft 密码簿和密钥文件' }
  }

  const state = ctx.getProtectedState()
  const absNorm = normalizeComparePath(absPath, platform)
  const canNorm = normalizeComparePath(resolvedPath, platform)

  // 3. Unconditional lexical & canonical path match against secret set (covers symlinked credentials with nlink === 1n).
  if (state.secretLexical.has(absNorm) || state.secretCanonical.has(canNorm)) {
    return { status: 'confirmed_secret', decision: 'deny', reason: '禁止读取、修改或传输 ZLoft 密码簿和密钥文件' }
  }

  // 4. Stat target with BigInt to verify identity (distinguish ENOENT from EACCES/ELOOP).
  let targetStat = null
  try {
    targetStat = fs.statSync(resolvedPath, { bigint: true })
  } catch (err) {
    if (!isMissingErr(err)) {
      return { status: 'indeterminate', decision: 'deny', reason: '无法读取目标文件身份，已保守拒绝' }
    }
  }

  if (targetStat && state.secretInodes.has(`${targetStat.dev}:${targetStat.ino}`)) {
    return { status: 'confirmed_secret', decision: 'deny', reason: '禁止通过链接别名访问 ZLoft 密码簿或密钥文件' }
  }
  if (state.secretInspectError) {
    return { status: 'indeterminate', decision: 'deny', reason: '凭据配置或文件身份核验存在不确定状态，已保守拒绝' }
  }

  // Upload and read_file only block secrets (and indeterminate identity failures).
  if (!isWrite) {
    return { status: 'confirmed_safe', decision: 'allow', reason: null }
  }

  // 5. Write/download config & guard self-protection.
  if (rawNameKind === 'config' || canNameKind === 'config') {
    return { status: 'confirmed_secret', decision: 'deny', reason: '禁止修改或覆盖受保护的安全配置、安检文件或审计日志' }
  }
  const sep = platform === 'win32' ? '\\' : '/'
  const inGuardDir = canNorm === state.guardDirNorm || canNorm.startsWith(state.guardDirNorm + sep)
  if (inGuardDir || state.configLexical.has(absNorm) || state.configCanonical.has(canNorm)) {
    return { status: 'confirmed_secret', decision: 'deny', reason: '禁止修改或覆盖受保护的安全配置、安检模块或审计日志' }
  }
  if (targetStat && state.configInodes.has(`${targetStat.dev}:${targetStat.ino}`)) {
    return { status: 'confirmed_secret', decision: 'deny', reason: '禁止通过硬链接修改受保护的安全配置或安检文件' }
  }
  if (state.configInspectError) {
    return { status: 'indeterminate', decision: 'deny', reason: '受保护配置文件身份核验存在不确定状态，已保守拒绝' }
  }
  if (targetStat && mode === 'transfer_download' && targetStat.nlink > 1n) {
    return { status: 'indeterminate', decision: 'deny', reason: '禁止将远端文件下载覆盖多硬链接目标文件' }
  }

  return { status: 'confirmed_safe', decision: 'allow', reason: null }
}
