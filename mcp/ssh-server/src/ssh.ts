import { assertWritable, exists, setting } from './hub.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2'
import { isBinaryBuffer, shellQuote } from './guard.js'
import {
  verifyHostKey,
  type HostKeyPolicy,
  type HostKeyVerificationResult,
} from './knownHosts.js'
import type { ResolvedHostConnection, ServerAuthType } from './store.js'

export interface SshEndpoint {
  host: string
  port: number
  username: string
  authType: ServerAuthType
  password?: string
  privateKey?: Buffer
  privateKeyPath?: string
  passphrase?: string
  agent?: string
  hostKeyPolicy: HostKeyPolicy
  knownHostsPath: string
  jump?: SshEndpoint
}

export function toSshEndpoint(conn: ResolvedHostConnection): SshEndpoint {
  return {
    host: conn.manifest.host,
    port: conn.manifest.port,
    username: conn.username,
    authType: conn.authType,
    password: conn.password,
    privateKey: conn.privateKey,
    privateKeyPath: conn.privateKeyPath,
    passphrase: conn.passphrase,
    agent: conn.agent,
    hostKeyPolicy: conn.hostKeyPolicy,
    knownHostsPath: conn.knownHostsPath,
    jump: conn.jump ? toSshEndpoint(conn.jump) : undefined,
  }
}

export interface ExecResult {
  exitCode: number
  signal: string | null
  stdout: string
  stderr: string
  durationMs: number
  reusedConnection?: boolean
}

export interface ProbeResult {
  ok: boolean
  latencyMs: number
  banner?: string
  osInfo?: string
  authType?: ServerAuthType
  viaJump?: string
  hostKeyStatus?: HostKeyVerificationResult['status']
  hostKeyFingerprint?: string
  error?: string
}

export interface RemoteReadOptions {
  remotePath: string
  mode: 'range' | 'tail' | 'grep'
  startLine?: number
  endLine?: number
  tailLines?: number
  pattern?: string
  contextLines?: number
  maxBytes: number
}

export interface RemoteReadResult {
  path: string
  mode: string
  content: string
  sizeBytes: number
  totalLines?: number
  returnedLines: number
  truncated: boolean
}

export interface TransferOptions {
  direction: 'upload' | 'download'
  localPath: string
  remotePath: string
  overwrite: boolean
}

export interface TransferResult {
  direction: 'upload' | 'download'
  localPath: string
  remotePath: string
  bytes: number
  localSha256: string
  remoteSha256: string | null
  verified: boolean
}

// ---------------------------------------------------------------- 连接池管理

interface ActiveSession {
  key: string
  client: Client
  banner: string
  hostKeyResult: HostKeyVerificationResult | null
  jumpRelease?: () => void
  inUse: number
  closed: boolean
  idleTimer: NodeJS.Timeout | null
  createdAt: number
  lastUsedAt: number
}

const DEFAULT_POOL_TTL_MS = 90_000
const activePool = new Map<string, ActiveSession>()
const inflightConnects = new Map<string, Promise<ActiveSession>>()

function resolvePoolTtlMs(): number {
  const raw = setting('SSH_POOL_TTL_MS')
  if (raw === undefined || raw.trim() === '') return DEFAULT_POOL_TTL_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_POOL_TTL_MS
  return Math.floor(parsed)
}

function endpointPoolKey(endpoint: SshEndpoint): string {
  const h = crypto.createHash('sha256')
  h.update([
    endpoint.host,
    String(endpoint.port),
    endpoint.username,
    endpoint.authType,
    endpoint.privateKeyPath ?? '',
    endpoint.agent ?? '',
    endpoint.hostKeyPolicy,
    endpoint.knownHostsPath,
  ].join('|'))
  if (endpoint.password) {
    h.update('|pwd:')
    h.update(crypto.createHash('sha256').update(endpoint.password).digest('hex'))
  }
  if (endpoint.privateKey) {
    h.update('|key:')
    h.update(crypto.createHash('sha256').update(endpoint.privateKey).digest('hex'))
  }
  if (endpoint.passphrase) {
    h.update('|pp:')
    h.update(crypto.createHash('sha256').update(endpoint.passphrase).digest('hex'))
  }
  if (endpoint.jump) {
    h.update('|jump:')
    h.update(endpointPoolKey(endpoint.jump))
  }
  return h.digest('hex')
}

