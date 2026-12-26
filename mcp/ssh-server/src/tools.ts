import { checkCommandSafety, redactSecrets, truncateUtf8 } from './guard.js'
import {
  cancelBackgroundJob,
  getBackgroundJobStatus,
  listBackgroundJobs,
  readBackgroundJobOutput,
  startBackgroundJob,
} from './jobs.js'
import {
  execRemoteCommand,
  inspectRemotePath,
  readRemoteFile,
  toSshEndpoint,
  transferRemoteFile,
} from './ssh.js'
import {
  expandHome,
  findServerManifest,
  hasReadyCredential,
  loadAllSecrets,
  loadPasswordBook,
  loadServerManifests,
  resolveHostConnection,
  resolveWorkspaceRoot,
} from './store.js'

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'host_list',
    description:
      '列出全局独立服务器目录（默认 ~/.zloft/servers/*.md）中配置的服务器清单，包含环境、IP、用户名、认证方式、跳板机、标签、服务/JAR 摘要与凭据就绪状态。绝不返回任何明文密码或私钥内容。',
    inputSchema: {
      type: 'object',
      properties: {
        env: {
          type: 'string',
          description: '按环境过滤（支持任意自定义环境名，可选）',
        },
        tag: {
          type: 'string',
          description: '按服务器标签精确过滤（大小写不敏感，可选）',
        },
        keyword: {
          type: 'string',
          description: '按服务器名称、ID、环境、IP、标签或服务摘要关键词过滤（可选）',
        },
      },
    },
  },
  {
    name: 'host_inspect',
    description:
      '查看指定服务器在 ZLoft 中的完整资产清单（JAR、日志、脚本、配置路径、对应本地 Java 工程名），并可选检查远端目录结构。每次必须显式传入 host（无全局状态，防串机）。',
    inputSchema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: '服务器 ID 或服务器名称（来自 host_list）',
        },
        path: {
          type: 'string',
          description: '要查看的远端目录或文件路径；不传时默认检查该主机的 default_dir（若配置）',
        },
        include_remote: {
          type: 'boolean',
          description: '是否同时 SSH 探测远端目录结构（默认 true；设为 false 仅读 ZLoft 清单文档）',
        },
        max_depth: {
          type: 'number',
          description: '远端目录最大遍历深度（默认 2，最大 4）',
        },
        max_entries: {
          type: 'number',
          description: '最多返回条目数（默认 200，最大 500）',
        },
      },
      required: ['host'],
    },
  },
  {
    name: 'host_read',
    description:
      '安全读取远端服务器上的脚本、配置文件或日志文件。支持按行范围（range）、尾部日志（tail）或关键词匹配（grep）读取；自动拒绝二进制文件并限制单次体积防止上下文溢出。',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '服务器 ID' },
        path: { type: 'string', description: '远端文件绝对路径' },
        mode: {
          type: 'string',
          enum: ['range', 'tail', 'grep'],
          description: '读取模式：range（默认，按行号）、tail（末尾 N 行）、grep（关键词及上下文）',
        },
        start_line: { type: 'number', description: 'range 模式起始行号（从 1 开始，默认 1）' },
        end_line: { type: 'number', description: 'range 模式结束行号（默认 start_line + 199）' },
        tail_lines: { type: 'number', description: 'tail 模式行数（默认 200，最大 2000）' },
        pattern: { type: 'string', description: 'grep 模式匹配字面量关键词' },
        context_lines: { type: 'number', description: 'grep 模式上下文行数（默认 3，最大 20）' },
        max_bytes: { type: 'number', description: '最大返回字节数（默认 65536，最大 262144）' },
      },
      required: ['host', 'path'],
    },
  },
  {
    name: 'host_exec',
    description:
      '在指定服务器上无状态执行 Shell 命令（内置短周期 SSH 连接复用），严格返回真实 exit_code 及分离的 stdout/stderr，并对敏感信息脱敏。支持 background=true 启动异步长任务（最长 3600 秒）并配合 host_job 查询进度与输出。拦截灾难性命令；对变更类命令，调用前请先征得用户确认。',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '服务器 ID' },
        command: { type: 'string', description: '要执行的 Shell 命令' },
        workdir: { type: 'string', description: '可选远端工作目录（不传时使用主机 default_dir 或远端默认目录）' },
        timeout_sec: { type: 'number', description: '超时秒数（同步默认 30 最大 300；background=true 默认 600 最大 3600）' },
        max_bytes: { type: 'number', description: 'stdout/stderr 各自最大返回字节数（默认 65536，最大 262144）' },
        background: { type: 'boolean', description: '设为 true 时以异步后台长任务方式执行，立即返回 job_id，配合 host_job 查询输出或取消（默认 false）' },
      },
      required: ['host', 'command'],
    },
  },
  {
    name: 'host_job',
    description:
      '管理通过 host_exec(background=true) 启动的异步远端长任务：列出任务（list）、查看状态（status）、增量或尾部拉取输出（output）、取消运行中任务（cancel）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'status', 'output', 'cancel'],
          description: '操作类型：list / status / output / cancel',
        },
        job_id: {
          type: 'string',
          description: '任务 ID（status / output / cancel 时必填）',
        },
        host: {
          type: 'string',
          description: '按服务器 ID 过滤（仅 list 时可选）',
        },
        status: {
          type: 'string',
          description: '按任务状态过滤（running / completed / failed / cancelled / timed_out，仅 list 时可选）',
        },
        stream: {
          type: 'string',
          enum: ['both', 'stdout', 'stderr'],
          description: '拉取哪个流的输出（仅 output 时可选，默认 both）',
        },
        offset_bytes: {
          type: 'number',
          description: '增量拉取起始字节偏移（仅 output 时可选，传上次返回的 next_offset）',
        },
        tail_lines: {
          type: 'number',
          description: '拉取末尾 N 行（仅 output 时可选，传此参数时忽略 offset_bytes）',
        },
        max_bytes: {
          type: 'number',
          description: '单次最大返回字节数（默认 65536，最大 262144）',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'host_transfer',
    description:
      '基于 SFTP 在本机与远端服务器之间上传或下载文件。默认禁止静默覆盖（overwrite=false 时目标存在直接报错），传输完成后自动校验两端 SHA256。',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '服务器 ID' },
        direction: {
          type: 'string',
          enum: ['upload', 'download'],
          description: '传输方向：upload（本地→远端）或 download（远端→本地）',
        },
        local_path: { type: 'string', description: '本机文件路径（支持 ~）' },
        remote_path: { type: 'string', description: '远端文件绝对路径' },
        overwrite: { type: 'boolean', description: '目标已存在时是否允许覆盖（默认 false）' },
      },
      required: ['host', 'direction', 'local_path', 'remote_path'],
    },
  },
]

