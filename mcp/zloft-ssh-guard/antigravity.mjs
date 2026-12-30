import fs from 'node:fs'
import path from 'node:path'
import tty from 'node:tty'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Zero-business-dependency Supervisor for Antigravity hooks.
// Runs antigravity-core.mjs in an isolated child process with a hard 4s SIGKILL budget,
// parses and strictly validates the complete JSON protocol payload, and guarantees a
// single valid JSON object on stdout with exit code 0 (never fail-open).

const ALLOWED_DECISIONS = new Set(['allow', 'deny', 'ask', 'force_ask'])
const CORE_ENTRY = path.join(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), 'antigravity-core.mjs')

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function validateProtocolPayload(mode, parsed) {
  if (!isPlainObject(parsed)) return null

  if (mode === 'pre_tool_use') {
    const keys = Object.keys(parsed)
    for (const key of keys) {
      if (key !== 'decision' && key !== 'reason') return null
    }
    if (typeof parsed.decision !== 'string' || !ALLOWED_DECISIONS.has(parsed.decision)) return null
    if (Object.hasOwn(parsed, 'reason') && typeof parsed.reason !== 'string') return null
    return Object.hasOwn(parsed, 'reason')
      ? { decision: parsed.decision, reason: parsed.reason }
      : { decision: parsed.decision }
  }

  if (mode === 'session_start') {
    const keys = Object.keys(parsed)
    if (keys.length !== 1 || keys[0] !== 'injectSteps') return null
    if (!Array.isArray(parsed.injectSteps) || parsed.injectSteps.length === 0) return null
    const rebuiltSteps = []
    for (const step of parsed.injectSteps) {
      if (!isPlainObject(step)) return null
      const stepKeys = Object.keys(step)
      if (stepKeys.length !== 1 || stepKeys[0] !== 'systemMessage') return null
      const sm = step.systemMessage
      if (!isPlainObject(sm)) return null
      const smKeys = Object.keys(sm)
      for (const k of smKeys) {
        if (k !== 'systemMessage' && k !== 'metadata') return null
      }
      if (typeof sm.systemMessage !== 'string') return null
      const rebuiltSm = { systemMessage: sm.systemMessage }
      if (Object.hasOwn(sm, 'metadata')) {
        if (!isPlainObject(sm.metadata)) return null
        const metaKeys = Object.keys(sm.metadata)
        for (const mk of metaKeys) {
          if (mk !== 'user_markdown') return null
        }
        const rebuiltMeta = {}
        if (Object.hasOwn(sm.metadata, 'user_markdown')) {
          if (typeof sm.metadata.user_markdown !== 'string') return null
          rebuiltMeta.user_markdown = sm.metadata.user_markdown
        }
        rebuiltSm.metadata = rebuiltMeta
      }
      rebuiltSteps.push({ systemMessage: rebuiltSm })
    }
    return { injectSteps: rebuiltSteps }
  }

  if (mode === 'self_test') {
    if (parsed.ok === true && parsed.protocol === 'zloft-ssh-guard' && parsed.version === 1) {
      return { ok: true, protocol: 'zloft-ssh-guard', version: 1 }
    }
    return null
  }

  return null
}

function fallbackResponse(mode, detail = '') {
  if (mode === 'self_test') {
    return {
      exitCode: 1,
      payload: {
        ok: false,
        protocol: 'zloft-ssh-guard',
        version: 1,
        error: detail || 'supervisor check failed',
      },
    }
  }
  if (mode === 'session_start') {
    return {
      exitCode: 0,
      payload: {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '⛔ zloft-ssh-guard 远程安检核心加载失败：严禁执行任何远程变更、上传或取消任务，仅可做只读排查，请先提醒用户检查 ZLoft 安装完整性并重新配置 Hook。',
              metadata: {
                user_markdown: '⛔ **zloft-ssh 远程安检核心加载失败**：请检查 ZLoft 安装完整性并重新配置 Hook。',
              },
            },
          },
        ],
      },
    }
  }
  return {
    exitCode: 0,
    payload: {
      decision: 'deny',
      reason: 'ZLoft SSH 安检核心异常或响应无效，已拒绝执行，请检查 ZLoft 安装完整性。',
    },
  }
}

