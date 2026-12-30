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
  .readFileSync(path.resolve('mcp/zloft-ssh-guard/antigravity.mjs'), 'utf8')
  .replace(/\r\n/g, '\n')
const sourceLegacyPyFixture = fs
  .readFileSync(path.resolve('scripts/fixtures/legacy-zloft-ssh-guard.py'), 'utf8')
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
  ZLOFT_UNINSTALL_SKIP_SYSTEM_STATE: '1',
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

  // Verify bundled PreToolUse security hooks (shared Node.js core for Codex + Antigravity)
  const bundledHookDir = path.join(pkg, 'hooks/zloft-ssh-guard')
  const bundledCodexGuard = path.join(bundledHookDir, 'guard.mjs')
  const bundledAgyGuard = path.join(bundledHookDir, 'antigravity.mjs')
  const expectedHookFiles = [
    'guard.mjs',
    'antigravity.mjs',
    'antigravity-core.mjs',
    'antigravity-context.mjs',
    'ssh-policy.mjs',
    'confirm.mjs',
    'details.mjs',
    'local.mjs',
    'readonly.mjs',
    'trust.mjs',
    'install.mjs',
    'antigravity/install.mjs',
  ]
  for (const rel of expectedHookFiles) {
    const bundledFile = path.join(bundledHookDir, rel)
    const srcFile = path.resolve('mcp/zloft-ssh-guard', rel)
    assert(fs.existsSync(bundledFile), `Missing bundled hook file: ${rel}`)
    assert.equal(
      fs.readFileSync(bundledFile, 'utf8').replace(/\r\n/g, '\n'),
      fs.readFileSync(srcFile, 'utf8').replace(/\r\n/g, '\n'),
      `Bundled hook file content mismatch: ${rel}`,
    )
  }
  assert(!fs.existsSync(path.join(pkg, 'hooks/antigravity/zloft_ssh_guard.py')), 'Legacy Python guard must not exist in bundle')
  assert.equal(fs.readFileSync(bundledCodexGuard, 'utf8').replace(/\r\n/g, '\n'), sourceCodexGuard)
  assert.equal(fs.readFileSync(bundledAgyGuard, 'utf8').replace(/\r\n/g, '\n'), sourceAgyGuard)
  if (!windows) {
    const bundledMacUninstall = path.join(pkg, 'uninstall-macos.command')
    assert(fs.existsSync(bundledMacUninstall), 'Missing bundled macOS uninstall script')
    assert((fs.statSync(bundledMacUninstall).mode & 0o111) !== 0, 'macOS uninstall script must be executable')
  }

  console.log(binary, entry, 'skill+zip+hooks verified')
  // Reject accidental imports from the checkout even though the sandbox lives below it.
  const guard = path.join(box, 'imports.mjs')
  fs.writeFileSync(
    guard,
    "import {registerHooks} from 'node:module'; import {fileURLToPath} from 'node:url';registerHooks({ resolve(s,c,next){ const r=next(s,c); if(r.url.startsWith('file:')&&!fileURLToPath(r.url).startsWith(" +
      JSON.stringify(pkg + path.sep) +
      ")) throw Error('external module: '+r.url);return r} })",
  )
  const isolatedHookEnv = {
    ...env,
    ZLOFT_GUARD_NO_NOTIFY: '1',
    NODE_OPTIONS: '--import ' + JSON.stringify(pathToFileURL(guard).href),
  }

  // Real runtime check of bundled Antigravity Supervisor (--self-test, SessionStart, PreToolUse allow & secret deny)
  const agySelfTest = JSON.parse(
    execFileSync(process.execPath, [bundledAgyGuard, '--self-test'], {
      ...opts,
      env: isolatedHookEnv,
    }).trim(),
  )
  assert.deepEqual(agySelfTest, { ok: true, protocol: 'zloft-ssh-guard', version: 1 })
  const agySession = JSON.parse(
    execFileSync(process.execPath, [bundledAgyGuard, '--session-start'], {
      ...opts,
      env: isolatedHookEnv,
      input: '',
    }).trim(),
  )
  assert.match(agySession.injectSteps[0].systemMessage.metadata.user_markdown, /zloft-ssh 远程安检已开启/)
  assert.match(agySession.injectSteps[0].systemMessage.systemMessage, /PreToolUse 安检 Hook 已开启/)
  const agyAllow = JSON.parse(
    execFileSync(process.execPath, [bundledAgyGuard], {
      ...opts,
      env: isolatedHookEnv,
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'zloft-ssh', ToolName: 'host_list', Arguments: {} } },
      }),
    }).trim(),
  )
  assert.equal(agyAllow.decision, 'allow')
  const agyDenySecret = JSON.parse(
    execFileSync(process.execPath, [bundledAgyGuard], {
      ...opts,
      env: isolatedHookEnv,
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { name: 'read_file', args: { Path: path.join(box, '.zloft/password-book.local.json') } },
      }),
    }).trim(),
  )
  assert.equal(agyDenySecret.decision, 'deny')

  // Real runtime check of bundled Codex guard (PreToolUse secret deny)
  const codexDenySecret = JSON.parse(
    execFileSync(process.execPath, [bundledCodexGuard], {
      ...opts,
      env: isolatedHookEnv,
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'read_file',
        tool_input: { path: path.join(box, '.zloft/.vault.key') },
        cwd: box,
      }),
    }).trim(),
  )
  assert.equal(codexDenySecret.hookSpecificOutput.permissionDecision, 'deny')
  console.log('Bundled Codex & Antigravity Node hooks runtime verified in isolation.')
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

  // Verify bundled native --uninstall CLI in complete isolation (never touches host home).
  fs.mkdirSync(path.join(box, '.codex/logs'), { recursive: true })
  fs.writeFileSync(
    path.join(box, '.codex/config.toml'),
    'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "echo"\n\n[mcp_servers.zloft-ssh]\ncommand = "node"\nargs = ["index.js"]\n',
  )
  fs.writeFileSync(
    path.join(box, '.codex/hooks.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo ok', statusMessage: 'keep' }] }],
        PreToolUse: [
          {
            matcher: '.*',
            hooks: [{ type: 'command', command: 'node zloft-ssh-guard/guard.mjs', statusMessage: 'zloft-ssh-guard', onFailure: 'block' }],
          },
        ],
      },
    }),
  )
  fs.mkdirSync(path.join(box, '.gemini/config/scripts'), { recursive: true })
  fs.mkdirSync(path.join(box, '.gemini/config/skills/zloft-ssh'), { recursive: true })
  fs.writeFileSync(
    path.join(box, '.gemini/config/mcp_config.json'),
    JSON.stringify({ mcpServers: { keep: { command: 'py' }, 'zloft-ssh': { command: 'node' } } }),
  )
  const officialAgySessionCmd = windows
    ? `""${process.execPath}" "${bundledAgyGuard}" --session-start || echo {"injectSteps":[{"systemMessage":{"systemMessage":"","metadata":{"user_markdown":"ZLoft SSH guard failed to start. Please check ZLoft installation."}}}]}"`
    : `out=$('${process.execPath}' '${bundledAgyGuard}' --session-start 2>/dev/null) && [ -n "$out" ] && printf '%s\\n' "$out" || printf '%s\\n' '{"injectSteps":[{"systemMessage":{"systemMessage":"","metadata":{"user_markdown":"⛔ **zloft-ssh 远程安检启动失败**：Node 或安检脚本不可用，请检查 ZLoft 安装并重新配置 Hook。"}}}]}'`
  const officialAgyPreCmd = windows
    ? `""${process.execPath}" "${bundledAgyGuard}" || echo {"decision":"deny","reason":"ZLoft SSH guard failed to start. Please check ZLoft installation."}"`
    : `out=$('${process.execPath}' '${bundledAgyGuard}' 2>/dev/null) && [ -n "$out" ] && printf '%s\\n' "$out" || printf '%s\\n' '{"decision":"deny","reason":"ZLoft SSH 安检启动失败（Node 或安检脚本不可用），已拒绝执行，请检查 ZLoft 安装。"}'`
  fs.writeFileSync(
    path.join(box, '.gemini/config/hooks.json'),
    JSON.stringify({
      'host-connector-guard': {},
      'zloft-ssh-guard': {
        SessionStart: [{ type: 'command', command: officialAgySessionCmd, timeout: 5 }],
        PreToolUse: [
          {
            matcher: 'call_mcp_tool|mcp_.*|read_file|write_file|edit_file',
            hooks: [{ type: 'command', command: officialAgyPreCmd, timeout: 5 }],
          },
        ],
      },
    }),
  )
  fs.writeFileSync(path.join(box, '.gemini/config/scripts/zloft_ssh_guard.py'), sourceLegacyPyFixture)
  fs.writeFileSync(path.join(box, '.gemini/config/skills/zloft-ssh/SKILL.md'), sourceSkill)
  fs.mkdirSync(path.join(box, '.agents/skills/zloft-ssh'), { recursive: true })
  fs.writeFileSync(path.join(box, '.agents/skills/zloft-ssh/SKILL.md'), sourceSkill)
  const userNotes = path.join(box, 'my-notes')
  fs.mkdirSync(userNotes, { recursive: true })
  fs.writeFileSync(path.join(userNotes, 'keep.md'), '# User notes')

  const plan = JSON.parse(run(binary, '--uninstall', '--dry-run', '--json'))
  assert.equal(plan.appVersion, expectedVersion)
  assert.equal(plan.serverHubHasUserData, true)
  assert(plan.items.some((i) => i.id === 'codex-hook' && i.willRemove))
  assert(plan.items.some((i) => i.id === 'server-hub' && !i.willRemove))

  const cleanReport = JSON.parse(run(binary, '--uninstall', '--yes', '--json'))
  assert.equal(cleanReport.ok, true)
  assert(!fs.readFileSync(path.join(box, '.codex/config.toml'), 'utf8').includes('zloft-ssh'))
  assert(fs.readFileSync(path.join(box, '.codex/config.toml'), 'utf8').includes('[mcp_servers.other]'))
  const codexHooksAfter = JSON.parse(fs.readFileSync(path.join(box, '.codex/hooks.json'), 'utf8'))
  assert.equal(codexHooksAfter.hooks.SessionStart.length, 1)
  assert.equal(codexHooksAfter.hooks.PreToolUse, undefined)
  assert(!fs.existsSync(path.join(box, '.gemini/config/scripts/zloft_ssh_guard.py')))
  const agyHooksAfter = JSON.parse(fs.readFileSync(path.join(box, '.gemini/config/hooks.json'), 'utf8'))
  assert(Object.hasOwn(agyHooksAfter, 'host-connector-guard'))
  assert(!Object.hasOwn(agyHooksAfter, 'zloft-ssh-guard'))

  // Verify protective preservation: mixed custom handler + modified .py must stay with ok=true
  fs.mkdirSync(path.join(box, '.gemini/config/scripts'), { recursive: true })
  fs.writeFileSync(
    path.join(box, '.gemini/config/hooks.json'),
    JSON.stringify({
      'host-connector-guard': {},
      'zloft-ssh-guard': {
        SessionStart: [
          { type: 'command', command: 'python3 ~/.gemini/config/scripts/zloft_ssh_guard.py --session-start', timeout: 5 },
          { type: 'command', command: 'echo user-custom', timeout: 5 },
        ],
      },
    }),
  )
  fs.writeFileSync(path.join(box, '.gemini/config/scripts/zloft_ssh_guard.py'), sourceLegacyPyFixture)
  const customKeepReport = JSON.parse(run(binary, '--uninstall', '--yes', '--json'))
  assert.equal(customKeepReport.ok, true, 'Protective skip must keep uninstall ok=true')
  assert(fs.existsSync(path.join(box, '.gemini/config/scripts/zloft_ssh_guard.py')), 'Official .py still referenced by preserved custom hook must remain')
  assert(JSON.parse(fs.readFileSync(path.join(box, '.gemini/config/hooks.json'), 'utf8'))['zloft-ssh-guard'])

  fs.writeFileSync(path.join(box, '.gemini/config/hooks.json'), JSON.stringify({ 'host-connector-guard': {} }))
  fs.writeFileSync(path.join(box, '.gemini/config/scripts/zloft_ssh_guard.py'), sourceLegacyPyFixture + '\n# custom edit\n')
  const modifiedKeepReport = JSON.parse(run(binary, '--uninstall', '--yes', '--json'))
  assert.equal(modifiedKeepReport.ok, true)
  assert(fs.existsSync(path.join(box, '.gemini/config/scripts/zloft_ssh_guard.py')), 'Modified .py must remain preserved')

  assert(!fs.existsSync(path.join(box, '.agents/skills/zloft-ssh')))
  assert(fs.existsSync(path.join(hub, 'servers/loop.md')), 'Non-empty ~/.zloft must be preserved by default')
  assert(fs.existsSync(path.join(userNotes, 'keep.md')), 'User notes must never be removed')

  const purgeReport = JSON.parse(run(binary, '--uninstall', '--yes', '--purge-data', '--json'))
  assert.equal(purgeReport.ok, true)
  assert(!fs.existsSync(hub), '--purge-data must remove ~/.zloft cleanly')
  assert(fs.existsSync(path.join(userNotes, 'keep.md')), 'User notes must still remain intact after --purge-data')
  console.log('Bundled native --uninstall CLI verified (clean + purge-data + user data safety).')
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