function disposeSession(session: ActiveSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
  if (!session.closed) {
    session.closed = true
    try {
      session.client.end()
    } catch {
      // ignore
    }
  }
  if (activePool.get(session.key) === session) {
    activePool.delete(session.key)
  }
  if (session.jumpRelease) {
    const fn = session.jumpRelease
    session.jumpRelease = undefined
    fn()
  }
}

function releaseSession(session: ActiveSession, pooled: boolean): void {
  session.inUse = Math.max(0, session.inUse - 1)
  session.lastUsedAt = Date.now()

  if (!pooled || session.closed) {
    if (session.inUse === 0) {
      disposeSession(session)
    }
    return
  }

  const ttlMs = resolvePoolTtlMs()
  if (ttlMs <= 0) {
    if (session.inUse === 0) {
      disposeSession(session)
    }
    return
  }

  if (session.inUse === 0) {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => {
      if (session.inUse === 0) {
        disposeSession(session)
      }
    }, ttlMs)
    session.idleTimer.unref()
  }
}

export function closeAllPooledConnections(): void {
  for (const session of [...activePool.values()]) {
    disposeSession(session)
  }
  activePool.clear()
}

export function getPoolStats(): { activeConnections: number; inflight: number } {
  let activeConnections = 0
  for (const s of activePool.values()) {
    if (!s.closed) activeConnections += 1
  }
  return { activeConnections, inflight: inflightConnects.size }
}

// ---------------------------------------------------------------- SSH 握手与跳板隧道

function buildConnectConfig(
  endpoint: SshEndpoint,
  timeoutMs: number,
  onHostKeyChecked: (res: HostKeyVerificationResult) => void,
  sock?: ClientChannel,
): ConnectConfig {
  const cfg: ConnectConfig = {
    host: endpoint.host,
    port: endpoint.port,
    username: endpoint.username,
    readyTimeout: timeoutMs,
    keepaliveInterval: 15000,
    keepaliveCountMax: 3,
    hostVerifier: (rawKey: Buffer | string) => {
      const keyBuf = Buffer.isBuffer(rawKey) ? rawKey : Buffer.from(rawKey)
      try {
        const res = verifyHostKey({
          host: endpoint.host,
          port: endpoint.port,
          keyBuf,
          policy: endpoint.hostKeyPolicy,
          zloftKnownHostsPath: endpoint.knownHostsPath,
        })
        onHostKeyChecked(res)
        return res.trusted
      } catch (error) {
        onHostKeyChecked({ trusted:false, status:'mismatch', keyType:'unknown', fingerprint:'',
          reason: error instanceof Error ? error.message : '无法校验服务器指纹' })
        return false
      }
    },
    algorithms: {
      kex: [
        'curve25519-sha256',
        'curve25519-sha256@libssh.org',
        'ecdh-sha2-nistp256',
        'ecdh-sha2-nistp384',
        'ecdh-sha2-nistp521',
        'diffie-hellman-group-exchange-sha256',
        'diffie-hellman-group14-sha256',
        'diffie-hellman-group16-sha512',
        'diffie-hellman-group14-sha1',
        'diffie-hellman-group1-sha1',
      ],
      serverHostKey: [
        'ssh-ed25519',
        'ecdsa-sha2-nistp256',
        'ecdsa-sha2-nistp384',
        'ecdsa-sha2-nistp521',
        'rsa-sha2-512',
        'rsa-sha2-256',
        'ssh-rsa',
      ],
    },
  }

  if (sock) {
    cfg.sock = sock
  }

  if (endpoint.authType === 'key') {
    cfg.privateKey = endpoint.privateKey
    if (endpoint.passphrase) {
      cfg.passphrase = endpoint.passphrase
    }
  } else if (endpoint.authType === 'agent') {
    cfg.agent = endpoint.agent
    cfg.agentForward = false
  } else {
    cfg.password = endpoint.password
    cfg.tryKeyboard = true
  }

  return cfg
}

