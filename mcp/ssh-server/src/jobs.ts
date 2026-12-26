import crypto from 'node:crypto'
import type { ClientChannel } from 'ssh2'
import { shellQuote, truncateUtf8 } from './guard.js'
import { acquireSshHandle, type AcquiredSshHandle, type SshEndpoint } from './ssh.js'

export type JobStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out'

interface RingBufferState {
  buf: Buffer
  droppedBytes: number
  totalBytes: number
}

interface BackgroundJob {
  id: string
  host: string
  env: string
  command: string
  workdir: string | null
  status: JobStatus
  exitCode: number | null
  signal: string | null
  startedAt: number
  finishedAt: number | null
  timeoutSec: number
  stdout: RingBufferState
  stderr: RingBufferState
  stream: ClientChannel | null
  handle: AcquiredSshHandle | null
  timer: NodeJS.Timeout | null
  error?: string
}

export interface JobSummary {
  job_id: string
  host: string
  env: string
  command: string
  workdir: string | null
  status: JobStatus
  exit_code: number | null
  signal: string | null
  started_at: string
  finished_at: string | null
  duration_ms: number
  stdout_bytes: number
  stderr_bytes: number
  error?: string
}

const MAX_STREAM_BUFFER_BYTES = 512 * 1024
const MAX_RETAINED_FINISHED_JOBS = 50
const jobs = new Map<string, BackgroundJob>()

function appendRing(state: RingBufferState, chunk: Buffer): void {
  if (chunk.length === 0) return
  state.totalBytes += chunk.length
  const combined = state.buf.length === 0 ? chunk : Buffer.concat([state.buf, chunk])
  if (combined.length <= MAX_STREAM_BUFFER_BYTES) {
    state.buf = combined
  } else {
    const excess = combined.length - MAX_STREAM_BUFFER_BYTES
    state.buf = combined.subarray(excess)
    state.droppedBytes += excess
  }
}

function pruneOldFinishedJobs(): void {
  const finished = [...jobs.values()]
    .filter(j => j.status !== 'running')
    .sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt))
  while (finished.length > MAX_RETAINED_FINISHED_JOBS) {
    const oldest = finished.shift()
    if (oldest) jobs.delete(oldest.id)
  }
}

function summarizeJob(job: BackgroundJob): JobSummary {
  const end = job.finishedAt ?? Date.now()
  return {
    job_id: job.id,
    host: job.host,
    env: job.env,
    command: job.command,
    workdir: job.workdir,
    status: job.status,
    exit_code: job.exitCode,
    signal: job.signal,
    started_at: new Date(job.startedAt).toISOString(),
    finished_at: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
    duration_ms: Math.max(0, end - job.startedAt),
    stdout_bytes: job.stdout.totalBytes,
    stderr_bytes: job.stderr.totalBytes,
    error: job.error,
  }
}

function finalizeJob(
  job: BackgroundJob,
  status: JobStatus,
  exitCode: number | null,
  signal: string | null,
  error?: string,
): void {
  if (job.status !== 'running') return
  job.status = status
  job.exitCode = exitCode
  job.signal = signal
  job.finishedAt = Date.now()
  if (error) job.error = error
  if (job.timer) {
    clearTimeout(job.timer)
    job.timer = null
  }
  job.stream = null
  if (job.handle) {
    const h = job.handle
    job.handle = null
    h.release()
  }
  pruneOldFinishedJobs()
}

export async function startBackgroundJob(params: {
  endpoint: SshEndpoint
  hostId: string
  env: string
  command: string
  workdir?: string
  timeoutSec?: number
}): Promise<JobSummary> {
  const timeoutSec = Math.max(5, Math.min(params.timeoutSec ?? 600, 3600))
  const fullCmd = params.workdir?.trim()
    ? `cd ${shellQuote(params.workdir.trim())} && ${params.command}`
    : params.command

  const handle = await acquireSshHandle(params.endpoint, 15000, true)
  const jobId = `job-${crypto.randomBytes(4).toString('hex')}`

  const job: BackgroundJob = {
    id: jobId,
    host: params.hostId,
    env: params.env,
    command: params.command,
    workdir: params.workdir?.trim() || null,
    status: 'running',
    exitCode: null,
    signal: null,
    startedAt: Date.now(),
    finishedAt: null,
    timeoutSec,
    stdout: { buf: Buffer.alloc(0), droppedBytes: 0, totalBytes: 0 },
    stderr: { buf: Buffer.alloc(0), droppedBytes: 0, totalBytes: 0 },
    stream: null,
    handle,
    timer: null,
  }

  return new Promise<JobSummary>((resolve, reject) => {
    handle.session.client.exec(fullCmd, (err, stream) => {
      if (err) {
        handle.release()
        reject(new Error(`启动后台命令失败: ${err.message}`))
        return
      }

      job.stream = stream
      jobs.set(jobId, job)

      stream.on('data', (chunk: Buffer) => appendRing(job.stdout, chunk))
      stream.stderr.on('data', (chunk: Buffer) => appendRing(job.stderr, chunk))

      stream.on('error', (streamErr: Error) => {
        finalizeJob(job, 'failed', null, null, streamErr.message)
      })

      stream.on('close', (code: number | null, signal: string | null) => {
        const exitCode = typeof code === 'number' ? code : (signal ? 128 : 0)
        const nextStatus: JobStatus = exitCode === 0 ? 'completed' : 'failed'
        finalizeJob(job, nextStatus, exitCode, signal ?? null)
      })

      job.timer = setTimeout(() => {
        if (job.status !== 'running') return
        try {
          stream.signal('TERM')
        } catch {
          // ignore
        }
        try {
          stream.close()
        } catch {
          // ignore
        }
        finalizeJob(job, 'timed_out', null, 'TERM', `异步任务执行超时（>${timeoutSec}s）`)
      }, timeoutSec * 1000)
      job.timer.unref()

      resolve(summarizeJob(job))
    })
  })
}

