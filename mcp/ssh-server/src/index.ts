#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { redactSecrets } from './guard.js'
import { shutdownAllBackgroundJobs } from './jobs.js'
import { closeAllPooledConnections, probeHost, toSshEndpoint } from './ssh.js'
import { loadAllSecrets, resolveHostConnection, resolveWorkspaceRoot } from './store.js'
import { dispatchToolCall, TOOL_DEFINITIONS } from './tools.js'

async function runProbeCli(args: string[]): Promise<void> {
  const workspaceArg = args[0]
  const hostId = args[1]
  if (!hostId) {
    process.stdout.write(JSON.stringify({ ok: false, latencyMs: 0, error: 'Usage: --probe <workspaceRoot> <serverId>' }))
    process.exit(1)
  }
  let secrets: string[] = []
  try {
    const workspaceRoot = resolveWorkspaceRoot(workspaceArg)
    secrets = loadAllSecrets(workspaceRoot)
    const conn = resolveHostConnection(workspaceRoot, hostId)
    const result = await probeHost(toSshEndpoint(conn), 12000)
    const safeJson = redactSecrets(JSON.stringify(result), secrets)
    process.stdout.write(safeJson)
    process.exit(result.ok ? 0 : 1)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    process.stdout.write(redactSecrets(JSON.stringify({ ok: false, latencyMs: 0, error: message }), secrets))
    process.exit(1)
  }
}

async function runMcpServer(): Promise<void> {
  const server = new Server(
    { name: 'zloft-ssh', version: '0.3.2' },
    { capabilities: { tools: {} } },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS,
  }))

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const result = await dispatchToolCall(
      request.params.name,
      request.params.arguments as Record<string, unknown> | undefined,
    )
    return {
      content: result.content,
      isError: result.isError,
    }
  })

  const cleanup = () => {
    shutdownAllBackgroundJobs()
    closeAllPooledConnections()
  }
  process.once('SIGINT', () => { cleanup(); process.exit(0) })
  process.once('SIGTERM', () => { cleanup(); process.exit(0) })
  process.once('exit', cleanup)

  const transport = new StdioServerTransport()
  await server.connect(transport)
}

const argv = process.argv.slice(2)
if (argv[0] === '--probe') {
  void runProbeCli(argv.slice(1))
} else {
  runMcpServer().catch(err => {
    process.stderr.write(`zloft-ssh MCP fatal error: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
}