function friendlySshError(
  err: Error,
  endpoint: SshEndpoint,
  hostKeyResult: HostKeyVerificationResult | null,
): Error {
  if (hostKeyResult && !hostKeyResult.trusted && hostKeyResult.reason) {
    return new Error(hostKeyResult.reason)
  }
  const msg = err.message || String(err)
  if (/Host verification failed/i.test(msg)) {
    return new Error(`SSH 主机指纹校验失败 (${endpoint.host}:${endpoint.port})。`)
  }
  if (/Cannot parse privateKey|Encrypted private key detected|bad decrypt/i.test(msg)) {
    return new Error(
      `SSH 私钥解析失败（${endpoint.privateKeyPath ?? 'privateKey'}）：请确认私钥格式正确；若私钥已加密，请在 ZLoft 密码簿绑定对应的私钥口令（passphrase）。(${msg})`,
    )
  }
  if (/Timed out while waiting for handshake/i.test(msg) || /ETIMEDOUT/i.test(msg)) {
    return new Error(`连接 ${endpoint.host}:${endpoint.port} 超时，请检查 VPN、跳板机或端口是否可达。(${msg})`)
  }
  if (/ECONNREFUSED/i.test(msg)) {
    return new Error(`连接被拒绝 (${endpoint.host}:${endpoint.port})，请确认 SSH 服务端口是否正确。`)
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) {
    return new Error(`无法解析主机名 ${endpoint.host}，请检查域名或 VPN DNS 配置。`)
  }
  if (/All configured authentication methods failed/i.test(msg)) {
    if (endpoint.authType === 'key') {
      return new Error(`SSH 私钥认证失败（${endpoint.username}@${endpoint.host}），请确认远端 authorized_keys 已配置对应公钥。`)
    }
    if (endpoint.authType === 'agent') {
      return new Error(`SSH Agent 认证失败（${endpoint.username}@${endpoint.host}），请确认已通过 ssh-add 加载对应私钥。`)
    }
    return new Error(`SSH 认证失败（用户 ${endpoint.username}@${endpoint.host}），请检查 ZLoft 密码簿中的账号与密码是否正确。`)
  }
  return new Error(`SSH 连接失败 (${endpoint.host}:${endpoint.port}): ${msg}`)
}

function openJumpForwardChannel(
  jumpClient: Client,
  targetHost: string,
  targetPort: number,
): Promise<ClientChannel> {
  return new Promise<ClientChannel>((resolve, reject) => {
    jumpClient.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err, stream) => {
      if (err) {
        reject(new Error(`跳板机转发到 ${targetHost}:${targetPort} 失败: ${err.message}`))
      } else {
        resolve(stream)
      }
    })
  })
}

