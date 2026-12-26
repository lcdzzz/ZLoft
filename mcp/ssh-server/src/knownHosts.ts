import { assertWritable, exists } from './hub.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type HostKeyPolicy = 'tofu' | 'strict' | 'off'

export interface KnownHostRecord {
  hostPattern: string
  keyType: string
  keyBase64: string
  fingerprint: string
  source: string
  lineNumber: number
}

export interface HostKeyVerificationResult {
  trusted: boolean
  status: 'matched' | 'tofu_added' | 'skipped' | 'mismatch' | 'unknown_strict'
  keyType: string
  fingerprint: string
  expectedFingerprint?: string
  matchedSource?: string
  reason?: string
}

export function normalizeHostKeyPolicy(raw: unknown): HostKeyPolicy {
  const val = String(raw ?? 'tofu').trim().toLowerCase()
  if (val === 'strict' || val === 'off' || val === 'tofu') return val
  return 'tofu'
}

export function formatKnownHostTarget(host: string, port: number): string {
  const cleanHost = host.trim().toLowerCase()
  return port === 22 ? cleanHost : `[${cleanHost}]:${port}`
}

export function parseSshKeyType(keyBuf: Buffer): string {
  if (keyBuf.length < 4) return 'unknown'
  const len = keyBuf.readUInt32BE(0)
  if (len <= 0 || len > 128 || 4 + len > keyBuf.length) return 'unknown'
  return keyBuf.subarray(4, 4 + len).toString('ascii')
}

export function computeSha256Fingerprint(keyBuf: Buffer): string {
  const digest = crypto.createHash('sha256').update(keyBuf).digest('base64').replace(/=+$/, '')
  return `SHA256:${digest}`
}

function matchesHashedHostPattern(pattern: string, target: string): boolean {
  // OpenSSH hashed host format: |1|<base64_salt>|<base64_hmac_sha1>
  if (!pattern.startsWith('|1|')) return false
  const parts = pattern.split('|')
  if (parts.length !== 4) return false
  try {
    const salt = Buffer.from(parts[2], 'base64')
    const expected = Buffer.from(parts[3], 'base64')
    const actual = crypto.createHmac('sha1', salt).update(target).digest()
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

function matchesHostEntry(hostsField: string, host: string, port: number): boolean {
  const target = formatKnownHostTarget(host, port)
  const bareHost = host.trim().toLowerCase()
  const items = hostsField.split(',').map(s => s.trim()).filter(Boolean)
  for (const item of items) {
    if (item.startsWith('!')) continue
    if (item.startsWith('|1|')) {
      if (matchesHashedHostPattern(item, target)) return true
      if (port === 22 && matchesHashedHostPattern(item, bareHost)) return true
      continue
    }
    const lower = item.toLowerCase()
    if (lower === target) return true
    if (port === 22 && lower === bareHost) return true
  }
  return false
}

export function loadKnownHostRecords(filePath: string): KnownHostRecord[] {
  if (!fs.lstatSync(filePath,{throwIfNoEntry:false})) return []
  const raw = fs.readFileSync(filePath,'utf8')

  const records: KnownHostRecord[] = []
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx].trim()
    if (!line || line.startsWith('#')) continue
    const tokens = line.split(/\s+/)
    // Handle optional @cert-authority / @revoked markers
    let offset = 0
    if (tokens[0]?.startsWith('@')) {
      if (tokens[0] === '@revoked') continue
      offset = 1
    }
    const hostPattern = tokens[offset]
    const keyType = tokens[offset + 1]
    const keyBase64 = tokens[offset + 2]
    if (!hostPattern || !keyType || !keyBase64) continue
    try {
      const buf = Buffer.from(keyBase64, 'base64')
      if (buf.length < 8) continue
      records.push({
        hostPattern,
        keyType,
        keyBase64,
        fingerprint: computeSha256Fingerprint(buf),
        source: filePath,
        lineNumber: idx + 1,
      })
    } catch {
      // skip malformed line
    }
  }
  return records
}

export function defaultKnownHostsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, 'known_hosts')
}

export function appendKnownHost(
  filePath: string,
  host: string,
  port: number,
  keyType: string,
  keyBase64: string,
): void {
  assertWritable(path.dirname(filePath))
  exists(filePath)
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode:0o700 })
  const target = formatKnownHostTarget(host, port)
  const line = `${target} ${keyType} ${keyBase64}\n`
  let prefix = ''
  if (fs.existsSync(filePath)) {
    const current = fs.readFileSync(filePath, 'utf8')
    if (current.length > 0 && !current.endsWith('\n')) {
      prefix = '\n'
    }
  }
  fs.appendFileSync(filePath, prefix + line, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    // ignore
  }
}

