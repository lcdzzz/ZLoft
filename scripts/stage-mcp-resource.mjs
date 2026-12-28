import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, cpSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

const root = fileURLToPath(new URL('..', import.meta.url))
const source = resolve(root, 'mcp/ssh-server')
const skillSource = resolve(root, 'agent-assets/skills/zloft-ssh/SKILL.md')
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

if (!existsSync(skillSource)) {
  throw new Error(`Missing bundled skill source: ${skillSource}`)
}
const skillRaw = readFileSync(skillSource, 'utf8').replace(/\r\n/g, '\n')
if (!/^---\n(?:[\s\S]*?\n)?name:\s*zloft-ssh\n[\s\S]*?\n---\n/.test(skillRaw)) {
  throw new Error('Invalid bundled skill frontmatter in agent-assets/skills/zloft-ssh/SKILL.md')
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

// Stage universal skill Markdown and deterministic ZIP into the same resource tree.
const stagedSkillDir = resolve(stage, 'skills/zloft-ssh')
const stagedSkillMd = resolve(stagedSkillDir, 'SKILL.md')
const stagedSkillZip = resolve(stage, 'skills/zloft-ssh.zip')
mkdirSync(stagedSkillDir, { recursive: true })
writeFileSync(stagedSkillMd, skillRaw, 'utf8')

const zip = new JSZip()
zip.file('zloft-ssh/SKILL.md', skillRaw, { date: new Date('2026-01-01T00:00:00.000Z') })
const zipBytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } })
writeFileSync(stagedSkillZip, zipBytes)

// Round-trip verify staged ZIP before swapping into src-tauri/resources.
const verifyZip = await JSZip.loadAsync(readFileSync(stagedSkillZip))
const zipEntries = Object.keys(verifyZip.files).filter(name => !verifyZip.files[name].dir)
if (zipEntries.length !== 1 || zipEntries[0] !== 'zloft-ssh/SKILL.md') {
  throw new Error(`Unexpected staged skill ZIP entries: ${zipEntries.join(', ')}`)
}
const extracted = await verifyZip.file('zloft-ssh/SKILL.md').async('string')
if (extracted !== skillRaw) {
  throw new Error('Staged skill ZIP content mismatch')
}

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
console.log('Staged production MCP + Skill assets:', target)