async function createRawSession(
  endpoint: SshEndpoint,
  timeoutMs: number,
  pooled: boolean,
): Promise<ActiveSession> {
  const key = endpointPoolKey(endpoint)

  let jumpSession: ActiveSession | null = null
  let forwardStream: ClientChannel | undefined
  if (endpoint.jump) {
    const acquiredJump = await acquireSession(endpoint.jump, timeoutMs, pooled)
    jumpSession = acquiredJump.session
    try {
      forwardStream = await openJumpForwardChannel(jumpSession.client, endpoint.host, endpoint.port)
    } catch (err) {
      releaseSession(jumpSession, pooled)
      throw err
    }
  }

  const client = new Client()
  let banner = ''
  let hostKeyResult: HostKeyVerificationResult | null = null

  const releaseJumpOnce = jumpSession
    ? (() => {
        let done = false
        const js = jumpSession
        const fsStream = forwardStream
        return () => {
          if (done) return
          done = true
          try {
            fsStream?.close()
          } catch {
            // ignore
          }
          releaseSession(js, pooled)
        }
      })()
    : undefined

  return new Promise<ActiveSession>((resolve, reject) => {
    let settled = false
    let sessionRef: ActiveSession | null = null

    const failConnect = (err: Error) => {
      if (settled) return
      settled = true
      try {
        client.end()
      } catch {
        // ignore
      }
      releaseJumpOnce?.()
      reject(friendlySshError(err, endpoint, hostKeyResult))
    }

    client.on('banner', text => {
      banner = String(text ?? '').trim()
    })

    if (endpoint.authType === 'password' && endpoint.password !== undefined) {
      const pwd = endpoint.password
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finishAuth) => {
        finishAuth(prompts.map(() => pwd))
      })
    }

    client.on('ready', () => {
      if (settled) return
      settled = true
      const session: ActiveSession = {
        key,
        client,
        banner,
        hostKeyResult,
        jumpRelease: releaseJumpOnce,
        inUse: 1,
        closed: false,
        idleTimer: null,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      }
      sessionRef = session
      if (pooled && resolvePoolTtlMs() > 0) {
        activePool.set(key, session)
      }
      resolve(session)
    })

    client.on('error', err => {
      if (!settled) {
        failConnect(err)
      } else if (sessionRef) {
        disposeSession(sessionRef)
      }
    })

    client.on('close', () => {
      if (!settled) {
        failConnect(new Error('SSH 连接在握手完成前意外关闭'))
      } else if (sessionRef) {
        disposeSession(sessionRef)
      }
    })

    client.on('end', () => {
      if (sessionRef) {
        disposeSession(sessionRef)
      }
    })

    try {
      client.connect(
        buildConnectConfig(
          endpoint,
          timeoutMs,
          res => { hostKeyResult = res },
          forwardStream,
        ),
      )
    } catch (syncErr) {
      failConnect(syncErr instanceof Error ? syncErr : new Error(String(syncErr)))
    }
  })
}

export interface AcquiredSshHandle {
  session: ActiveSession
  reused: boolean
  release: () => void
  invalidate: () => void
}

async function acquireSession(
  endpoint: SshEndpoint,
  timeoutMs: number,
  pooled: boolean,
): Promise<{ session: ActiveSession; reused: boolean }> {
  const key = endpointPoolKey(endpoint)
  const usePool = pooled && resolvePoolTtlMs() > 0

  if (usePool) {
    const existing = activePool.get(key)
    if (existing && !existing.closed) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer)
        existing.idleTimer = null
      }
      existing.inUse += 1
      existing.lastUsedAt = Date.now()
      return { session: existing, reused: true }
    }

    const inflight = inflightConnects.get(key)
    if (inflight) {
      const shared = await inflight
      if (!shared.closed) {
        if (shared.idleTimer) {
          clearTimeout(shared.idleTimer)
          shared.idleTimer = null
        }
        shared.inUse += 1
        shared.lastUsedAt = Date.now()
        return { session: shared, reused: true }
      }
    }

    const connectPromise = createRawSession(endpoint, timeoutMs, true)
    inflightConnects.set(key, connectPromise)
    try {
      const created = await connectPromise
      return { session: created, reused: false }
    } finally {
      if (inflightConnects.get(key) === connectPromise) {
        inflightConnects.delete(key)
      }
    }
  }

  const created = await createRawSession(endpoint, timeoutMs, false)
  return { session: created, reused: false }
}

export async function acquireSshHandle(
  endpoint: SshEndpoint,
  timeoutMs = 15000,
  pooled = true,
): Promise<AcquiredSshHandle> {
  const { session, reused } = await acquireSession(endpoint, timeoutMs, pooled)
  let released = false
  return {
    session,
    reused,
    release: () => {
      if (released) return
      released = true
      releaseSession(session, pooled)
    },
    invalidate: () => {
      if (!released) {
        released = true
        session.inUse = Math.max(0, session.inUse - 1)
      }
      disposeSession(session)
    },
  }
}