function detectMode(argv, stdinBuf) {
  if (argv.includes('--self-test')) return 'self_test'
  if (argv.includes('--session-start')) return 'session_start'
  try {
    if (stdinBuf && stdinBuf.length > 0) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(stdinBuf)
      if (text.trim()) {
        const parsed = JSON.parse(text)
        if (isPlainObject(parsed) && parsed.hookEventName === 'SessionStart') return 'session_start'
      }
    }
  } catch {
    // Malformed stdin is handled as pre_tool_use (fail-closed deny).
  }
  return 'pre_tool_use'
}

export function writeAllSync(fd, buf, { writeFn = fs.writeSync, maxRetries = 20, maxDurationMs = 200 } = {}) {
  let offset = 0
  let retries = 0
  const deadlineNs = process.hrtime.bigint() + BigInt(maxDurationMs) * 1_000_000n
  while (offset < buf.length) {
    try {
      const n = writeFn(fd, buf, offset, buf.length - offset)
      if (typeof n !== 'number' || n <= 0) {
        if (++retries > maxRetries || process.hrtime.bigint() > deadlineNs) {
          throw Error('stdout 写入停滞')
        }
        continue
      }
      offset += n
    } catch (err) {
      if (
        (err?.code === 'EAGAIN' || err?.code === 'EINTR') &&
        ++retries <= maxRetries &&
        process.hrtime.bigint() <= deadlineNs
      ) {
        continue
      }
      throw err
    }
  }
}

export function runSupervisor({
  coreEntry = CORE_ENTRY,
  argv = [],
  stdinBuf = Buffer.alloc(0),
  env = process.env,
  timeoutMs = 4000,
  nodeExecPath = process.execPath,
} = {}) {
  const mode = detectMode(argv, stdinBuf)
  try {
    const res = spawnSync(nodeExecPath, [coreEntry, ...argv], {
      input: stdinBuf,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    })

    if (res.error) {
      const code = res.error.code === 'ETIMEDOUT' ? 'timeout' : (res.error.code || 'spawn_error')
      return fallbackResponse(mode, code)
    }
    if (res.signal || res.status !== 0) {
      return fallbackResponse(mode, res.signal ? `signal:${res.signal}` : `exit:${res.status}`)
    }
    const rawOut = typeof res.stdout === 'string' ? res.stdout.trim() : ''
    if (!rawOut) return fallbackResponse(mode, 'empty_stdout')

    let parsed
    try {
      parsed = JSON.parse(rawOut)
    } catch {
      return fallbackResponse(mode, 'invalid_json')
    }

    const validated = validateProtocolPayload(mode, parsed)
    if (!validated) return fallbackResponse(mode, 'invalid_protocol_payload')

    return { exitCode: 0, payload: validated }
  } catch (err) {
    return fallbackResponse(mode, err?.message || 'supervisor_error')
  }
}

export function runSupervisorCli({
  coreEntry = CORE_ENTRY,
  argv = process.argv.slice(2),
  stdinBuf = Buffer.alloc(0),
  env = process.env,
  timeoutMs = 4000,
  writeFn = fs.writeSync,
} = {}) {
  const result = runSupervisor({
    coreEntry,
    argv,
    stdinBuf,
    env,
    timeoutMs,
  })
  try {
    writeAllSync(1, Buffer.from(JSON.stringify(result.payload) + '\n', 'utf8'), { writeFn })
    return result.exitCode
  } catch {
    // Never exit 0 if final stdout delivery failed (partial write / EAGAIN / closed pipe).
    return 1
  }
}

async function readStdinAll(maxBytes = 2 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw Error('stdin payload exceeds limit')
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total)
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  const cliArgv = process.argv.slice(2)
  let stdinBuf = Buffer.alloc(0)
  if (!cliArgv.includes('--self-test') && !tty.isatty(0)) {
    try {
      stdinBuf = await readStdinAll()
    } catch {
      stdinBuf = Buffer.alloc(0)
    }
  }
  process.exitCode = runSupervisorCli({
    coreEntry: CORE_ENTRY,
    argv: cliArgv,
    stdinBuf,
    env: process.env,
    timeoutMs: 4000,
  })
}
