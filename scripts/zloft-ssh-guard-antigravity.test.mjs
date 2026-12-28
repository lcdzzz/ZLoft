import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  HOOK_KEY,
  buildHookCommand,
  buildHookEntry,
  mergeAntigravityHooks,
} from '../mcp/zloft-ssh-guard/antigravity/install.mjs'

const installer = path.resolve('mcp/zloft-ssh-guard/antigravity/install.mjs')
const guardScript = path.resolve('mcp/zloft-ssh-guard/antigravity/zloft_ssh_guard.py')

function findPython3() {
  for (const cmd of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    try {
      const out = execFileSync(cmd, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      if (/Python\s+3\./i.test(out)) return cmd
    } catch { /* next */ }
  }
  return null
}

function makeTempDir() {
  const base = path.resolve('.tooling/tmp')
  fs.mkdirSync(base, { recursive: true })
  return fs.mkdtempSync(path.join(base, 'agy-guard-'))
}

test('Antigravity hook command formatting and idempotent merge preserve other hooks', () => {
  const macCmd = buildHookCommand('python3', '/Users/demo/my dir/zloft_ssh_guard.py', true, 'darwin')
  assert.equal(macCmd, "python3 '/Users/demo/my dir/zloft_ssh_guard.py' --session-start")

  const winCmd = buildHookCommand('python', 'C:\\Users\\Demo User\\.gemini\\config\\scripts\\zloft_ssh_guard.py', false, 'win32')
  assert.equal(winCmd, 'python "C:\\Users\\Demo User\\.gemini\\config\\scripts\\zloft_ssh_guard.py"')

  const existing = {
    'other-guard': { enabled: false, PreToolUse: [] },
  }
  const entry = buildHookEntry('python3', '/tmp/zloft_ssh_guard.py', 'darwin')
  const installed = mergeAntigravityHooks(existing, entry, true)
  assert.deepEqual(installed['other-guard'], existing['other-guard'])
  assert.deepEqual(installed[HOOK_KEY], entry)

  const removed = mergeAntigravityHooks(installed, entry, false)
  assert.deepEqual(removed, existing)
})

test('Antigravity installer CLI handles dry-run, install, backup, idempotency, status and uninstall', () => {
  const box = makeTempDir()
  try {
    const configDir = path.join(box, 'gemini-config')
    fs.mkdirSync(configDir, { recursive: true })
    const hooksFile = path.join(configDir, 'hooks.json')
    const initial = { 'custom-hook': { enabled: true } }
    fs.writeFileSync(hooksFile, JSON.stringify(initial, null, 2) + '\n', 'utf8')

    const env = { ...process.env, GEMINI_CONFIG_DIR: configDir }
    const run = (...args) => JSON.parse(execFileSync(process.execPath, [installer, ...args], { env, encoding: 'utf8' }))

    const dry = run('--install', '--dry-run', '--python=python3')
    assert.equal(dry.written, false)
    assert.equal(dry.wouldChange, true)
    assert.equal(dry.status, 'absent')
    assert.equal(fs.existsSync(path.join(configDir, 'scripts', 'zloft_ssh_guard.py')), false)

    const inst = run('--install', '--python=python3')
    assert.equal(inst.written, true)
    assert.equal(inst.status, 'installed')
    assert.ok(inst.hooksBackup && fs.existsSync(inst.hooksBackup))
    assert.equal(fs.existsSync(path.join(configDir, 'scripts', 'zloft_ssh_guard.py')), true)

    const saved = JSON.parse(fs.readFileSync(hooksFile, 'utf8'))
    assert.deepEqual(saved['custom-hook'], initial['custom-hook'])
    assert.equal(saved[HOOK_KEY].PreToolUse[0].matcher, 'call_mcp_tool|read_file|write_file|edit_file')

    const second = run('--install', '--python=python3')
    assert.equal(second.written, false)
    assert.equal(second.status, 'installed')

    const status = run('--status', '--python=python3')
    assert.equal(status.status, 'installed')
    assert.equal(status.scriptMatches, true)

    const uninst = run('--uninstall', '--python=python3')
    assert.equal(uninst.written, true)
    assert.equal(uninst.status, 'absent')
    const afterUninst = JSON.parse(fs.readFileSync(hooksFile, 'utf8'))
    assert.deepEqual(afterUninst, initial)
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('Antigravity Python guard enforces read-only allowlist, force_ask cards, secret protection, and hard-deny mode', (t) => {
  const py = findPython3()
  if (!py) {
    t.skip('Python 3 not available in test environment')
    return
  }
  const box = makeTempDir()
  try {
    const hub = path.join(box, '.zloft')
    fs.mkdirSync(path.join(hub, 'servers'), { recursive: true })
    fs.writeFileSync(
      path.join(hub, 'servers', 'prod-api.md'),
      '---\nid: prod-api\nname: 生产API\nhost: 10.0.0.8\nport: 22\nenv: 生产\n---\n',
      'utf8',
    )
    const env = {
      ...process.env,
      HOME: box,
      USERPROFILE: box,
      ZLOFT_SERVER_HUB: hub,
      ZLOFT_GUARD_NO_NOTIFY: '1',
      ZLOFT_GUARD_HARD_DENY: '0',
    }
    const invoke = (payload, extraEnv = {}) => {
      const out = execFileSync(py, [guardScript], {
        input: JSON.stringify(payload),
        env: { ...env, ...extraEnv },
        encoding: 'utf8',
      })
      return JSON.parse(out)
    }

    // 1. SessionStart badge
    const ss = invoke({ hookEventName: 'SessionStart' })
    assert.match(ss.injectSteps[0].systemMessage.metadata.user_markdown, /zloft-ssh 远程安检已开启/)

    // 2. Read-only host_list and host_exec -> allow
    const allowList = invoke({
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'zloft-ssh', ToolName: 'host_list', Arguments: {} } },
    })
    assert.equal(allowList.decision, 'allow')

    const allowRead = invoke({
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'zloft-ssh', ToolName: 'host_exec', Arguments: { host: 'prod-api', command: 'ls -la /srv && df -h' } },
      },
    })
    assert.equal(allowRead.decision, 'allow')

    // 3. Mutating host_exec -> force_ask with plain-language summary + last_pending_cmd.sh
    const askDelete = invoke({
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'zloft-ssh', ToolName: 'host_exec', Arguments: { host: 'prod-api', command: 'rmdir -- /tmp/demo' } },
      },
    })
    assert.equal(askDelete.decision, 'force_ask')
    assert.match(askDelete.reason, /生产API/)
    assert.match(askDelete.reason, /10\.0\.0\.8/)
    assert.match(askDelete.reason, /rmdir -- \/tmp\/demo/)
    const pendingFile = path.join(box, '.gemini', 'config', 'logs', 'last_pending_cmd.sh')
    assert.equal(fs.existsSync(pendingFile), true)

    // 4. Hard-deny upgrade when ZLOFT_GUARD_HARD_DENY=1
    const hardDeny = invoke(
      {
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'zloft-ssh', ToolName: 'host_exec', Arguments: { host: 'prod-api', command: 'rm -rf /tmp/demo' } },
        },
      },
      { ZLOFT_GUARD_HARD_DENY: '1' },
    )
    assert.equal(hardDeny.decision, 'deny')
    assert.match(hardDeny.reason, /已硬拦截/)

    // 5. Secret file read protection
    const secretRead = invoke({
      toolCall: { name: 'read_file', args: { Path: path.join(hub, 'password-book.local.json') } },
    })
    assert.equal(secretRead.decision, 'force_ask')
    assert.match(secretRead.reason, /密码簿/)

    // 6. Self-protection against editing guard script
    const editSelf = invoke({
      toolCall: { name: 'edit_file', args: { Path: guardScript } },
    })
    assert.equal(editSelf.decision, 'force_ask')
    assert.match(editSelf.reason, /受保护的安全/)
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})