export interface ToolCallResponse {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

export async function dispatchToolCall(
  name: string,
  rawArgs: Record<string, unknown> | undefined,
  explicitWorkspace?: string,
): Promise<ToolCallResponse> {
  const args = rawArgs ?? {}
  let secrets: string[] = []

  const ok = (payload: unknown): ToolCallResponse => ({
    content: [{ type: 'text', text: redactSecrets(JSON.stringify(payload, null, 2), secrets) }],
  })

  const fail = (message: string): ToolCallResponse => ({
    content: [{ type: 'text', text: redactSecrets(JSON.stringify({ error: message }, null, 2), secrets) }],
    isError: true,
  })

  try {
    const workspaceRoot = resolveWorkspaceRoot(explicitWorkspace)
    secrets = loadAllSecrets(workspaceRoot)
    switch (name) {
      case 'host_list': {
        const manifests = loadServerManifests(workspaceRoot)
        const book = loadPasswordBook(workspaceRoot)
        const credIds = new Set(book.entries.filter(e => Boolean(e.password)).map(e => e.id))

        const envFilter = typeof args.env === 'string' ? args.env.trim().toLowerCase() : ''
        const tagFilter = typeof args.tag === 'string' ? args.tag.trim().toLowerCase() : ''
        const keyword = typeof args.keyword === 'string' ? args.keyword.trim().toLowerCase() : ''

        const filtered = manifests.filter(item => {
          if (envFilter && item.env.toLowerCase() !== envFilter) return false
          if (tagFilter && !item.tags.some(t => t.toLowerCase() === tagFilter)) return false
          if (keyword) {
            const haystack = [
              item.id,
              item.name,
              item.env,
              item.host,
              item.username,
              item.auth_type,
              item.jump_host ?? '',
              ...item.tags,
              ...item.services_summary,
            ].join(' ').toLowerCase()
            if (!haystack.includes(keyword)) return false
          }
          return true
        })

        return ok({
          workspace: workspaceRoot,
          vault: book.vaultStatus ?? null,
          count: filtered.length,
          hosts: filtered.map(item => ({
            id: item.id,
            name: item.name,
            env: item.env,
            host: item.host,
            port: item.port,
            username: item.username,
            auth_type: item.auth_type,
            private_key_path: item.private_key_path ?? null,
            jump_host: item.jump_host ?? null,
            host_key_policy: item.host_key_policy,
            default_dir: item.default_dir ?? null,
            tags: item.tags,
            credential_id: item.credential_id ?? null,
            has_credential: hasReadyCredential(item, credIds),
            services_summary: item.services_summary,
            manifest_path: item.manifest_path,
          })),
        })
      }

      case 'host_inspect': {
        const hostId = String(args.host ?? '').trim()
        if (!hostId) return fail('缺少必填参数 host。')

        const manifests = loadServerManifests(workspaceRoot)
        const manifest = findServerManifest(manifests, hostId)
        if (!manifest) {
          const available = manifests.map(item => `${item.name}(${item.id})`).join(', ') || '(暂无服务器配置)'
          return fail(`未找到服务器 "${hostId}"。可用服务器: ${available}`)
        }

        const includeRemote = args.include_remote !== false
        const targetPath = typeof args.path === 'string' && args.path.trim()
          ? args.path.trim()
          : manifest.default_dir

        let remote: { path: string; entries: string[]; truncated: boolean } | null = null
        let remoteWarning: string | undefined

        if (includeRemote && targetPath) {
          const conn = resolveHostConnection(workspaceRoot, hostId)
          remote = await inspectRemotePath(
            toSshEndpoint(conn),
            targetPath,
            typeof args.max_depth === 'number' ? args.max_depth : 2,
            typeof args.max_entries === 'number' ? args.max_entries : 200,
          )
        } else if (includeRemote && !targetPath) {
          remoteWarning = '未传入 path 且该主机未配置 default_dir，仅返回 ZLoft 清单文档。'
        }

        return ok({
          host: {
            id: manifest.id,
            name: manifest.name,
            env: manifest.env,
            host: manifest.host,
            port: manifest.port,
            username: manifest.username,
            auth_type: manifest.auth_type,
            private_key_path: manifest.private_key_path ?? null,
            jump_host: manifest.jump_host ?? null,
            host_key_policy: manifest.host_key_policy,
            default_dir: manifest.default_dir ?? null,
            tags: manifest.tags,
            manifest_path: manifest.manifest_path,
            absolute_manifest_path: manifest.absolute_path,
          },
          manifest: manifest.body,
          remote,
          warning: remoteWarning,
        })
      }

      case 'host_read': {
        const hostId = String(args.host ?? '').trim()
        const remotePath = String(args.path ?? '').trim()
        if (!hostId || !remotePath) return fail('host 与 path 均为必填参数。')

        const conn = resolveHostConnection(workspaceRoot, hostId)
        const mode = args.mode === 'tail' || args.mode === 'grep' ? args.mode : 'range'
        const maxBytes = Math.max(1024, Math.min(typeof args.max_bytes === 'number' ? args.max_bytes : 65536, 262144))

        const result = await readRemoteFile(
          toSshEndpoint(conn),
          {
            remotePath,
            mode,
            startLine: typeof args.start_line === 'number' ? args.start_line : undefined,
            endLine: typeof args.end_line === 'number' ? args.end_line : undefined,
            tailLines: typeof args.tail_lines === 'number' ? args.tail_lines : undefined,
            pattern: typeof args.pattern === 'string' ? args.pattern : undefined,
            contextLines: typeof args.context_lines === 'number' ? args.context_lines : undefined,
            maxBytes,
          },
        )
        return ok({ host: hostId, env: conn.manifest.env, ...result })
      }

      case 'host_exec': {
        const hostId = String(args.host ?? '').trim()
        const command = String(args.command ?? '')
        if (!hostId || !command.trim()) return fail('host 与 command 均为必填参数。')

        const conn = resolveHostConnection(workspaceRoot, hostId)
        const safety = checkCommandSafety(command, conn.manifest.env)
        if (!safety.allowed) {
          return fail(safety.reason || '命令被安全策略拒绝。')
        }

        const workdir = typeof args.workdir === 'string' && args.workdir.trim()
          ? args.workdir.trim()
          : conn.manifest.default_dir
        const background = args.background === true

        if (background) {
          const timeoutSec = typeof args.timeout_sec === 'number' ? args.timeout_sec : 600
          const job = await startBackgroundJob({
            endpoint: toSshEndpoint(conn),
            hostId: conn.manifest.id,
            env: conn.manifest.env,
            command,
            workdir,
            timeoutSec,
          })
          return ok({
            mode: 'background',
            ...job,
            hint: `任务已在后台启动，可用 host_job(action="output", job_id="${job.job_id}") 增量查看日志，或 action="status"/"cancel" 管理。`,
          })
        }

        const timeoutSec = typeof args.timeout_sec === 'number' ? args.timeout_sec : 30
        const maxBytes = Math.max(1024, Math.min(typeof args.max_bytes === 'number' ? args.max_bytes : 65536, 262144))

        const execRes = await execRemoteCommand(
          toSshEndpoint(conn),
          command,
          workdir,
          timeoutSec,
        )

        const stdoutTrunc = truncateUtf8(execRes.stdout, maxBytes)
        const stderrTrunc = truncateUtf8(execRes.stderr, maxBytes)

        return ok({
          host: hostId,
          env: conn.manifest.env,
          workdir: workdir ?? null,
          exit_code: execRes.exitCode,
          signal: execRes.signal,
          stdout: stdoutTrunc.text,
          stderr: stderrTrunc.text,
          truncated: stdoutTrunc.truncated || stderrTrunc.truncated,
          duration_ms: execRes.durationMs,
          reused_connection: execRes.reusedConnection ?? false,
        })
      }

      case 'host_job': {
        const action = String(args.action ?? '').trim().toLowerCase()
        if (action === 'list') {
          const list = listBackgroundJobs({
            host: typeof args.host === 'string' ? args.host : undefined,
            status: typeof args.status === 'string' ? args.status : undefined,
          })
          return ok({ count: list.length, jobs: list })
        }

        const jobId = String(args.job_id ?? '').trim()
        if (!jobId) return fail(`host_job(action="${action}") 必须提供 job_id。`)

        if (action === 'status') {
          return ok(getBackgroundJobStatus(jobId))
        }
        if (action === 'output') {
          const stream = args.stream === 'stdout' || args.stream === 'stderr' ? args.stream : 'both'
          return ok(readBackgroundJobOutput({
            jobId,
            stream,
            offsetBytes: typeof args.offset_bytes === 'number' ? args.offset_bytes : undefined,
            tailLines: typeof args.tail_lines === 'number' ? args.tail_lines : undefined,
            maxBytes: typeof args.max_bytes === 'number' ? args.max_bytes : undefined,
          }))
        }
        if (action === 'cancel') {
          return ok(cancelBackgroundJob(jobId))
        }
        return fail(`未知的 host_job action: ${action}（支持 list / status / output / cancel）`)
      }

      case 'host_transfer': {
        const hostId = String(args.host ?? '').trim()
        const direction = args.direction === 'upload' || args.direction === 'download' ? args.direction : null
        const localPath = String(args.local_path ?? '').trim()
        const remotePath = String(args.remote_path ?? '').trim()
        if (!hostId || !direction || !localPath || !remotePath) {
          return fail('host、direction (upload|download)、local_path 与 remote_path 均为必填参数。')
        }

        const conn = resolveHostConnection(workspaceRoot, hostId)
        const transferRes = await transferRemoteFile(
          toSshEndpoint(conn),
          {
            direction,
            localPath: expandHome(localPath),
            remotePath,
            overwrite: args.overwrite === true,
          },
        )
        return ok({ host: hostId, env: conn.manifest.env, ...transferRes })
      }

      default:
        return fail(`未知工具: ${name}`)
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
}
