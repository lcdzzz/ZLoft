import fs from 'node:fs'
import { exists, legacy, expandHome } from './hub.js'
export { expandHome, resolveWorkspaceRoot } from './hub.js'
import path from 'node:path'
import yaml from 'js-yaml'
import { defaultKnownHostsPath, normalizeHostKeyPolicy, type HostKeyPolicy } from './knownHosts.js'
import { decryptBookPayload, isEncryptedEnvelope, type VaultStatus } from './vault.js'

export type ServerEnv = string
export type ServerAuthType = 'password' | 'key' | 'agent'

export interface ServerFrontmatter {
  id: string
  name: string
  env: ServerEnv
  host: string
  port: number
  username: string
  auth_type: ServerAuthType
  credential_id?: string
  private_key_path?: string
  jump_host?: string
  host_key_policy: HostKeyPolicy
  default_dir?: string
  tags: string[]
}

export interface ServerManifest extends ServerFrontmatter {
  body: string
  manifest_path: string
  absolute_path: string
  services_summary: string[]
}

export interface PasswordBookEntry {
  id: string
  title: string
  username: string
  password: string
  hostHint?: string
  note?: string
  updatedAt?: string
}

export interface PasswordBookFile {
  version: number
  updatedAt?: string
  entries: PasswordBookEntry[]
  vaultStatus?: VaultStatus
}

export function normalizeAuthType(value: unknown): ServerAuthType {
  const s = String(value ?? 'password').trim().toLowerCase()
  if (s === 'key' || s === 'private_key' || s === 'privatekey') return 'key'
  if (s === 'agent' || s === 'ssh-agent' || s === 'ssh_agent') return 'agent'
  return 'password'
}

export function splitFrontmatter(raw: string): { frontmatter: Record<string, unknown> | null; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/^\uFEFF/, '')
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: null, body: normalized }
  }
  const endIndex = normalized.indexOf('\n---\n', 4)
  const endAtEof = endIndex === -1 && normalized.endsWith('\n---')
    ? normalized.length - 4
    : -1
  const closing = endIndex !== -1 ? endIndex : endAtEof
  if (closing === -1) {
    return { frontmatter: null, body: normalized }
  }

  const yamlText = normalized.slice(4, closing)
  const body = endIndex !== -1 ? normalized.slice(endIndex + 5) : ''
  try {
    const parsed = yaml.load(yamlText)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { frontmatter: parsed as Record<string, unknown>, body }
    }
  } catch {
    // Fall through if YAML is invalid
  }
  return { frontmatter: null, body: normalized }
}

export function extractServicesSummary(body: string): string[] {
  const summaries: string[] = []
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  let inTable = false
  let skippedSeparator = false

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line.startsWith('|')) {
      inTable = false
      skippedSeparator = false
      continue
    }
    const cells = line
      .split('|')
      .slice(1, -1)
      .map(cell => cell.trim())
    if (cells.length < 2) continue

    const isSeparator = cells.every(cell => /^:?-{2,}:?$/.test(cell))
    if (isSeparator) {
      inTable = true
      skippedSeparator = true
      continue
    }
    if (!inTable) {
      // Header line
      inTable = true
      skippedSeparator = false
      continue
    }
    if (!skippedSeparator) continue

    const serviceName = cells[0]?.replace(/`/g, '').trim()
    const jarPath = cells[1]?.replace(/`/g, '').trim()
    const port = cells[2]?.replace(/`/g, '').trim()
    const localProject = cells[3]?.replace(/`/g, '').trim()
    if (!serviceName || serviceName === '-' || serviceName === '示例服务') continue

    const parts = [serviceName]
    if (localProject && localProject !== '-') parts.push(`-> ${localProject}`)
    if (port && port !== '-') parts.push(`(${port})`)
    else if (jarPath && jarPath !== '-') parts.push(`[${path.basename(jarPath)}]`)
    summaries.push(parts.join(' '))
  }
  return summaries
}

function normalizeEnv(value: unknown): ServerEnv {
  const s = String(value ?? '生产').trim()
  return s || '生产'
}

function normalizeTags(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(item => String(item).trim()).filter(Boolean)
  }
  if (typeof value === 'string') {
    return value.split(',').map(item => item.trim()).filter(Boolean)
  }
  return []
}

function validateEntries(input: unknown): PasswordBookEntry[] {
  const ids = new Set<string>()
  if (!Array.isArray(input)) throw new Error('密码簿条目格式错误')
  for (const e of input) {
    if (!e || Object.keys(e).some(k => !['id','username','title','password','note','updatedAt','hostHint'].includes(k)) ||
        !['id','username','title','password'].every(k => typeof e[k] === 'string') ||
        !['note','updatedAt','hostHint'].every(k => e[k] == null || typeof e[k] === 'string') ||
        !e.id.trim() || ids.has(e.id)) throw new Error('密码簿条目无效或 ID 重复')
    ids.add(e.id)
  }
  return input
}