function isRetryablePoolError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /Not connected|Channel open failure|ECONNRESET|EPIPE|Socket closed|Connection lost/i.test(msg)
}

async function withSshClient<T>(
  endpoint: SshEndpoint,
  timeoutMs: number,
  fn: (client: Client, meta: { banner: string; hostKeyResult: HostKeyVerificationResult | null; reused: boolean }) => Promise<T>,
  options?: { pooled?: boolean },
): Promise<T> {
  const pooled = options?.pooled !== false
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const handle = await acquireSshHandle(endpoint, timeoutMs, pooled)
    try {
      const value = await fn(handle.session.client, {
        banner: handle.session.banner,
        hostKeyResult: handle.session.hostKeyResult,
        reused: handle.reused,
      })
      handle.release()
      return value
    } catch (err) {
      if (handle.reused && attempt === 0 && isRetryablePoolError(err)) {
        handle.invalidate()
        continue
      }
      if (isRetryablePoolError(err)) {
        handle.invalidate()
      } else {
        handle.release()
      }
      throw err
    }
  }
  throw new Error('SSH 执行失败')
}

function runChannelExec(client: Client, command: string, timeoutMs: number): Promise<ExecResult> {
  const startedAt = Date.now()
  return new Promise<ExecResult>((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) {
        reject(err)
        return
      }

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let settled = false

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          stream.close()
        } catch {
          // Ignore
        }
        reject(new Error(`远程命令执行超时（>${Math.round(timeoutMs / 1000)}s）`))
      }, timeoutMs)

      stream.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
      stream.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
      stream.on('error', (streamErr: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(streamErr)
      })
      stream.on('close', (code: number | null, signal: string | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          exitCode: typeof code === 'number' ? code : (signal ? 128 : 0),
          signal: signal ?? null,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          durationMs: Date.now() - startedAt,
        })
      })
    })
  })
}

function getSftp(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) reject(err)
      else resolve(sftp)
    })
  })
}

