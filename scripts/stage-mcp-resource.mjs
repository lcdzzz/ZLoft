import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, cpSync, renameSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const source = resolve(root, 'mcp/ssh-server')
const target = resolve(root, 'src-tauri/resources/mcp-ssh-server')
const tmp = resolve(root, '.tooling/tmp')
mkdirSync(tmp, { recursive: true })
const stage = mkdtempSync(resolve(tmp, 'mcp-'))
function npm(cwd, ...args) {
  const cli = process.env.npm_execpath
  const windows = process.platform === 'win32'
  const command = cli ? process.execPath : windows ? process.env.ComSpec || 'cmd.exe' : 'npm'
  const argv = cli ? [cli, ...args] : windows ? ['/d', '/c', 'npm.cmd', ...args] : args
  execFileSync(command, argv, { cwd, stdio: 'inherit', env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp } })
}
if (!existsSync(resolve(source, 'node_modules/typescript/bin/tsc'))) npm(source, 'ci')
npm(source, 'test') // runs tsc first
for (const f of ['package.json', 'package-lock.json']) copyFileSync(resolve(source, f), resolve(stage, f))
cpSync(resolve(source, 'dist'), resolve(stage, 'dist'), { recursive: true })
// Pure JS ssh2 fallback avoids architecture-specific optional binaries in universal CI.
npm(
  stage,
  'ci',
  '--omit=dev',
  '--omit=optional',
  '--ignore-scripts',
  '--no-bin-links',
  '--no-audit',
  '--no-fund',
  '--prefer-offline',
)
mkdirSync(resolve(target, '..'), { recursive: true })
const previous = stage + '-previous'
if (existsSync(target)) renameSync(target, previous)
try {
  renameSync(stage, target)
} catch (error) {
  if (existsSync(previous)) renameSync(previous, target)
  throw error
}
if (existsSync(previous)) rmSync(previous, { recursive: true })
console.log('Staged production MCP:', target)
