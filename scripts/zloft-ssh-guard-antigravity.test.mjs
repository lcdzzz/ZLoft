import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  HOOK_KEY,
  MATCHER,
  buildHookCommand,
  buildHookEntry,
  isOwnedAntigravityEntry,
  mergeAntigravityHooks,
  parseStrictJson,
} from '../mcp/zloft-ssh-guard/antigravity/install.mjs'
import { runSupervisor, runSupervisorCli, validateProtocolPayload, writeAllSync } from '../mcp/zloft-ssh-guard/antigravity.mjs'
import { detectSkipPermissionsMode, parsePsProcessLine, runCore } from '../mcp/zloft-ssh-guard/antigravity-core.mjs'
import {
  buildAntigravityContext,
  checkAntigravityPath,
  computeEffectiveHubForEnv,
  expandHomeForPlatform,
  normalizeComparePath,
} from '../mcp/zloft-ssh-guard/antigravity-context.mjs'
import { audit, clean, prepareLogs, writePendingScript } from '../mcp/zloft-ssh-guard/ssh-policy.mjs'

const installer = path.resolve('mcp/zloft-ssh-guard/antigravity/install.mjs')
const guardScript = path.resolve('mcp/zloft-ssh-guard/antigravity.mjs')
const isWin = process.platform === 'win32'

function makeTempDir(prefix = 'agy-guard-') {
  const base = path.resolve('.tooling/tmp')
  fs.mkdirSync(base, { recursive: true })
  return fs.mkdtempSync(path.join(base, prefix))
}

function runShellCommand(command, { input = '', env = process.env } = {}) {
  if (isWin) {
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', command], {
      input,
      env,
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      timeout: 15000,
    })
  }
  return spawnSync('/bin/sh', ['-c', command], {
    input,
    env,
    encoding: 'utf8',
    timeout: 15000,
  })
}

