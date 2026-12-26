import { canonical, exists, legacy, setting } from './hub.js'
import { TextDecoder } from 'node:util'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type VaultKeyStorage = 'env' | 'macos-keychain' | 'keyfile'

export interface EncryptedBookEnvelope {
  version: 2
  cipher: 'aes-256-gcm'
  keyStorage: VaultKeyStorage
  updatedAt: string
  iv: string
  tag: string
  ciphertext: string
}

export interface VaultStatus {
  encrypted: boolean
  version: number
  keyStorage: VaultKeyStorage | 'plaintext'
}

const LEGACY_SERVICE = 'com.znote.vault' // legacy compatibility
const LEGACY_AAD = Buffer.from('znote-password-book-v2') // legacy compatibility
const KEYCHAIN_SERVICE = 'com.zloft.vault'
const AAD = Buffer.from('zloft-password-book-v2', 'utf8')
const KEY_FILE_NAME = '.vault.key'

function isTemporaryWorkspace(workspaceRoot: string): boolean {
  const norm = canonical(workspaceRoot)
  const candidates = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
  for (const base of candidates) {
    try {
      const resolvedBase = canonical(base)
      if (norm === resolvedBase || norm.startsWith(resolvedBase + path.sep)) {
        return true
      }
    } catch {
      // ignore
    }
  }
  return false
}

export function accounts(root: string): string[] {
  const real = canonical(root)
  const ids = new Set<string>()
  if (['.zloft', legacy].some((name) => canonical(path.join(os.homedir(), name)) === real)) ids.add('master-key')
  for (const p of [real, path.resolve(root)]) {
    for (const candidate of [
      p,
      p
        .split(path.sep)
        .map((c) => (c === '.zloft' ? legacy : c))
        .join(path.sep),
    ]) {
      ids.add('master-key:' + crypto.createHash('sha256').update(candidate).digest('hex').slice(0, 12))
    }
  }
  return [...ids]
}

function parseHex(raw: string): Buffer {
  const hex = raw.trim()
  if (!/^[a-f0-9]{64}$/i.test(hex)) throw new Error('主密钥格式无效')
  return Buffer.from(hex, 'hex')
}
function readKey(service: string, id: string) {
  let text: string
  try {
    text = execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-a', id, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    })
  } catch (error) {
    if ((error as { status?: number }).status === 44) return null
    throw new Error('钥匙串不可访问，请检查授权和锁定状态')
  }
  return parseHex(text)
}
export function resolveVaultKey(root: string): { key: Buffer; storage: VaultKeyStorage } {
  const env = setting('VAULT_KEY_HEX')
  if (env) return { key: parseHex(env), storage: 'env' }
  const backend = setting('VAULT_KEY_BACKEND')?.toLowerCase() || 'auto'
  if (!['file', 'auto', 'keychain', 'macos-keychain'].includes(backend)) throw new Error('未知密码簿密钥后端')
  if (process.platform === 'darwin' && backend !== 'file' && !isTemporaryWorkspace(root)) {
    let found: Buffer | null = null
    const ids = accounts(root)
    for (const service of [KEYCHAIN_SERVICE, LEGACY_SERVICE]) {
      for (const id of ids) {
        const key = readKey(service, id)
        if (!key) continue
        if (found && !found.equals(key)) throw new Error('新旧钥匙串主密钥冲突')
        found = key
      }
    }
    if (found) return { key: found, storage: 'macos-keychain' }
  }
  const file = path.join(root, KEY_FILE_NAME)
  if (!exists(file)) throw new Error('无法解密密码簿：未找到主密钥')
  return { key: parseHex(fs.readFileSync(file, 'utf8')), storage: 'keyfile' }
}

export function isEncryptedEnvelope(obj: unknown): obj is EncryptedBookEnvelope {
  if (!obj || typeof obj !== 'object') return false
  const rec = obj as Record<string, unknown>
  return (
    rec.version === 2 &&
    typeof rec.updatedAt === 'string' &&
    typeof rec.keyStorage === 'string' &&
    ['env', 'keyfile', 'macos-keychain'].includes(rec.keyStorage) &&
    rec.cipher === 'aes-256-gcm' &&
    typeof rec.iv === 'string' &&
    typeof rec.tag === 'string' &&
    typeof rec.ciphertext === 'string'
  )
}

function decode(value: string) {
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error('密码簿 Base64 格式错误')
  return bytes
}

export function decryptBookPayload(envelope: EncryptedBookEnvelope, root: string): string {
  if (!isEncryptedEnvelope(envelope)) throw new Error('密码簿信封无效')
  const iv = decode(envelope.iv)
  const tag = decode(envelope.tag)
  const ciphertext = decode(envelope.ciphertext)
  if (iv.length !== 12 || tag.length !== 16) throw new Error('密码簿 IV 或 Tag 长度错误')
  const { key } = resolveVaultKey(root)
  for (const aad of [AAD, LEGACY_AAD]) {
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(aad)
    cipher.setAuthTag(tag)
    let plain: Buffer
    try {
      plain = Buffer.concat([cipher.update(ciphertext), cipher.final()])
    } catch {
      continue
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(plain)
  }
  throw new Error('密码簿解密校验失败')
}