export async function probeHost(endpoint: SshEndpoint, timeoutMs = 10000): Promise<ProbeResult> {
  const startedAt = Date.now()
  try {
    return await withSshClient(
      endpoint,
      timeoutMs,
      async (client, meta) => {
        const res = await runChannelExec(client, 'uname -srm && hostname', Math.min(timeoutMs, 8000))
        const osInfo = res.stdout.trim().replace(/\n+/g, ' · ')
        return {
          ok: true,
          latencyMs: Date.now() - startedAt,
          banner: meta.banner || undefined,
          osInfo: osInfo || undefined,
          authType: endpoint.authType,
          viaJump: endpoint.jump ? `${endpoint.jump.username}@${endpoint.jump.host}:${endpoint.jump.port}` : undefined,
          hostKeyStatus: meta.hostKeyResult?.status,
          hostKeyFingerprint: meta.hostKeyResult?.fingerprint,
        }
      },
      { pooled: false },
    )
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      authType: endpoint.authType,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function execRemoteCommand(
  endpoint: SshEndpoint,
  command: string,
  workdir?: string,
  timeoutSec = 30,
): Promise<ExecResult> {
  const timeoutMs = Math.max(1, Math.min(timeoutSec, 300)) * 1000
  const fullCmd = workdir?.trim()
    ? `cd ${shellQuote(workdir.trim())} && ${command}`
    : command
  return withSshClient(endpoint, Math.min(timeoutMs, 15000), async (client, meta) => {
    const res = await runChannelExec(client, fullCmd, timeoutMs)
    return { ...res, reusedConnection: meta.reused }
  })
}

export async function inspectRemotePath(
  endpoint: SshEndpoint,
  targetPath: string,
  maxDepth = 2,
  maxEntries = 200,
): Promise<{ path: string; entries: string[]; truncated: boolean }> {
  const depth = Math.max(1, Math.min(maxDepth, 4))
  const limit = Math.max(10, Math.min(maxEntries, 500))
  const quoted = shellQuote(targetPath)
  const cmd = [
    `if [ ! -e ${quoted} ]; then echo "__MISSING__"; exit 2; fi`,
    `if [ -f ${quoted} ]; then ls -lh ${quoted}; else find ${quoted} -maxdepth ${depth} -printf '%y %s %TY-%Tm-%Td %TH:%TM %p\\n' 2>/dev/null || find ${quoted} -maxdepth ${depth} -ls; fi`,
  ].join('; ')

  const res = await execRemoteCommand(endpoint, cmd, undefined, 20)
  if (res.exitCode !== 0) {
    if (res.stdout.includes('__MISSING__')) {
      throw new Error(`远端路径不存在: ${targetPath}`)
    }
    throw new Error(`检查远端路径失败 (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`)
  }

  const lines = res.stdout
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .sort()

  const truncated = lines.length > limit
  return {
    path: targetPath,
    entries: truncated ? lines.slice(0, limit) : lines,
    truncated,
  }
}

export async function readRemoteFile(
  endpoint: SshEndpoint,
  options: RemoteReadOptions,
): Promise<RemoteReadResult> {
  const quoted = shellQuote(options.remotePath)
  return withSshClient(endpoint, 15000, async client => {
    const sftp = await getSftp(client)
    try {
      const stats = await new Promise<{ size: number; isDirectory: boolean }>((resolve, reject) => {
        sftp.stat(options.remotePath, (err, st) => {
          if (err) reject(new Error(`无法访问远端文件 ${options.remotePath}: ${err.message}`))
          else resolve({ size: st.size, isDirectory: st.isDirectory() })
        })
      })
      if (stats.isDirectory) {
        throw new Error(`${options.remotePath} 是目录，请改用 host_inspect 查看目录结构。`)
      }

      const headBuf = await new Promise<Buffer>((resolve, reject) => {
        sftp.open(options.remotePath, 'r', (openErr, handle) => {
          if (openErr) {
            reject(new Error(`无法打开远端文件 ${options.remotePath}: ${openErr.message}`))
            return
          }
          const readSize = Math.min(stats.size, 8192)
          if (readSize === 0) {
            sftp.close(handle, () => resolve(Buffer.alloc(0)))
            return
          }
          const buf = Buffer.alloc(readSize)
          sftp.read(handle, buf, 0, readSize, 0, (readErr, bytesRead) => {
            sftp.close(handle, () => {
              if (readErr) reject(readErr)
              else resolve(buf.subarray(0, bytesRead))
            })
          })
        })
      })

      if (isBinaryBuffer(headBuf)) {
        throw new Error(`远端文件 ${options.remotePath}（${stats.size} 字节）为二进制文件，已拒绝文本读取。`)
      }

      let cmd: string
      if (options.mode === 'tail') {
        const n = Math.max(1, Math.min(options.tailLines ?? 200, 2000))
        cmd = `tail -n ${n} ${quoted}`
      } else if (options.mode === 'grep') {
        if (!options.pattern?.trim()) {
          throw new Error('mode="grep" 时必须提供 pattern 参数。')
        }
        const ctx = Math.max(0, Math.min(options.contextLines ?? 3, 20))
        const pat = shellQuote(options.pattern)
        cmd = `grep -n -C ${ctx} -F -- ${pat} ${quoted} | head -n 500`
      } else {
        const start = Math.max(1, options.startLine ?? 1)
        const end = Math.max(start, options.endLine ?? start + 199)
        cmd = `sed -n '${start},${end}p' ${quoted}`
      }

      const res = await runChannelExec(client, cmd, 25000)
      if (res.exitCode !== 0 && !(options.mode === 'grep' && res.exitCode === 1)) {
        throw new Error(`读取文件失败 (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`)
      }

      const totalLinesRes = await runChannelExec(client, `wc -l < ${quoted}`, 10000).catch(() => null)
      const parsedTotal = totalLinesRes && totalLinesRes.exitCode === 0
        ? Number.parseInt(totalLinesRes.stdout.trim(), 10)
        : Number.NaN

      const rawBuf = Buffer.from(res.stdout, 'utf8')
      const truncated = rawBuf.length > options.maxBytes
      let text = res.stdout
      if (truncated) {
        let cut = options.maxBytes
        while (cut > 0 && (rawBuf[cut] & 0b1100_0000) === 0b1000_0000) cut -= 1
        text = rawBuf.subarray(0, cut).toString('utf8')
      }

      const returnedLines = text ? text.replace(/\r\n/g, '\n').split('\n').length : 0
      return {
        path: options.remotePath,
        mode: options.mode,
        content: text,
        sizeBytes: stats.size,
        totalLines: Number.isFinite(parsedTotal) ? parsedTotal : undefined,
        returnedLines,
        truncated,
      }
    } finally {
      try {
        sftp.end()
      } catch {
        // ignore
      }
    }
  })
}

async function sha256LocalFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function sha256RemoteFile(client: Client, remotePath: string): Promise<string | null> {
  const quoted = shellQuote(remotePath)
  const cmd = `(sha256sum ${quoted} 2>/dev/null || shasum -a 256 ${quoted} 2>/dev/null) | awk '{print $1}'`
  const res = await runChannelExec(client, cmd, 30000).catch(() => null)
  if (!res || res.exitCode !== 0) return null
  const hex = res.stdout.trim().split(/\s+/)[0]
  return /^[a-f0-9]{64}$/i.test(hex) ? hex.toLowerCase() : null
}

export async function transferRemoteFile(
  endpoint: SshEndpoint,
  options: TransferOptions,
): Promise<TransferResult> {
  const localPath = path.resolve(options.localPath)
  return withSshClient(endpoint, 15000, async client => {
    const sftp = await getSftp(client)
    try {
      const remoteExists = await new Promise<boolean>(resolve => {
        sftp.stat(options.remotePath, err => resolve(!err))
      })

      if (options.direction === 'upload') {
        if (!fs.existsSync(localPath) || !fs.statSync(localPath).isFile()) {
          throw new Error(`本地文件不存在或不是普通文件: ${localPath}`)
        }
        if (remoteExists && !options.overwrite) {
          throw new Error(`远端文件已存在且未开启覆盖（overwrite=false）: ${options.remotePath}`)
        }
        await new Promise<void>((resolve, reject) => {
          sftp.fastPut(localPath, options.remotePath, err => {
            if (err) reject(new Error(`上传失败: ${err.message}`))
            else resolve()
          })
        })
      } else {
        if (!remoteExists) {
          throw new Error(`远端文件不存在: ${options.remotePath}`)
        }
        assertWritable(path.dirname(localPath))
        if (exists(localPath) && !options.overwrite) {
          throw new Error(`本地目标文件已存在且未开启覆盖（overwrite=false）: ${localPath}`)
        }
        fs.mkdirSync(path.dirname(localPath), { recursive: true })
        await new Promise<void>((resolve, reject) => {
          sftp.fastGet(options.remotePath, localPath, err => {
            if (err) reject(new Error(`下载失败: ${err.message}`))
            else resolve()
          })
        })
      }

      const bytes = fs.statSync(localPath).size
      const [localSha256, remoteSha256] = await Promise.all([
        sha256LocalFile(localPath),
        sha256RemoteFile(client, options.remotePath),
      ])

      return {
        direction: options.direction,
        localPath,
        remotePath: options.remotePath,
        bytes,
        localSha256,
        remoteSha256,
        verified: Boolean(remoteSha256 && remoteSha256 === localSha256),
      }
    } finally {
      try {
        sftp.end()
      } catch {
        // ignore
      }
    }
  })
}