export function removeKnownHost(filePath: string, host: string, port: number): number {
  assertWritable(path.dirname(filePath))
  if (!exists(filePath)) return 0
  const raw = fs.readFileSync(filePath, 'utf8')
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const kept: string[] = []
  let removed = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      kept.push(line)
      continue
    }
    const tokens = trimmed.split(/\s+/)
    const hostField = tokens[0]?.startsWith('@') ? tokens[1] : tokens[0]
    if (hostField && matchesHostEntry(hostField, host, port)) {
      removed += 1
      continue
    }
    kept.push(line)
  }
  if (removed > 0) {
    const nextContent = kept.join('\n').replace(/\n+$/, '') + (kept.some(Boolean) ? '\n' : '')
    fs.writeFileSync(filePath, nextContent, { encoding: 'utf8', mode: 0o600 })
  }
  return removed
}

export function verifyHostKey(params: {
  host: string
  port: number
  keyBuf: Buffer
  policy: HostKeyPolicy
  zloftKnownHostsPath: string
  includeSystemKnownHosts?: boolean
}): HostKeyVerificationResult {
  const { host, port, keyBuf, policy, zloftKnownHostsPath } = params
  const keyType = parseSshKeyType(keyBuf)
  const keyBase64 = keyBuf.toString('base64')
  const fingerprint = computeSha256Fingerprint(keyBuf)

  if (policy === 'off') {
    return { trusted: true, status: 'skipped', keyType, fingerprint }
  }

  const candidateFiles = [zloftKnownHostsPath]
  if (params.includeSystemKnownHosts !== false) {
    const sysPath = path.join(os.homedir(), '.ssh', 'known_hosts')
    if (path.resolve(sysPath) !== path.resolve(zloftKnownHostsPath) && fs.existsSync(sysPath)) {
      candidateFiles.push(sysPath)
    }
  }

  const matchingHostRecords: KnownHostRecord[] = []
  for (const file of candidateFiles) {
    for (const rec of loadKnownHostRecords(file)) {
      if (matchesHostEntry(rec.hostPattern, host, port)) {
        matchingHostRecords.push(rec)
      }
    }
  }

  // Exact match on key bytes (same host + same key)
  const exact = matchingHostRecords.find(rec => rec.keyBase64 === keyBase64)
  if (exact) {
    return {
      trusted: true,
      status: 'matched',
      keyType,
      fingerprint,
      matchedSource: exact.source,
    }
  }

  // Host exists in known_hosts (same key type or any stored key in ZLoft's known_hosts) -> MITM or host reinstalled!
  const sameTypeConflict = matchingHostRecords.find(rec => rec.keyType === keyType)
  const zloftConflict = matchingHostRecords.find(
    rec => path.resolve(rec.source) === path.resolve(zloftKnownHostsPath),
  )
  const conflict = sameTypeConflict ?? zloftConflict
  if (conflict) {
    const target = formatKnownHostTarget(host, port)
    return {
      trusted: false,
      status: 'mismatch',
      keyType,
      fingerprint,
      expectedFingerprint: conflict.fingerprint,
      matchedSource: conflict.source,
      reason:
        `SSH 主机指纹变更告警 (${target})！已记录指纹: ${conflict.fingerprint}（来源 ${conflict.source}:${conflict.lineNumber}），` +
        `当前远端指纹: ${fingerprint} (${keyType})。可能遭遇中间人攻击或服务器重装；若确认服务器合法重装，请在 ZLoft 服务器卡片点击「重置指纹」或清理该行后重试。`,
    }
  }

  // No existing entry for this host
  if (policy === 'strict') {
    const target = formatKnownHostTarget(host, port)
    return {
      trusted: false,
      status: 'unknown_strict',
      keyType,
      fingerprint,
      reason:
        `SSH 严格指纹校验拒绝了未知主机 ${target}（${keyType} ${fingerprint}）。` +
        `请先将该主机公钥添加到 ${zloftKnownHostsPath} 或 ~/.ssh/known_hosts，或将 host_key_policy 调整为 tofu。`,
    }
  }

  // TOFU: trust on first use and persist into ~/.zloft/known_hosts
  appendKnownHost(zloftKnownHostsPath, host, port, keyType, keyBase64)
  return {
    trusted: true,
    status: 'tofu_added',
    keyType,
    fingerprint,
    matchedSource: zloftKnownHostsPath,
  }
}
