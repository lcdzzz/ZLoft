import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import JSZip from 'jszip'
import { startMockSshServer, generateTestHostKeyPair } from '../mcp/ssh-server/test/mock.mjs'
import { encryptBookPayload } from '../mcp/ssh-server/test/fixture.mjs'

const rootPkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'))
const expectedVersion = rootPkg.version
const sourceSkill = fs
  .readFileSync(path.resolve('agent-assets/skills/zloft-ssh/SKILL.md'), 'utf8')
  .replace(/\r\n/g, '\n')
const sourceCodexGuard = fs
  .readFileSync(path.resolve('mcp/zloft-ssh-guard/guard.mjs'), 'utf8')
  .replace(/\r\n/g, '\n')
const sourceAgyGuard = fs
  .readFileSync(path.resolve('mcp/zloft-ssh-guard/antigravity/zloft_ssh_guard.py'), 'utf8')
  .replace(/\r\n/g, '\n')

const tmp = path.resolve('.tooling/tmp')
fs.mkdirSync(tmp, { recursive: true })
const box = fs.mkdtempSync(path.join(tmp, 'isolate-'))
const windows = process.platform === 'win32'
const bundle = path.join(box, windows ? 'Windows App' : 'ZLoft.app')
const env = {
  ...(windows
    ? {
        SystemRoot: process.env.SystemRoot,
        ComSpec: process.env.ComSpec,
        USERPROFILE: box,
        APPDATA: box,
        LOCALAPPDATA: box,
        TEMP: box,
        TMP: box,
      }
    : {}),
  HOME: box,
  TMPDIR: box,
  PATH: [
    path.dirname(process.execPath),
    ...(windows ? [path.join(process.env.SystemRoot, 'System32')] : ['/usr/bin', '/bin']),
  ].join(path.delimiter),
  NODE_NO_WARNINGS: '1',
}
const opts = { cwd: box, env, encoding: 'utf8', timeout: 20000 }
const run = (cmd, ...args) => execFileSync(cmd, args, opts).trim()
const timeout = setTimeout(() => {
  console.error('Bundle verification timed out')
  process.exit(1)
}, 45000)
let mock, child
try {
  const source = path.resolve(process.argv[2] || (windows ? 'src-tauri/target/release' : 'ZLoft.app'))
  let binary, resources
  if (windows) {
    fs.mkdirSync(bundle)
    binary = path.join(bundle, 'zloft.exe')
    resources = bundle
    fs.copyFileSync(path.join(source, 'zloft.exe'), binary)
    fs.cpSync(path.join(source, 'resources'), path.join(bundle, 'resources'), { recursive: true })
  } else {
    run('/usr/bin/ditto', source, bundle)
    const plist = (key) =>
      run('/usr/libexec/PlistBuddy', '-c', 'Print :' + key, path.join(bundle, 'Contents/Info.plist'))
    assert.equal(plist('CFBundleName'), 'ZLoft')
    assert.equal(plist('CFBundleIdentifier'), 'com.zloft.desktop')
    assert.equal(plist('CFBundleShortVersionString'), expectedVersion)
    binary = path.join(bundle, 'Contents/MacOS', plist('CFBundleExecutable'))
    resources = path.join(bundle, 'Contents/Resources')
  }
  // This mode exits before Tauri setup and never launches a WebView.
  const entry = path.normalize(run(binary, '--resource-probe'))
  assert.equal(entry, path.join(resources, 'resources/mcp-ssh-server/dist/index.js'))
  const pkg = path.dirname(path.dirname(entry))
  const bundledPkg = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'))
  assert.equal(bundledPkg.version, expectedVersion)
  for (const dep of ['@modelcontextprotocol/sdk', 'js-yaml', 'ssh2'])
    assert(fs.existsSync(path.join(pkg, 'node_modules', dep, 'package.json')))

  // Verify bundled universal skill Markdown and deterministic ZIP inside the same resource tree.
  const bundledSkillMd = path.join(pkg, 'skills/zloft-ssh/SKILL.md')
  const bundledSkillZip = path.join(pkg, 'skills/zloft-ssh.zip')
  assert(fs.existsSync(bundledSkillMd), 'Missing bundled SKILL.md')
  assert(fs.existsSync(bundledSkillZip), 'Missing bundled zloft-ssh.zip')
  assert.equal(fs.readFileSync(bundledSkillMd, 'utf8').replace(/\r\n/g, '\n'), sourceSkill)
  const zip = await JSZip.loadAsync(fs.readFileSync(bundledSkillZip))
  const zipEntries = Object.keys(zip.files).filter((name) => !zip.files[name].dir)
  assert.deepEqual(zipEntries, ['zloft-ssh/SKILL.md'])
  assert.equal((await zip.file('zloft-ssh/SKILL.md').async('string')).replace(/\r\n/g, '\n'), sourceSkill)

  // Verify bundled PreToolUse security hooks (Codex + Antigravity)
  const bundledCodexGuard = path.join(pkg, 'hooks/zloft-ssh-guard/guard.mjs')
  const bundledAgyGuard = path.join(pkg, 'hooks/antigravity/zloft_ssh_guard.py')
  for (const rel of ['guard.mjs', 'confirm.mjs', 'details.mjs', 'local.mjs', 'readonly.mjs', 'trust.mjs']) {
    assert(fs.existsSync(path.join(pkg, 'hooks/zloft-ssh-guard', rel)), `Missing bundled Codex hook file: ${rel}`)
  }
  assert(fs.existsSync(bundledAgyGuard), 'Missing bundled Antigravity hook script')
  assert.equal(fs.readFileSync(bundledCodexGuard, 'utf8').replace(/\r\n/g, '\n'), sourceCodexGuard)
  assert.equal(fs.readFileSync(bundledAgyGuard, 'utf8').replace(/\r\n/g, '\n'), sourceAgyGuard)

  console.log(binary, entry, 'skill+zip+hooks verified')
  // Reject accidental imports from the checkout even though the sandbox lives below it.
  const guard = path.join(box, 'imports.mjs')
  fs.writeFileSync(
    guard,
    "import {registerHooks} from 'node:module'; import {fileURLToPath} from 'node:url';registerHooks({ resolve(s,c,next){ const r=next(s,c); if(r.url.startsWith('file:')&&!fileURLToPath(r.url).startsWith(" +
      JSON.stringify(pkg + path.sep) +
      ")) throw Error('external module: '+r.url);return r} })",
  )
  const nodeArgs = ['--import', pathToFileURL(guard).href, entry]
  mock = await startMockSshServer({
    hostKeyPem: generateTestHostKeyPair().privateKey,
    acceptPassword: 'fixture-only',
    username: 'demo',
    label: 'isolated',
  })
  const hub = path.join(box, '.zloft')
  fs.mkdirSync(path.join(hub, 'servers'), { recursive: true })
  fs.writeFileSync(
    path.join(hub, 'servers/loop.md'),
    '---\nid: loop\nname: demo\nenv: dev\nusername: demo\nhost: 127.0.0.1\nport: ' +
      mock.port +
      '\nauth_type: password\ncredential_id: only\nhost_key_policy: tofu\n---\n',
  )
  const payload = JSON.stringify({
    entries: [{ id: 'only', username: 'demo', title: 'Test', password: 'fixture-only' }],
  })
  fs.writeFileSync(path.join(hub, 'password-book.local.json'), JSON.stringify(encryptBookPayload(payload, hub)))
  child = spawn(process.execPath, nodeArgs, { cwd: box, env, stdio: ['pipe', 'pipe', 'inherit'] })
  const exit = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const send = (method, params, id) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
  async function request(method, params, id) {
    send(method, params, id)
    const msg = JSON.parse((await lines.next()).value)
    assert.equal(msg.id, id)
    assert(!msg.error, JSON.stringify(msg.error))
    return msg.result
  }
  const init = await request(
    'initialize',
    { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    1,
  )
  assert.equal(init.serverInfo.name, 'zloft-ssh')
  assert.equal(init.serverInfo.version, expectedVersion)
  send('notifications/initialized', {})
  const names = (await request('tools/list', {}, 2)).tools.map((t) => t.name).sort()
  assert.deepEqual(names, ['host_exec', 'host_inspect', 'host_job', 'host_list', 'host_read', 'host_transfer'])
  const list = JSON.parse((await request('tools/call', { name: 'host_list', arguments: {} }, 3)).content[0].text)
  assert.equal(list.workspace, hub)
  assert.equal(list.hosts[0].has_credential, true)
  console.log('initialize', init.serverInfo, 'tools/list', names.join(','), 'host_list fixture credential ready')
  child.kill('SIGTERM')
  await exit
  const { stdout } = await promisify(execFile)(process.execPath, [...nodeArgs, '--probe', hub, 'loop'], opts)
  const result = JSON.parse(stdout)
  assert(result.ok && result.osInfo.includes('isolated'), stdout)
  console.log('--probe loopback', result.ok, result.authType, result.hostKeyStatus, result.latencyMs + 'ms')
  const desktop = await promisify(execFile)(binary, ['--resource-probe', hub, 'loop'], {
    ...opts,
    env: { ...env, NODE_OPTIONS: '--import ' + JSON.stringify(pathToFileURL(guard).href) },
  })
  const repeat = JSON.parse(desktop.stdout)
  assert(repeat.ok && repeat.osInfo.includes('isolated'), desktop.stdout)
  assert.equal(repeat.hostKeyStatus, 'matched')
  console.log('Rust -> packaged Node --probe', repeat.ok, repeat.hostKeyStatus)
  assert(!fs.existsSync(path.join(box, 'Library/WebKit/com.zloft.desktop')))
  console.log('No WebView. No MCP environment overrides. All runtime modules inside app.')
} catch (err) {
  console.log('VERIFY_BUNDLE_FAILED:', {
    message: err?.message,
    code: err?.code,
    status: err?.status,
    signal: err?.signal,
    stdout: err?.stdout?.toString?.(),
    stderr: err?.stderr?.toString?.(),
    stack: err?.stack,
  })
  process.exitCode = 1
} finally {
  clearTimeout(timeout)
  if (child && !child.killed) child.kill()
  if (mock) {
    mock.beginClose()
    await mock.close()
  }
  fs.rmSync(box, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