export function loadPasswordBook(root: string, _strict = true): PasswordBookFile {
  const candidates = [root, path.join(root,'.zloft'), path.join(root,legacy)]
    .filter(dir => dir === root || exists(dir))
    .map(dir => path.join(dir,'password-book.local.json')).filter(exists)
  if (candidates.length > 1) console.error('存在多个密码簿，按根目录、新目录、旧目录顺序读取，不合并')
  if (!candidates.length) return {version:2, entries:[]}
  const file = candidates[0]
  let data
  try { data = JSON.parse(new TextDecoder('utf8',{ fatal:true }).decode(fs.readFileSync(file))) }
  catch { throw new Error('无法读取密码簿或 JSON 无效') }
  if (isEncryptedEnvelope(data)) {
    const plain = decryptBookPayload(data, path.dirname(file))
    let payload
    try { payload = JSON.parse(plain) } catch { throw new Error('密码簿载荷无效') }
    if (!payload || Object.keys(payload).some(k => k !== 'entries')) throw new Error('密码簿载荷含未知字段')
    return {version:2, updatedAt:data.updatedAt, entries:validateEntries(payload?.entries),
      vaultStatus:{encrypted:true, version:2, keyStorage:data.keyStorage}}
  }
  if (data?.version !== 1 || typeof data.updatedAt !== 'string' ||
      Object.keys(data).some(k => !['version','updatedAt','entries'].includes(k))) throw new Error('密码簿版本或结构无效')
  return {version:1, updatedAt:data.updatedAt, entries:validateEntries(data.entries),
    vaultStatus:{encrypted:false,version:1,keyStorage:'plaintext'}}
}

export function loadAllSecrets(workspaceRoot: string): string[] {
  return loadPasswordBook(workspaceRoot, false)
    .entries
    .map(entry => entry.password)
    .filter(pwd => typeof pwd === 'string' && pwd.length >= 4)
}

export function loadServerManifests(workspaceRoot: string): ServerManifest[] {
  const serversDir = path.join(workspaceRoot, 'servers')
  if (!fs.existsSync(serversDir)) {
    return []
  }

  let files: string[]
  try {
    files = fs.readdirSync(serversDir)
      .filter(name => name.endsWith('.md') && !name.startsWith('.'))
      .sort()
  } catch {
    return []
  }

  const manifests: ServerManifest[] = []
  for (const file of files) {
    const absolutePath = path.join(serversDir, file)
    try {
      const stat = fs.statSync(absolutePath)
      if (!stat.isFile()) continue
      const raw = fs.readFileSync(absolutePath, 'utf8')
      const { frontmatter, body } = splitFrontmatter(raw)
      if (!frontmatter) continue

      const id = String(frontmatter.id ?? path.basename(file, '.md')).trim()
      const host = String(frontmatter.host ?? '').trim()
      if (!id || !host) continue

      const portNum = Number(frontmatter.port ?? 22)
      const port = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : 22
      const authType = normalizeAuthType(frontmatter.auth_type)
      const credentialId = frontmatter.credential_id
        ? String(frontmatter.credential_id).trim()
        : undefined
      const privateKeyPath = frontmatter.private_key_path
        ? String(frontmatter.private_key_path).trim()
        : undefined
      const jumpHost = frontmatter.jump_host
        ? String(frontmatter.jump_host).trim()
        : undefined
      const hostKeyPolicy = normalizeHostKeyPolicy(frontmatter.host_key_policy)
      const defaultDir = frontmatter.default_dir
        ? String(frontmatter.default_dir).trim()
        : undefined

      manifests.push({
        id,
        name: String(frontmatter.name ?? id).trim() || id,
        env: normalizeEnv(frontmatter.env),
        host,
        port,
        username: String(frontmatter.username ?? '').trim(),
        auth_type: authType,
        credential_id: credentialId || undefined,
        private_key_path: privateKeyPath || undefined,
        jump_host: jumpHost || undefined,
        host_key_policy: hostKeyPolicy,
        default_dir: defaultDir || undefined,
        tags: normalizeTags(frontmatter.tags),
        body: body.trim(),
        manifest_path: `servers/${file}`,
        absolute_path: absolutePath,
        services_summary: extractServicesSummary(body),
      })
    } catch {
      // Skip unreadable or malformed file
    }
  }
  return manifests
}

export function hasReadyCredential(manifest: ServerManifest, credIds: Set<string>): boolean {
  if (manifest.auth_type === 'agent') {
    return Boolean(manifest.username)
  }
  if (manifest.auth_type === 'key') {
    if (!manifest.private_key_path) return false
    const resolved = path.resolve(expandHome(manifest.private_key_path))
    return fs.existsSync(resolved)
  }
  return Boolean(manifest.credential_id && credIds.has(manifest.credential_id))
}

