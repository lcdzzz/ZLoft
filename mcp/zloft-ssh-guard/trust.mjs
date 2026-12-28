import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const label = 'zloft-ssh-guard'
export const TRUST_STATE_FILE = 'guard_trust_state.json'

const object = x => !!x && typeof x === 'object' && !Array.isArray(x)

export function ownedHook(h) {
  return object(h) && h.type === 'command' && h.statusMessage === label &&
    typeof h.command === 'string' && /[\\/]zloft-ssh-guard[\\/]guard\.mjs['"]$/.test(h.command)
}

export function findOwnedPreToolUse(config) {
  const groups = config?.hooks?.PreToolUse
  if (!Array.isArray(groups)) return null
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const group = groups[groupIndex]
    if (!object(group) || !Array.isArray(group.hooks)) continue
    for (let hookIndex = 0; hookIndex < group.hooks.length; hookIndex++) {
      const handler = group.hooks[hookIndex]
      if (ownedHook(handler)) return { groupIndex, hookIndex, group, handler }
    }
  }
  return null
}

function normalizePath(filePath, win = process.platform === 'win32') {
  const slashes = String(filePath).replaceAll('\\', '/').replace(/\/+/g, '/')
  return win ? slashes.toLowerCase() : slashes
}

export function hookStateKey(hooksFile, event, groupIndex, hookIndex, win = process.platform === 'win32') {
  return `${normalizePath(hooksFile, win)}:${event}:${groupIndex}:${hookIndex}`
}

function parseTomlString(raw) {
  const value = raw.trim()
  if (value.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/.exec(value)
    if (m) return JSON.parse(m[1])
  } else if (value.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'\s*(?:#.*)?$/.exec(value)
    if (m) return m[1].replaceAll("''", "'")
  }
  return null
}

function parseHooksStateSection(line) {
  const m = /^\[\s*hooks\.state\.(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')\s*\](?:\s*#.*)?$/.exec(line)
  if (!m) return null
  if (m[1] !== undefined) {
    try { return JSON.parse('"' + m[1] + '"') } catch { return null }
  }
  return m[2].replaceAll("''", "'")
}

export function readHookTrustState(root, hooksFile, groupIndex, hookIndex, win = process.platform === 'win32') {
  const file = path.join(root, 'config.toml')
  const st = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!st || !st.isFile()) return { found: false, enabled: true, trustedHash: null }
  const target = hookStateKey(hooksFile, 'pre_tool_use', groupIndex, hookIndex, win)
  let inTarget = false
  let found = false
  let enabled = true
  let trustedHash = null
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      const sectionKey = parseHooksStateSection(line)
      inTarget = sectionKey !== null && normalizePath(sectionKey, win) === target
      if (inTarget) found = true
      continue
    }
    if (!inTarget) continue
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line)
    if (!kv) continue
    const [, key, rhs] = kv
    if (key === 'enabled') {
      const boolVal = rhs.replace(/\s+#.*$/, '').trim()
      if (boolVal === 'false') enabled = false
      else if (boolVal === 'true') enabled = true
    } else if (key === 'trusted_hash') {
      const parsed = parseTomlString(rhs)
      if (parsed) trustedHash = parsed
    }
  }
  return { found, enabled, trustedHash }
}

export function readStaleTrustState(logs) {
  try {
    const file = path.join(logs, TRUST_STATE_FILE)
    const st = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!st || !st.isFile() || st.nlink !== 1) return null
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!object(data) || typeof data.key !== 'string' || typeof data.staleHash !== 'string') return null
    return data
  } catch {
    return null
  }
}

export function writeStaleTrustState(logs, data) {
  fs.mkdirSync(logs, { recursive: true, mode: 0o700 })
  if (fs.lstatSync(logs).isSymbolicLink()) throw Error('不允许日志目录为符号链接')
  const file = path.join(logs, TRUST_STATE_FILE)
  const existing = fs.lstatSync(file, { throwIfNoEntry: false })
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw Error('拒绝替换链接或非普通文件')
  const temp = path.join(logs, `${TRUST_STATE_FILE}.${randomUUID()}.tmp`)
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  try { fs.renameSync(temp, file) }
  catch (err) { if (fs.existsSync(temp)) fs.unlinkSync(temp); throw err }
}

export function clearStaleTrustState(logs) {
  try {
    const file = path.join(logs, TRUST_STATE_FILE)
    const st = fs.lstatSync(file, { throwIfNoEntry: false })
    if (st?.isFile()) fs.unlinkSync(file)
  } catch { /* best effort on uninstall */ }
}

export function preToolUseTrustIssue(dirs, win = process.platform === 'win32') {
  const hooksFile = path.join(dirs.root, 'hooks.json')
  try {
    const st = fs.lstatSync(hooksFile, { throwIfNoEntry: false })
    if (!st || !st.isFile()) return 'missing_hook'
    const config = JSON.parse(fs.readFileSync(hooksFile, 'utf8'))
    const pre = findOwnedPreToolUse(config)
    if (!pre) return 'missing_hook'
    const trust = readHookTrustState(dirs.root, hooksFile, pre.groupIndex, pre.hookIndex, win)
    if (!trust.enabled) return 'disabled'
    if (!trust.trustedHash) return 'untrusted'
    const stale = readStaleTrustState(dirs.logs)
    const expectedKey = hookStateKey(hooksFile, 'pre_tool_use', pre.groupIndex, pre.hookIndex, win)
    if (stale && normalizePath(stale.key, win) === expectedKey && stale.staleHash === trust.trustedHash) {
      return 'stale_trust'
    }
    return null
  } catch {
    return 'untrusted'
  }
}