export function listBackgroundJobs(filters?: { host?: string; status?: string }): JobSummary[] {
  const hostFilter = filters?.host?.trim().toLowerCase()
  const statusFilter = filters?.status?.trim().toLowerCase()
  return [...jobs.values()]
    .filter(j => {
      if (hostFilter && j.host.toLowerCase() !== hostFilter) return false
      if (statusFilter && j.status.toLowerCase() !== statusFilter) return false
      return true
    })
    .sort((a, b) => b.startedAt - a.startedAt)
    .map(summarizeJob)
}

export function getBackgroundJobStatus(jobId: string): JobSummary {
  const job = jobs.get(jobId)
  if (!job) {
    throw new Error(`未找到异步任务 "${jobId}"。可用 host_job(action="list") 查看当前会话的任务列表。`)
  }
  return summarizeJob(job)
}

function sliceStreamText(
  state: RingBufferState,
  offsetBytes: number | undefined,
  tailLines: number | undefined,
  maxBytes: number,
): { text: string; next_offset: number; dropped_prefix_bytes: number; truncated: boolean } {
  const availableStart = state.droppedBytes
  const availableEnd = state.totalBytes

  if (tailLines && tailLines > 0) {
    const rawText = state.buf.toString('utf8')
    const lines = rawText.replace(/\r\n/g, '\n').split('\n')
    const picked = lines.slice(-tailLines).join('\n')
    const trunc = truncateUtf8(picked, maxBytes)
    return {
      text: trunc.text,
      next_offset: availableEnd,
      dropped_prefix_bytes: availableStart,
      truncated: trunc.truncated,
    }
  }

  const reqOffset = Math.max(offsetBytes ?? 0, availableStart)
  const relStart = Math.min(state.buf.length, Math.max(0, reqOffset - availableStart))
  const slice = state.buf.subarray(relStart)
  const textAll = slice.toString('utf8')
  const trunc = truncateUtf8(textAll, maxBytes)
  return {
    text: trunc.text,
    next_offset: reqOffset + trunc.keptBytes,
    dropped_prefix_bytes: availableStart,
    truncated: trunc.truncated,
  }
}

export function readBackgroundJobOutput(params: {
  jobId: string
  stream?: 'both' | 'stdout' | 'stderr'
  offsetBytes?: number
  tailLines?: number
  maxBytes?: number
}): Record<string, unknown> {
  const job = jobs.get(params.jobId)
  if (!job) {
    throw new Error(`未找到异步任务 "${params.jobId}"。`)
  }
  const streamChoice = params.stream ?? 'both'
  const maxBytes = Math.max(1024, Math.min(params.maxBytes ?? 65536, 262144))
  const summary = summarizeJob(job)

  const out: Record<string, unknown> = { ...summary }
  if (streamChoice === 'both' || streamChoice === 'stdout') {
    out.stdout = sliceStreamText(job.stdout, params.offsetBytes, params.tailLines, maxBytes)
  }
  if (streamChoice === 'both' || streamChoice === 'stderr') {
    out.stderr = sliceStreamText(job.stderr, params.offsetBytes, params.tailLines, maxBytes)
  }
  return out
}

export function cancelBackgroundJob(jobId: string): JobSummary {
  const job = jobs.get(jobId)
  if (!job) {
    throw new Error(`未找到异步任务 "${jobId}"。`)
  }
  if (job.status !== 'running') {
    return summarizeJob(job)
  }

  const stream = job.stream
  if (stream) {
    try {
      stream.signal('TERM')
    } catch {
      // some SSH servers ignore signal; close stream as fallback
    }
    try {
      stream.close()
    } catch {
      // ignore
    }
  }
  finalizeJob(job, 'cancelled', null, 'TERM', '已手动取消任务')
  return summarizeJob(job)
}

export function shutdownAllBackgroundJobs(): void {
  for (const job of jobs.values()) {
    if (job.status === 'running') {
      try {
        job.stream?.signal('TERM')
      } catch {
        // ignore
      }
      try {
        job.stream?.close()
      } catch {
        // ignore
      }
      finalizeJob(job, 'cancelled', null, 'TERM', 'MCP 服务退出')
    }
  }
  jobs.clear()
}