export interface ResolvedHostConnection {
  manifest: ServerManifest
  username: string
  authType: ServerAuthType
  password?: string
  privateKey?: Buffer
  privateKeyPath?: string
  passphrase?: string
  agent?: string
  hostKeyPolicy: HostKeyPolicy
  knownHostsPath: string
  jump?: ResolvedHostConnection
}

export function findServerManifest(manifests: ServerManifest[], hostRef: string): ServerManifest | undefined {
  const query = hostRef.trim()
  if (!query) return undefined
  const lower = query.toLowerCase()
  return (
    manifests.find(item => item.id === query) ??
    manifests.find(item => item.id.toLowerCase() === lower) ??
    manifests.find(item => item.name === query) ??
    manifests.find(item => item.name.toLowerCase() === lower)
  )
}

function resolveHostConnectionInternal(
  workspaceRoot: string,
  manifests: ServerManifest[],
  book: PasswordBookFile,
  hostRef: string,
  visited: Set<string>,
): ResolvedHostConnection {
  const manifest = findServerManifest(manifests, hostRef)
  if (!manifest) {
    const available = manifests.map(item => `${item.name}(${item.id})`).join(', ') || '(暂无服务器配置)'
    throw new Error(`未找到服务器 "${hostRef}"。可用服务器: ${available}`)
  }

  if (visited.has(manifest.id)) {
    throw new Error(`检测到跳板机循环引用：${[...visited, manifest.id].join(' -> ')}`)
  }
  const nextVisited = new Set(visited)
  nextVisited.add(manifest.id)

  const cred = manifest.credential_id
    ? book.entries.find(item => item.id === manifest.credential_id)
    : undefined

  const username = manifest.username || cred?.username || ''
  if (!username) {
    throw new Error(`服务器 "${manifest.id}" 未配置登录用户名。`)
  }

  const knownHostsPath = defaultKnownHostsPath(workspaceRoot)
  let jump: ResolvedHostConnection | undefined
  if (manifest.jump_host) {
    jump = resolveHostConnectionInternal(workspaceRoot, manifests, book, manifest.jump_host, nextVisited)
  }

  if (manifest.auth_type === 'agent') {
    const sock = process.env.SSH_AUTH_SOCK?.trim() || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined)
    if (!sock) {
      throw new Error(
        `服务器 "${manifest.id}" 配置为 ssh-agent 认证，但当前环境未检测到 SSH_AUTH_SOCK。请先启动 ssh-agent 并通过 ssh-add 加载密钥。`,
      )
    }
    return {
      manifest,
      username,
      authType: 'agent',
      agent: sock,
      hostKeyPolicy: manifest.host_key_policy,
      knownHostsPath,
      jump,
    }
  }

  if (manifest.auth_type === 'key') {
    const rawKeyPath = manifest.private_key_path?.trim()
    if (!rawKeyPath) {
      throw new Error(`服务器 "${manifest.id}" 配置为私钥认证，但未指定 private_key_path。请在 ZLoft 服务器编辑页填写私钥文件路径。`)
    }
    const resolvedKeyPath = path.resolve(expandHome(rawKeyPath))
    if (!fs.existsSync(resolvedKeyPath) || !fs.statSync(resolvedKeyPath).isFile()) {
      throw new Error(`服务器 "${manifest.id}" 的私钥文件不存在或不可读: ${resolvedKeyPath}`)
    }
    const privateKey = fs.readFileSync(resolvedKeyPath)
    if (manifest.credential_id && !cred) {
      throw new Error(
        `服务器 "${manifest.id}" 绑定的私钥口令条目（credential_id=${manifest.credential_id}）在密码簿中未找到，请在 ZLoft 密码簿中核对。`,
      )
    }
    return {
      manifest,
      username,
      authType: 'key',
      privateKey,
      privateKeyPath: resolvedKeyPath,
      passphrase: cred?.password || undefined,
      hostKeyPolicy: manifest.host_key_policy,
      knownHostsPath,
      jump,
    }
  }

  // Default: password auth
  if (!cred) {
    throw new Error(
      `服务器 "${manifest.id}" (${manifest.name}) 尚未在本机密码簿中绑定有效密码` +
      (manifest.credential_id ? `（credential_id=${manifest.credential_id} 未找到）` : '（未配置 credential_id）') +
      '。请在 ZLoft「服务器 -> 密码簿」中补录。',
    )
  }
  if (!cred.password) {
    throw new Error(`密码簿条目 "${cred.id}" 的密码为空，请在 ZLoft 密码簿中补全。`)
  }

  return {
    manifest,
    username,
    authType: 'password',
    password: cred.password,
    hostKeyPolicy: manifest.host_key_policy,
    knownHostsPath,
    jump,
  }
}

export function resolveHostConnection(workspaceRoot: string, hostId: string): ResolvedHostConnection {
  const manifests = loadServerManifests(workspaceRoot)
  const book = loadPasswordBook(workspaceRoot, true)
  return resolveHostConnectionInternal(workspaceRoot, manifests, book, hostId, new Set())
}