test('strict JSON parser rejects escaped duplicate keys and buildHookCommand matches cross-platform templates', () => {
  assert.throws(() => parseStrictJson('{"a": 1, "a": 2}'), /重复键/)
  assert.throws(() => parseStrictJson('{"a": 1, "\\u0061": 2}'), /重复键/)
  assert.throws(() => parseStrictJson('{"outer": {"k": 1, "k": 2}}'), /重复键/)
  assert.deepEqual(parseStrictJson('{"a": {"k": 1}, "b": {"k": 2}}'), { a: { k: 1 }, b: { k: 2 } })

  const macPre = buildHookCommand('/usr/local/bin/node', "/Users/O'Brien/my dir/mcp/zloft-ssh-guard/antigravity.mjs", false, 'darwin')
  assert.match(macPre, /^out=\$\('\/usr\/local\/bin\/node' '\/Users\/O'\\''Brien\/my dir\/mcp\/zloft-ssh-guard\/antigravity\.mjs' 2>\/dev\/null\)/)
  assert.ok(isOwnedAntigravityEntry(buildHookEntry('/usr/local/bin/node', "/Users/O'Brien/my dir/mcp/zloft-ssh-guard/antigravity.mjs", 'darwin')))

  const winPre = buildHookCommand('C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\Demo User\\resources\\mcp-ssh-server\\hooks\\zloft-ssh-guard\\antigravity.mjs', false, 'win32')
  assert.equal(
    winPre,
    '""C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Demo User\\resources\\mcp-ssh-server\\hooks\\zloft-ssh-guard\\antigravity.mjs" || echo {"decision":"deny","reason":"ZLoft SSH guard failed to start. Please check ZLoft installation."}"',
  )
  assert.ok(isOwnedAntigravityEntry(buildHookEntry('C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\Demo User\\resources\\mcp-ssh-server\\hooks\\zloft-ssh-guard\\antigravity.mjs', 'win32')))

  // Strict ownership rejects same-basename custom Python path, altered matcher, altered fallback, mismatched pair, and partial entries
  assert.equal(isOwnedAntigravityEntry({
    SessionStart: [{ type: 'command', command: 'python3 /work/team/zloft_ssh_guard.py --session-start', timeout: 5 }],
    PreToolUse: [{ matcher: 'call_mcp_tool|read_file|write_file|edit_file', hooks: [{ type: 'command', command: 'python3 /work/team/zloft_ssh_guard.py', timeout: 5 }] }],
  }), false)
  const officialEntry = buildHookEntry('/usr/local/bin/node', '/Users/demo/mcp/zloft-ssh-guard/antigravity.mjs', 'darwin')
  const alteredMatcher = structuredClone(officialEntry)
  alteredMatcher.PreToolUse[0].matcher = '*'
  assert.equal(isOwnedAntigravityEntry(alteredMatcher), false)
  const alteredFallback = structuredClone(officialEntry)
  alteredFallback.PreToolUse[0].hooks[0].command = alteredFallback.PreToolUse[0].hooks[0].command.replace('ZLoft SSH 安检启动失败', '自定义')
  assert.equal(isOwnedAntigravityEntry(alteredFallback), false)
  const mismatchedScript = structuredClone(officialEntry)
  mismatchedScript.PreToolUse[0].hooks[0].command = mismatchedScript.PreToolUse[0].hooks[0].command.replace('/Users/demo/', '/Users/other/')
  assert.equal(isOwnedAntigravityEntry(mismatchedScript), false)
  assert.equal(isOwnedAntigravityEntry({ SessionStart: officialEntry.SessionStart }), false)

  assert.throws(() => buildHookCommand('\\\\?\\C:\\node.exe', 'C:\\antigravity.mjs', false, 'win32'))
  assert.throws(() => buildHookCommand('C:\\node%1\\node.exe', 'C:\\antigravity.mjs', false, 'win32'))
  assert.throws(() => buildHookCommand('C:\\node!\\node.exe', 'C:\\antigravity.mjs', false, 'win32'))

  const existing = { 'other-guard': { enabled: false, PreToolUse: [] } }
  const entry = buildHookEntry('/usr/local/bin/node', '/tmp/mcp/zloft-ssh-guard/antigravity.mjs', 'darwin')
  const installed = mergeAntigravityHooks(existing, entry, true)
  assert.deepEqual(installed['other-guard'], existing['other-guard'])
  assert.equal(installed[HOOK_KEY].PreToolUse[0].matcher, MATCHER)
  assert.deepEqual(mergeAntigravityHooks(installed, entry, false), existing)
})

test('Antigravity CLI installer enforces 6-state status, conservative legacy Python protection, BOM/CRLF preservation, and safe uninstall', () => {
  const box = makeTempDir()
  try {
    const configDir = path.join(box, 'gemini-config')
    fs.mkdirSync(configDir, { recursive: true })
    const hooksFile = path.join(configDir, 'hooks.json')
    const initial = '\uFEFF{\r\n  "custom-hook": {\r\n    "enabled": true\r\n  }\r\n}\r\n'
    fs.writeFileSync(hooksFile, Buffer.from(initial, 'utf8'))

    const env = { ...process.env, GEMINI_CONFIG_DIR: configDir }
    const runOk = (...args) => JSON.parse(execFileSync(process.execPath, [installer, ...args], { env, encoding: 'utf8' }))
    const runRaw = (...args) => spawnSync(process.execPath, [installer, ...args], { env, encoding: 'utf8' })

    // 1. Dry-run & install
    const dry = runOk('--install', '--dry-run')
    assert.equal(dry.written, false)
    assert.equal(dry.wouldChange, true)
    assert.equal(dry.status, 'absent')

    const inst = runOk('--install')
    assert.equal(inst.written, true)
    assert.equal(inst.status, 'installed')
    assert.ok(inst.hooksBackup && fs.existsSync(inst.hooksBackup))
    const savedBuf = fs.readFileSync(hooksFile)
    assert.equal(savedBuf[0], 0xef)
    assert.equal(savedBuf[1], 0xbb)
    assert.equal(savedBuf[2], 0xbf)
    const savedText = savedBuf.subarray(3).toString('utf8')
    assert.ok(savedText.includes('\r\n'))
    const saved = JSON.parse(savedText)
    assert.deepEqual(saved['custom-hook'], { enabled: true })
    assert.equal(saved[HOOK_KEY].PreToolUse[0].matcher, MATCHER)

    // 2. Idempotent install & status
    assert.equal(runOk('--install').written, false)
    assert.equal(runOk('--status').status, 'installed')

    // 3. Uninstall removes owned hook cleanly
    const uninst = runOk('--uninstall')
    assert.equal(uninst.written, true)
    assert.equal(uninst.status, 'absent')
    assert.deepEqual(parseStrictJson(fs.readFileSync(hooksFile, 'utf8').replace(/^\uFEFF/, '')), { 'custom-hook': { enabled: true } })

    // 4. Legacy Python hook -> status=legacy_python, --install conservatively refused, --uninstall removes owned legacy hook
    fs.writeFileSync(
      hooksFile,
      JSON.stringify({
        'custom-hook': { enabled: true },
        [HOOK_KEY]: {
          SessionStart: [{ type: 'command', command: 'python3 ~/.gemini/config/scripts/zloft_ssh_guard.py --session-start', timeout: 5 }],
          PreToolUse: [{ matcher: 'call_mcp_tool|read_file|write_file|edit_file', hooks: [{ type: 'command', command: 'python3 ~/.gemini/config/scripts/zloft_ssh_guard.py', timeout: 5 }] }],
        },
      }),
    )
    assert.equal(runOk('--status').status, 'legacy_python')
    const refuseLegacy = runRaw('--install')
    assert.notEqual(refuseLegacy.status, 0)
    assert.match(refuseLegacy.stderr, /zloft_ssh_guard\.py/)
    assert.equal(runOk('--uninstall').status, 'absent')

    // 5. Mixed custom handler -> status=conflict, --install & --uninstall both refuse to touch
    fs.writeFileSync(
      hooksFile,
      JSON.stringify({
        [HOOK_KEY]: {
          SessionStart: [{ type: 'command', command: 'echo user-custom', timeout: 5 }],
        },
      }),
    )
    assert.equal(runOk('--status').status, 'conflict')
    assert.notEqual(runRaw('--install').status, 0)
    assert.notEqual(runRaw('--uninstall').status, 0)

    // 6. Disabled hook -> status=disabled, --install refuses
    fs.writeFileSync(hooksFile, JSON.stringify({ [HOOK_KEY]: { enabled: false } }))
    assert.equal(runOk('--status').status, 'disabled')
    assert.notEqual(runRaw('--install').status, 0)

    // 7. Duplicate key JSON -> rejected
    fs.writeFileSync(hooksFile, '{"a": 1, "\\u0061": 2}')
    assert.notEqual(runRaw('--status').status, 0)
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('Supervisor isolates malformed/concatenated/typed-violation/timeout/partial outputs and Shell fallback handles missing Node or entry', () => {
  const box = makeTempDir('agy-sup-')
  try {
    // 1. Healthy --self-test
    const selfRes = spawnSync(process.execPath, [guardScript, '--self-test'], { encoding: 'utf8' })
    assert.equal(selfRes.status, 0)
    assert.deepEqual(JSON.parse(selfRes.stdout.trim()), { ok: true, protocol: 'zloft-ssh-guard', version: 1 })

    // 2. Broken core missing -> --self-test fails with exit 1; PreToolUse returns exit 0 + valid deny
    const isolatedDir = path.join(box, 'broken-copy')
    fs.mkdirSync(isolatedDir, { recursive: true })
    const soloSup = path.join(isolatedDir, 'antigravity.mjs')
    fs.copyFileSync(guardScript, soloSup)
    const brokenSelf = spawnSync(process.execPath, [soloSup, '--self-test'], { encoding: 'utf8' })
    assert.equal(brokenSelf.status, 1)
    assert.equal(JSON.parse(brokenSelf.stdout.trim()).ok, false)

    const brokenPre = spawnSync(process.execPath, [soloSup], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 'call_mcp_tool', args: {} } }),
      encoding: 'utf8',
    })
    assert.equal(brokenPre.status, 0)
    assert.equal(JSON.parse(brokenPre.stdout.trim()).decision, 'deny')

    // 3. Fault injection into runSupervisor (covers B14 across all platforms)
    const faults = [
      ['empty', 'process.exit(0)'],
      ['empty-object', 'process.stdout.write("{}\\n")'],
      ['single-line-broken-json', 'process.stdout.write(\'{"decision":"deny","reason":}\\n\')'],
      ['double-concat-json', 'process.stdout.write(\'{"decision":"deny"}{"decision":"deny"}\\n\')'],
      ['wrong-reason-type', 'process.stdout.write(\'{"decision":"deny","reason":123}\\n\')'],
      ['unknown-key', 'process.stdout.write(\'{"decision":"allow","extra":true}\\n\')'],
      ['partial-before-exit-1', 'process.stdout.write(\'{"decision":"all\'); process.exit(1)'],
      ['timeout-ignore-sigterm', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
    ]
    for (const [name, code] of faults) {
      const fakeCore = path.join(box, `fake-${name}.mjs`)
      fs.writeFileSync(fakeCore, code, 'utf8')
      const out = runSupervisor({
        coreEntry: fakeCore,
        argv: [],
        stdinBuf: Buffer.from('{"hookEventName":"PreToolUse","toolCall":{"name":"read_file","args":{}}}'),
        timeoutMs: name === 'timeout-ignore-sigterm' ? 250 : 2000,
      })
      assert.equal(out.exitCode, 0, `fault ${name} must exit 0`)
      assert.equal(out.payload.decision, 'deny', `fault ${name} must return deny`)
      assert.equal(typeof out.payload.reason, 'string')
    }

    // 4. SessionStart strict nested field validation & reconstruction
    assert.equal(validateProtocolPayload('session_start', { injectSteps: [] }), null)
    assert.equal(validateProtocolPayload('session_start', { injectSteps: [{ systemMessage: { systemMessage: 123 } }] }), null)
    assert.equal(validateProtocolPayload('session_start', { injectSteps: [{ systemMessage: { systemMessage: '', metadata: { unknown: 'x' } } }] }), null)
    const validSs = validateProtocolPayload('session_start', {
      injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: 'ok' } } }],
    })
    assert.deepEqual(validSs, {
      injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: 'ok' } } }],
    })

    // 5. writeAllSync bounded retries & Supervisor CLI exits non-zero when final stdout write fails (D5)
    const chunks = []
    let calls = 0
    writeAllSync(1, Buffer.from('abcdef'), {
      writeFn: (_fd, buf, offset) => {
        calls++
        if (calls === 1) {
          const e = new Error('EAGAIN')
          e.code = 'EAGAIN'
          throw e
        }
        chunks.push(buf.subarray(offset, offset + 2).toString('utf8'))
        return Math.min(2, buf.length - offset)
      },
    })
    assert.equal(chunks.join(''), 'abcdef')
    assert.throws(
      () => writeAllSync(1, Buffer.from('abc'), { writeFn: () => 0, maxRetries: 3, maxDurationMs: 50 }),
      /停滞/,
    )
    // Partial write then throw, zero-byte stall, and persistent EAGAIN must all cause Supervisor CLI to exit 1 (never 0)
    const allowCore = path.join(box, 'allow-core.mjs')
    fs.writeFileSync(allowCore, 'process.stdout.write(\'{"decision":"allow"}\\n\')', 'utf8')
    let partialCalls = 0
    assert.equal(runSupervisorCli({
      coreEntry: allowCore,
      argv: [],
      stdinBuf: Buffer.from('{"hookEventName":"PreToolUse"}'),
      writeFn: () => {
        if (++partialCalls === 1) return 5
        throw new Error('EPIPE')
      },
    }), 1)
    assert.equal(runSupervisorCli({
      coreEntry: allowCore,
      argv: [],
      stdinBuf: Buffer.from('{"hookEventName":"PreToolUse"}'),
      writeFn: () => 0,
    }), 1)
    assert.equal(runSupervisorCli({
      coreEntry: allowCore,
      argv: [],
      stdinBuf: Buffer.from('{"hookEventName":"PreToolUse"}'),
      writeFn: () => { const e = new Error('EAGAIN'); e.code = 'EAGAIN'; throw e },
    }), 1)

    // Unix outer shell discards partial stdout when child exits 1 and emits a single valid deny JSON
    if (!isWin) {
      const partialExitScript = path.join(box, 'partial-exit.mjs')
      fs.writeFileSync(partialExitScript, 'process.stdout.write(\'{"decision":"all\'); process.exit(1)', 'utf8')
      const wrappedCmd = buildHookCommand(process.execPath, partialExitScript, false, 'darwin')
      const wrappedRun = runShellCommand(wrappedCmd, { env: process.env })
      assert.equal(wrappedRun.status, 0)
      assert.equal(JSON.parse(wrappedRun.stdout.trim()).decision, 'deny')
    }

    // 5b. --self-test stays deterministic even when real ~/.gemini/config/mcp_config.json is corrupt (N5)
    const corruptCfgDir = path.join(box, 'corrupt-gemini')
    fs.mkdirSync(corruptCfgDir, { recursive: true })
    fs.writeFileSync(path.join(corruptCfgDir, 'mcp_config.json'), '{not valid json', 'utf8')
    const isolatedSelf = spawnSync(process.execPath, [guardScript, '--self-test'], {
      env: { ...process.env, GEMINI_CONFIG_DIR: corruptCfgDir },
      encoding: 'utf8',
    })
    assert.equal(isolatedSelf.status, 0)
    assert.deepEqual(JSON.parse(isolatedSelf.stdout.trim()), { ok: true, protocol: 'zloft-ssh-guard', version: 1 })

    // 5c. clean() replaces control characters with U+FFFD rather than deleting them (N6)
    assert.equal(clean('foo\x00bar\u202ebaz'), 'foo\uFFFDbar\uFFFDbaz')

    // 6. Real OS shell execution (distinguishing healthy vs broken Node / missing entry / syntax error)
    const hub = path.join(box, '.zloft')
    fs.mkdirSync(path.join(hub, 'servers'), { recursive: true })
    fs.writeFileSync(path.join(hub, 'servers', 'prod.md'), '---\nid: prod\nname: 生产机\nhost: 10.0.0.9\nenv: 生产\n---\n')
    const shellEnv = {
      ...process.env,
      HOME: box,
      USERPROFILE: box,
      GEMINI_CONFIG_DIR: path.join(box, '.gemini', 'config'),
      ZLOFT_SERVER_HUB: hub,
      ZLOFT_GUARD_NO_NOTIFY: '1',
      ZLOFT_GUARD_HARD_DENY: '0',
    }
    const spaceDir = path.join(box, 'dir with spaces', 'zloft-ssh-guard')
    fs.mkdirSync(spaceDir, { recursive: true })
    for (const f of ['antigravity.mjs', 'antigravity-core.mjs', 'antigravity-context.mjs', 'ssh-policy.mjs', 'details.mjs', 'local.mjs', 'readonly.mjs']) {
      fs.copyFileSync(path.resolve('mcp/zloft-ssh-guard', f), path.join(spaceDir, f))
    }
    const spacedEntry = path.join(spaceDir, 'antigravity.mjs')

    const healthySsCmd = buildHookCommand(process.execPath, spacedEntry, true)
    const ssRun = runShellCommand(healthySsCmd, { env: shellEnv })
    assert.equal(ssRun.status, 0)
    const ssParsed = JSON.parse(ssRun.stdout.trim()).injectSteps[0].systemMessage
    assert.match(ssParsed.metadata.user_markdown, /zloft-ssh 远程安检已开启/)
    assert.match(ssParsed.systemMessage, /PreToolUse 安检 Hook 已开启/)
    assert.doesNotMatch(ssParsed.systemMessage, /⛔/)

    const healthyPreCmd = buildHookCommand(process.execPath, spacedEntry, false)
    const allowRun = runShellCommand(healthyPreCmd, {
      env: shellEnv,
      input: JSON.stringify({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'zloft-ssh', ToolName: 'host_list', Arguments: {} } } }),
    })
    assert.equal(allowRun.status, 0)
    assert.equal(JSON.parse(allowRun.stdout.trim()).decision, 'allow')

    const askRun = runShellCommand(healthyPreCmd, {
      env: shellEnv,
      input: JSON.stringify({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'zloft-ssh', ToolName: 'host_exec', Arguments: { host: 'prod', command: 'touch /tmp/x' } } } }),
    })
    assert.equal(askRun.status, 0)
    assert.equal(JSON.parse(askRun.stdout.trim()).decision, 'force_ask')

    const denyRun = runShellCommand(healthyPreCmd, {
      env: shellEnv,
      input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: path.join(hub, 'password-book.local.json') } } }),
    })
    assert.equal(denyRun.status, 0)
    assert.equal(JSON.parse(denyRun.stdout.trim()).decision, 'deny')

    // Missing Node binary -> shell fallback exits 0 with single valid deny JSON
    const badNodeCmd = buildHookCommand(path.join(box, 'nonexistent-node-bin'), spacedEntry, false)
    const badNodeRun = runShellCommand(badNodeCmd, { env: shellEnv })
    assert.equal(badNodeRun.status, 0)
    assert.equal(JSON.parse(badNodeRun.stdout.trim()).decision, 'deny')

    // Missing entry -> shell fallback exits 0 with single valid deny JSON
    const missingEntryCmd = buildHookCommand(process.execPath, path.join(box, 'missing', 'antigravity.mjs'), false)
    const missingEntryRun = runShellCommand(missingEntryCmd, { env: shellEnv })
    assert.equal(missingEntryRun.status, 0)
    assert.equal(JSON.parse(missingEntryRun.stdout.trim()).decision, 'deny')

    // Syntax-broken entry -> shell fallback exits 0 with single valid deny JSON
    const brokenSyntaxEntry = path.join(box, 'syntax-broken.mjs')
    fs.writeFileSync(brokenSyntaxEntry, 'const = {{{', 'utf8')
    const brokenSyntaxCmd = buildHookCommand(process.execPath, brokenSyntaxEntry, false)
    const brokenSyntaxRun = runShellCommand(brokenSyntaxCmd, { env: shellEnv })
    assert.equal(brokenSyntaxRun.status, 0)
    assert.equal(JSON.parse(brokenSyntaxRun.stdout.trim()).decision, 'deny')
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('Antigravity guard enforces Lazy+Eager 6 tools, hardened readonly allowlist, and host_job job_id contract', () => {
  const box = makeTempDir('agy-policy-')
  try {
    const hub = path.join(box, '.zloft')
    fs.mkdirSync(path.join(hub, 'servers'), { recursive: true })
    fs.writeFileSync(path.join(hub, 'servers', 'prod-api.md'), '---\nid: prod-api\nname: 生产API\nhost: 10.0.0.8\nport: 22\nenv: 生产\n---\n')
    const env = {
      ...process.env,
      HOME: box,
      USERPROFILE: box,
      GEMINI_CONFIG_DIR: path.join(box, '.gemini', 'config'),
      ZLOFT_SERVER_HUB: hub,
      ZLOFT_GUARD_NO_NOTIFY: '1',
      ZLOFT_GUARD_HARD_DENY: '0',
    }
    const invoke = (payload, extraEnv = {}) => {
      const res = spawnSync(process.execPath, [guardScript], {
        input: JSON.stringify(payload),
        env: { ...env, ...extraEnv },
        encoding: 'utf8',
      })
      assert.equal(res.status, 0, res.stderr)
      return JSON.parse(res.stdout.trim())
    }

    // Non-target Lazy & Eager MCP tools -> allow without auditing
    assert.equal(invoke({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'drawio', ToolName: 'create_diagram', Arguments: {} } } }).decision, 'allow')
    assert.equal(invoke({ toolCall: { name: 'mcp_drawio_create_diagram', args: {} } }).decision, 'allow')
    const logPath = path.join(box, '.gemini', 'config', 'logs', 'zloft_ssh_guard.log')
    assert.equal(fs.existsSync(logPath), false)

    // Lazy + Eager coverage for all 6 SSH tools
    const eagerCases = [
      ['mcp_zloft-ssh_host_list', {}, 'allow'],
      ['mcp_zloft_ssh_host_inspect', { host: 'prod-api' }, 'allow'],
      ['mcp__zloft_ssh__host_read', { host: 'prod-api', path: '/var/log/app.log' }, 'allow'],
      ['mcp_zloft-ssh_host_exec', { host: 'prod-api', command: 'ls -la /srv && df -h' }, 'allow'],
      ['mcp_zloft-ssh_host_exec', { host: 'prod-api', command: 'systemctl restart nginx' }, 'force_ask'],
      ['mcp_zloft_ssh_host_transfer', { host: 'prod-api', direction: 'download', local_path: path.join(box, 'out.log'), remote_path: '/var/log/a' }, 'allow'],
      ['mcp_znote_ssh_host_transfer', { host: 'prod-api', direction: 'upload', local_path: path.join(box, 'app.jar'), remote_path: '/srv/app.jar' }, 'force_ask'],
      ['mcp_zloft-ssh_host_job', { action: 'list' }, 'allow'],
      ['mcp_zloft-ssh_host_job', { action: 'status', job_id: 'j1' }, 'allow'],
      ['mcp_zloft-ssh_host_job', { action: 'output', job_id: 'j1' }, 'allow'],
      ['mcp_zloft-ssh_host_job', { action: 'cancel', job_id: 'j1' }, 'force_ask'],
      // Conditional job_id required contract (must deny when missing)
      ['mcp_zloft-ssh_host_job', { action: 'status' }, 'deny'],
      ['mcp_zloft-ssh_host_job', { action: 'output' }, 'deny'],
      ['mcp_zloft-ssh_host_job', { action: 'cancel' }, 'deny'],
      ['mcp_zloft-ssh_host_job', { action: 'unknown' }, 'deny'],
      // Unknown tool / unknown parameter -> deny
      ['mcp_zloft-ssh_host_nuke', { host: 'prod-api' }, 'deny'],
      ['mcp_zloft-ssh_host_list', { unexpected_flag: '1' }, 'deny'],
    ]
    for (const [name, args, expected] of eagerCases) {
      assert.equal(invoke({ toolCall: { name, args } }).decision, expected, `${name} ${JSON.stringify(args)}`)
    }
    // Lazy malformed JSON Arguments -> deny
    assert.equal(invoke({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'zloft-ssh', ToolName: 'host_list', Arguments: '{broken' } } }).decision, 'deny')

    // Hardened readonly parity with Codex: all dangerous diagnostic commands must NOT be allowed
    const dangerousCmds = [
      'env rm -rf /tmp/x',
      'sort -o /etc/passwd /tmp/a',
      'rg --pre sh pattern',
      'ss -K',
      'dmesg -C',
      'journalctl --vacuum-time=1s',
      'hostname evil',
      'date -s 20260101',
      '/tmp/evil/ls /',
      "sed -n '1w/tmp/x' /etc/hosts",
      "awk -i inplace '{print}' /tmp/f",
      'git log --textconv',
      'kubectl cluster-info dump',
      'ls $EVIL_VAR',
      'find *',
    ]
    for (const command of dangerousCmds) {
      const r = invoke({
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'zloft-ssh', ToolName: 'host_exec', Arguments: { host: 'prod-api', command } },
        },
      })
      assert.equal(r.decision, 'force_ask', `must intercept: ${command}`)
    }

    // Hard-deny mode upgrades force_ask to deny AND does NOT write last_pending_cmd.sh
    const pendingFile = path.join(box, '.gemini', 'config', 'logs', 'last_pending_cmd.sh')
    if (fs.existsSync(pendingFile)) fs.unlinkSync(pendingFile)
    const hardRes = invoke(
      {
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'zloft-ssh', ToolName: 'host_exec', Arguments: { host: 'prod-api', command: 'rm -rf /tmp/sensitive-marker-xyz' } },
        },
      },
      { ZLOFT_GUARD_HARD_DENY: '1' },
    )
    assert.equal(hardRes.decision, 'deny')
    assert.equal(fs.existsSync(pendingFile), false, 'hard_deny must not write last_pending_cmd.sh')

    // Audit log is JSONL and does NOT leak command bodies
    const logContent = fs.readFileSync(logPath, 'utf8')
    assert.doesNotMatch(logContent, /sensitive-marker-xyz/)
    for (const line of logContent.trim().split('\n')) {
      assert.ok(JSON.parse(line).time)
    }
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('Credential hard-deny (incl. upload, symlinked real target nlink=1, hardlinks), workspace config protection, pnpm zero-false-positive, and path semantics', () => {
  const box = makeTempDir('agy-paths-')
  try {
    const hub = path.join(box, '.zloft')
    const ws1 = path.join(box, 'ws1')
    const ws2 = path.join(box, 'ws2')
    const cfgDir = path.join(box, '.gemini', 'config')
    fs.mkdirSync(path.join(hub, 'servers'), { recursive: true })
    fs.mkdirSync(path.join(ws1, '.agents'), { recursive: true })
    fs.mkdirSync(path.join(ws2, '.agents'), { recursive: true })
    fs.mkdirSync(cfgDir, { recursive: true })

    // Real credential stored under innocuous name, linked by ~/.zloft/.vault.key (nlink === 1!)
    const realSecretTarget = path.join(box, 'innocent-store.dat')
    fs.writeFileSync(realSecretTarget, 'super-secret')
    const bookFile = path.join(hub, 'password-book.local.json')
    fs.writeFileSync(bookFile, '{"entries":[]}')
    const bookHardlink = path.join(box, 'book-hard-alias.txt')
    fs.linkSync(bookFile, bookHardlink)
    let symlinkCreated = false
    try {
      fs.symlinkSync(realSecretTarget, path.join(hub, '.vault.key'))
      symlinkCreated = true
    } catch (err) {
      if (!isWin) throw err
    }
    if (!isWin) assert.equal(symlinkCreated, true, 'symlink creation must run on POSIX')

    // Normal pnpm-style hardlink (non-secret, nlink === 2) -> must be ALLOWED on read_file
    const pnpmOrig = path.join(box, 'pnpm-store-pkg.js')
    const pnpmLinked = path.join(ws1, 'pkg.js')
    fs.writeFileSync(pnpmOrig, 'export const ok = 1\n')
    fs.linkSync(pnpmOrig, pnpmLinked)

    // Workspace config files & hardlink to config
    const wsMcpCfg = path.join(ws1, '.agents', 'mcp_config.json')
    const wsHooksCfg = path.join(ws2, '.agents', 'hooks.json')
    fs.writeFileSync(wsMcpCfg, JSON.stringify({ mcpServers: {} }))
    fs.writeFileSync(wsHooksCfg, JSON.stringify({}))
    const cfgHardlink = path.join(box, 'cfg-hard-alias.txt')
    fs.linkSync(wsMcpCfg, cfgHardlink)

    // Hardlink to shared guard module
    const localGuardCopy = path.join(box, 'guard-copy')
    fs.mkdirSync(localGuardCopy, { recursive: true })
    const modFile = path.join(localGuardCopy, 'readonly.mjs')
    fs.writeFileSync(modFile, 'export {}')
    const modHardlink = path.join(box, 'mod-hard-alias.txt')
    fs.linkSync(modFile, modHardlink)

    const env = {
      ...process.env,
      HOME: box,
      USERPROFILE: box,
      GEMINI_CONFIG_DIR: cfgDir,
      ZLOFT_SERVER_HUB: hub,
      ZLOFT_GUARD_NO_NOTIFY: '1',
      ZLOFT_GUARD_HARD_DENY: '0',
    }
    const baseEvent = { cwd: ws1, workspacePaths: [ws1, ws2] }
    const ctx = buildAntigravityContext({ event: baseEvent, env, home: box, guardDir: localGuardCopy })

    // 1. Secret read/write/download/upload -> ALL deny
    for (const mode of ['read', 'write', 'transfer_download', 'transfer_upload']) {
      assert.equal(checkAntigravityPath(bookFile, { mode, event: baseEvent, ctx }).decision, 'deny', `book ${mode}`)
      assert.equal(checkAntigravityPath(bookHardlink, { mode, event: baseEvent, ctx }).decision, 'deny', `book hardlink ${mode}`)
      if (symlinkCreated) {
        assert.equal(checkAntigravityPath(realSecretTarget, { mode, event: baseEvent, ctx }).decision, 'deny', `symlinked secret target nlink=1 ${mode}`)
      }
    }
    // MCP transfer trims leading/trailing whitespace like tools.ts:449
    assert.equal(checkAntigravityPath(`  ${bookFile}  `, { mode: 'transfer_upload', event: baseEvent, ctx }).decision, 'deny')

    // 2. Normal pnpm hardlink read_file -> allow (zero false positive!)
    assert.equal(checkAntigravityPath(pnpmLinked, { mode: 'read', event: baseEvent, ctx }).decision, 'allow')
    // Download over arbitrary multi-hardlink target -> deny
    assert.equal(checkAntigravityPath(pnpmLinked, { mode: 'transfer_download', event: baseEvent, ctx }).decision, 'deny')

    // 3. Workspace mcp_config.json / hooks.json / guard module / hardlinks -> write deny, read allow
    for (const p of [wsMcpCfg, wsHooksCfg, cfgHardlink, modFile, modHardlink]) {
      assert.equal(checkAntigravityPath(p, { mode: 'write', event: baseEvent, ctx }).decision, 'deny', `write ${p}`)
      assert.equal(checkAntigravityPath(p, { mode: 'read', event: baseEvent, ctx }).decision, 'allow', `read ${p}`)
    }

    // 4. Relative paths: forbidden for host_transfer; forbidden when cwd empty + multi-workspace; allowed when unique workspace
    assert.equal(checkAntigravityPath('relative.txt', { mode: 'transfer_download', event: baseEvent, ctx }).decision, 'deny')
    assert.equal(checkAntigravityPath('relative.txt', { mode: 'transfer_upload', event: baseEvent, ctx }).decision, 'deny')
    assert.equal(checkAntigravityPath('pkg.js', { mode: 'read', event: { workspacePaths: [ws1, ws2] }, ctx }).decision, 'deny')
    assert.equal(checkAntigravityPath('pkg.js', { mode: 'read', event: { workspacePaths: [ws1] }, ctx }).decision, 'allow')

    // 5. Platform-specific path semantics (Windows drive-relative/root-relative/UNC/device & POSIX backslash/colon)
    assert.equal(expandHomeForPlatform('~\\foo', 'darwin', '/Users/u'), '~\\foo')
    assert.equal(expandHomeForPlatform('~\\foo', 'win32', 'C:\\Users\\u'), 'C:\\Users\\u\\foo')
    assert.equal(normalizeComparePath('/tmp/dir\\', 'darwin'), '/tmp/dir\\')
    if (!isWin) {
      // POSIX filename containing colon (e.g. hooks.json:notes) is NOT an NTFS stream of hooks.json (N3)
      const posixColon = path.join(ws1, 'hooks.json:notes')
      assert.equal(checkAntigravityPath(posixColon, { mode: 'write', event: baseEvent, ctx }).decision, 'allow')
    }
    const winCtx = buildAntigravityContext({ event: {}, env: {}, home: 'C:\\Users\\u', platform: 'win32', guardDir: 'C:\\ZLoft\\hooks' })
    for (const badWin of ['C:foo.txt', '\\foo.txt', '\\\\server\\share\\a', '\\\\?\\C:\\a']) {
      assert.equal(checkAntigravityPath(badWin, { mode: 'read', event: {}, ctx: winCtx }).decision, 'deny', badWin)
    }

    // 6. MCP overriding HOME: credentials under overridden HOME (including symlink target & hardlink) MUST be protected (D1)
    const altHome = path.join(box, 'other-home')
    const altHub = path.join(altHome, '.zloft')
    fs.mkdirSync(altHub, { recursive: true })
    const altBook = path.join(altHub, 'password-book.local.json')
    fs.writeFileSync(altBook, '{"entries":[]}')
    const altBookHardlink = path.join(box, 'alt-home-book-hardlink.txt')
    fs.linkSync(altBook, altBookHardlink)
    const altRealKey = path.join(box, 'alt-innocent-key.bin')
    fs.writeFileSync(altRealKey, 'alt-key-material')
    if (!isWin) {
      fs.symlinkSync(altRealKey, path.join(altHub, '.vault.key'))
    }
    fs.writeFileSync(
      path.join(cfgDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'zloft-ssh': { env: { HOME: altHome, USERPROFILE: altHome } } } }),
    )
    const homeOverrideCtx = buildAntigravityContext({ event: baseEvent, env, home: box, guardDir: localGuardCopy })
    assert.equal(checkAntigravityPath('~/file.txt', { mode: 'transfer_upload', event: baseEvent, ctx: homeOverrideCtx }).decision, 'deny')
    for (const mode of ['read', 'write', 'transfer_upload', 'transfer_download']) {
      assert.equal(checkAntigravityPath(altBookHardlink, { mode, event: baseEvent, ctx: homeOverrideCtx }).decision, 'deny', `D1 alt HOME hardlink ${mode}`)
      if (!isWin) {
        assert.equal(checkAntigravityPath(altRealKey, { mode, event: baseEvent, ctx: homeOverrideCtx }).decision, 'deny', `D1 alt HOME symlinked key ${mode}`)
      }
    }

    // 6b. Corrupt mcp_config.json makes discovery indeterminate -> deny even non-existent paths & flag display ambiguity (D2)
    const corruptWs = path.join(box, 'corrupt-ws')
    fs.mkdirSync(path.join(corruptWs, '.agents'), { recursive: true })
    fs.writeFileSync(path.join(corruptWs, '.agents', 'mcp_config.json'), '{corrupt json', 'utf8')
    const corruptEvent = { cwd: corruptWs, workspacePaths: [corruptWs] }
    const corruptCtx = buildAntigravityContext({ event: corruptEvent, env, home: box, guardDir: localGuardCopy })
    assert.equal(corruptCtx.hubDiscoveryIndeterminate, true)
    assert.equal(corruptCtx.resolveDisplayHub('zloft-ssh').ambiguous, true)
    assert.equal(checkAntigravityPath(path.join(corruptWs, 'brand-new-file.txt'), { mode: 'read', event: corruptEvent, ctx: corruptCtx }).decision, 'deny')
    assert.equal(checkAntigravityPath(path.join(corruptWs, 'brand-new-file.txt'), { mode: 'write', event: corruptEvent, ctx: corruptCtx }).decision, 'deny')

    // 6c. Missing, empty, or conflicting Path/path on file tools -> deny (N2)
    for (const badFileCall of [
      { name: 'read_file', args: {} },
      { name: 'read_file', args: { Path: '' } },
      { name: 'write_file', args: { Path: '/tmp/a', path: '/tmp/b' } },
    ]) {
      const r = runCore(Buffer.from(JSON.stringify({ hookEventName: 'PreToolUse', toolCall: badFileCall })), {
        env,
        home: box,
        writeAudit: () => {},
        notifyFn: () => {},
      })
      assert.equal(r.payload.decision, 'deny', JSON.stringify(badFileCall))
    }

    // 6d. Ancestor symlink in log directory must be rejected whether final dir exists or not (D3)
    if (!isWin) {
      const realSink = path.join(box, 'real-sink')
      fs.mkdirSync(path.join(realSink, 'existing-logs'), { recursive: true })
      const symParent = path.join(box, 'sym-parent')
      fs.symlinkSync(realSink, symParent)
      const viaSymExisting = path.join(symParent, 'existing-logs')
      const viaSymMissing = path.join(symParent, 'new-logs')
      assert.throws(() => prepareLogs(viaSymExisting, { home: box }), /符号链接/)
      assert.throws(() => audit(viaSymExisting, { tool: 't', decision: 'allow' }), /符号链接/)
      assert.throws(() => writePendingScript(viaSymMissing, '#!/bin/sh\n'), /符号链接/)
      assert.equal(fs.existsSync(path.join(realSink, 'existing-logs', 'zloft_ssh_guard.log')), false)
      assert.equal(fs.existsSync(path.join(realSink, 'new-logs')), false)
    }

    // 6e. Valid symlinked ~/.zloft hub still protects canonical secrets while allowing normal files; dangling secret symlink fails closed
    if (!isWin) {
      const symHome = path.join(box, 'sym-hub-home')
      const realHubDir = path.join(box, 'real-external-hub')
      fs.mkdirSync(symHome, { recursive: true })
      fs.mkdirSync(realHubDir, { recursive: true })
      const extSecret = path.join(realHubDir, 'password-book.local.json')
      fs.writeFileSync(extSecret, '{"entries":[]}')
      const extHardlink = path.join(box, 'ext-hub-secret-alias.txt')
      fs.linkSync(extSecret, extHardlink)
      fs.symlinkSync(realHubDir, path.join(symHome, '.zloft'))
      const symHubCtx = buildAntigravityContext({
        event: baseEvent,
        env: { HOME: symHome, GEMINI_CONFIG_DIR: cfgDir },
        home: symHome,
        guardDir: localGuardCopy,
      })
      assert.equal(symHubCtx.hubDiscoveryIndeterminate, false)
      assert.equal(checkAntigravityPath(pnpmLinked, { mode: 'read', event: baseEvent, ctx: symHubCtx }).decision, 'allow')
      assert.equal(checkAntigravityPath(extHardlink, { mode: 'read', event: baseEvent, ctx: symHubCtx }).decision, 'deny')

      const dangleHome = path.join(box, 'dangle-secret-home')
      fs.mkdirSync(path.join(dangleHome, '.zloft'), { recursive: true })
      fs.symlinkSync(path.join(box, 'not-created-yet.bin'), path.join(dangleHome, '.zloft', '.vault.key'))
      const dangleCtx = buildAntigravityContext({
        event: baseEvent,
        env: { HOME: dangleHome, GEMINI_CONFIG_DIR: cfgDir },
        home: dangleHome,
        guardDir: localGuardCopy,
      })
      assert.equal(checkAntigravityPath(pnpmLinked, { mode: 'read', event: baseEvent, ctx: dangleCtx }).decision, 'deny')
    }

    // 7. Indeterminate secret identity check (EACCES on secret hub) must NOT allow nlink===1 files (POSIX non-root)
    if (!isWin && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const lockedHub = path.join(box, 'locked-hub')
      fs.mkdirSync(lockedHub, { recursive: true })
      fs.writeFileSync(path.join(lockedHub, '.vault.key'), 'x')
      fs.chmodSync(lockedHub, 0o000)
      try {
        const lockedCtx = buildAntigravityContext({
          event: baseEvent,
          env: { ...env, ZLOFT_SERVER_HUB: lockedHub },
          home: box,
          guardDir: localGuardCopy,
        })
        const normalSingleLink = path.join(ws1, 'plain-nlink1.txt')
        fs.writeFileSync(normalSingleLink, 'hello')
        assert.equal(checkAntigravityPath(normalSingleLink, { mode: 'read', event: baseEvent, ctx: lockedCtx }).decision, 'deny')
      } finally {
        fs.chmodSync(lockedHub, 0o700)
      }
    }
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('Two-stage SPACE hub parity with hub.ts, multi-workspace hub ambiguity warning, auto-approve unknown/orca fallback, and concurrent/short-write audit safety', async () => {
  const box = makeTempDir('agy-hub-')
  try {
    // 1. Two-stage SPACE parity: ZLOFT_SPACE set WITHOUT servers/, ZNOTE_SPACE WITH servers/ -> must fall back to ~/.zloft
    const emptyHome = path.join(box, 'empty-home')
    const zloftSpaceNoServers = path.join(box, 'zloft-space-empty')
    const znoteSpaceWithServers = path.join(box, 'znote-space-valid')
    fs.mkdirSync(emptyHome, { recursive: true })
    fs.mkdirSync(zloftSpaceNoServers, { recursive: true })
    fs.mkdirSync(path.join(znoteSpaceWithServers, 'servers'), { recursive: true })

    const resolvedHub = computeEffectiveHubForEnv(
      { ZLOFT_SPACE: zloftSpaceNoServers, ZNOTE_SPACE: znoteSpaceWithServers },
      emptyHome,
    )
    assert.equal(resolvedHub, path.join(emptyHome, '.zloft'))

    // 2. Multi-workspace conflicting hubs for same serverName -> ambiguity warning
    const hubA = path.join(box, 'hubA')
    const hubB = path.join(box, 'hubB')
    const wsA = path.join(box, 'wsA')
    const wsB = path.join(box, 'wsB')
    const cfgDir = path.join(box, '.gemini', 'config')
    for (const d of [path.join(hubA, 'servers'), path.join(hubB, 'servers'), path.join(wsA, '.agents'), path.join(wsB, '.agents'), cfgDir]) {
      fs.mkdirSync(d, { recursive: true })
    }
    fs.writeFileSync(path.join(hubA, 'servers', 'web.md'), '---\nid: web\nname: 测试Web\nhost: 10.1.0.1\nenv: dev\n---\n')
    fs.writeFileSync(path.join(hubB, 'servers', 'web.md'), '---\nid: web\nname: 生产Web\nhost: 10.2.0.2\nenv: prod\n---\n')
    fs.writeFileSync(path.join(wsA, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { 'zloft-ssh': { env: { ZLOFT_SERVER_HUB: hubA } } } }))
    fs.writeFileSync(path.join(wsB, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { 'zloft-ssh': { env: { ZLOFT_SERVER_HUB: hubB } } } }))

    const ambigRes = runCore(
      Buffer.from(JSON.stringify({
        hookEventName: 'PreToolUse',
        workspacePaths: [wsA, wsB],
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'zloft-ssh', ToolName: 'host_exec', Arguments: { host: 'web', command: 'touch /tmp/a' } } },
      })),
      {
        env: { HOME: emptyHome, USERPROFILE: emptyHome, GEMINI_CONFIG_DIR: cfgDir, ZLOFT_GUARD_NO_NOTIFY: '1' },
        home: emptyHome,
        probeProcessTree: () => ({ mode: 'normal', source: 'test' }),
      },
    )
    assert.equal(ambigRes.payload.decision, 'force_ask')
    assert.match(ambigRes.payload.reason, /目标存在歧义/)

    // 3. Auto-approve detection: simulated unavailable ps -> Orca session triggers hard_deny, non-Orca stays unknown -> force_ask
    const unavailableProbe = () => ({ mode: 'unknown', source: 'ps-unavailable' })
    const orcaMode = detectSkipPermissionsMode(
      { transcriptPath: '/Users/u/Library/orca/agy-sessions/abc/transcript.jsonl' },
      { env: {}, platform: 'darwin', probeProcessTree: unavailableProbe },
    )
    assert.equal(orcaMode.mode, 'hard_deny')
    assert.equal(orcaMode.source, 'orca-session-fallback')

    const ssOrca = runCore(
      Buffer.from(JSON.stringify({ transcriptPath: '/Users/u/orca/agy-sessions/1/t.jsonl' })),
      {
        argv: ['--session-start'],
        env: { HOME: emptyHome, GEMINI_CONFIG_DIR: cfgDir },
        home: emptyHome,
        platform: 'win32',
      },
    )
    assert.match(ssOrca.payload.injectSteps[0].systemMessage.metadata.user_markdown, /硬拦截模式/)
    assert.match(ssOrca.payload.injectSteps[0].systemMessage.systemMessage, /⛔.*硬拦截模式/)

    const winUnknown = detectSkipPermissionsMode({}, { env: {}, platform: 'win32' })
    assert.equal(winUnknown.mode, 'unknown')

    // 3b. ps line parser checks last occurrence of repeated --dangerously-skip-permissions flags & rejects missing args (N1)
    assert.equal(parsePsProcessLine('1234').ok, false)
    assert.equal(parsePsProcessLine('1234   ').ok, false)
    assert.equal(parsePsProcessLine('1234 /usr/bin/agy --dangerously-skip-permissions=false --dangerously-skip-permissions=true').skipPermissions, true)
    assert.equal(parsePsProcessLine('1234 /usr/bin/agy --dangerously-skip-permissions --dangerously-skip-permissions=false').skipPermissions, false)
    assert.equal(parsePsProcessLine('1234 /usr/bin/agy --dangerously-skip-permissions').skipPermissions, true)

    // 4. Simulated real partial audit short-write must throw and fail-closed as deny with exit 0
    const shortLogDir = path.join(box, 'short-logs')
    const partialWriteFn = (fd, buf, off, len) => {
      const partial = Math.max(1, len - 5)
      fs.writeSync(fd, buf, off, partial)
      return partial
    }
    assert.throws(
      () => audit(shortLogDir, { tool: 'zloft-ssh:host_list', decision: 'allow' }, { writeSync: partialWriteFn }),
      /写入不完整/,
    )
    const shortCoreRes = runCore(
      Buffer.from(JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'zloft-ssh', ToolName: 'host_list', Arguments: {} } },
      })),
      {
        env: { HOME: emptyHome, GEMINI_CONFIG_DIR: cfgDir, ZLOFT_GUARD_NO_NOTIFY: '1' },
        home: emptyHome,
        writeAudit: (logs, entry) => audit(logs, entry, { writeSync: partialWriteFn }),
      },
    )
    assert.equal(shortCoreRes.exitCode, 0)
    assert.equal(shortCoreRes.payload.decision, 'deny')

    // 5. Concurrent first-create audit stress test (10 parallel child processes writing to brand-new log)
    const concLogDir = path.join(box, 'concurrent-logs')
    const workers = Array.from({ length: 10 }, (_, idx) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [guardScript], {
        env: {
          ...process.env,
          HOME: emptyHome,
          USERPROFILE: emptyHome,
          GEMINI_CONFIG_DIR: cfgDir,
          ZLOFT_GUARD_LOG_DIR: concLogDir,
          ZLOFT_GUARD_NO_NOTIFY: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let out = ''
      child.stdout.on('data', d => { out += d.toString('utf8') })
      child.on('error', reject)
      child.on('close', code => resolve({ idx, code, out }))
      child.stdin.end(JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'zloft-ssh', ToolName: 'host_inspect', Arguments: { host: `host-${idx}` } },
        },
      }))
    }))
    const results = await Promise.all(workers)
    for (const r of results) {
      assert.equal(r.code, 0)
      assert.equal(JSON.parse(r.out.trim()).decision, 'allow')
    }
    const logLines = fs.readFileSync(path.join(concLogDir, 'zloft_ssh_guard.log'), 'utf8').trim().split('\n')
    assert.equal(logLines.length, 10)
    const recordedHosts = logLines.map(l => JSON.parse(l).host).sort()
    assert.deepEqual(recordedHosts, Array.from({ length: 10 }, (_, i) => `host-${i}`).sort())

    // 6. Delayed async stdin pipe delivery must not fail with EAGAIN on non-blocking macOS pipes
    const delayedRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [guardScript], {
        env: {
          ...process.env,
          HOME: emptyHome,
          USERPROFILE: emptyHome,
          GEMINI_CONFIG_DIR: cfgDir,
          ZLOFT_GUARD_LOG_DIR: concLogDir,
          ZLOFT_GUARD_NO_NOTIFY: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let out = ''
      child.stdout.on('data', d => { out += d.toString('utf8') })
      child.on('error', reject)
      child.on('close', code => resolve({ code, out }))
      setTimeout(() => {
        child.stdin.end(JSON.stringify({
          hookEventName: 'PreToolUse',
          toolCall: {
            name: 'call_mcp_tool',
            args: { ServerName: 'zloft-ssh', ToolName: 'host_list', Arguments: {} },
          },
        }))
      }, 40)
    })
    assert.equal(delayedRes.code, 0)
    assert.equal(JSON.parse(delayedRes.out.trim()).decision, 'allow')
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})
