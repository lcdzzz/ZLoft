import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import crypto from 'node:crypto'
import { encryptBookPayload } from './fixture.mjs'
import { loadPasswordBook, resolveWorkspaceRoot } from '../dist/store.js'
import { accounts, decryptBookPayload } from '../dist/vault.js'
import { assertWritable, setting } from '../dist/hub.js'
import { appendKnownHost, removeKnownHost } from '../dist/knownHosts.js'
import { dispatchToolCall } from '../dist/tools.js'

function home(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zloft-case-'))
  const env = { ...process.env }
  process.env.HOME = root
  process.env.USERPROFILE = root
  for (const k of Object.keys(env)) if (/^Z(NOTE|LOFT)_/.test(k)) delete process.env[k]
  t.after(() => {
    process.env = env
    fs.rmSync(root, { recursive: true, force: true })
  })
  return root
}
test('hub state, aliases and read-only TOFU/reset enforce marker with explicit paths', (t) => {
  const h = home(t)
  const old = path.join(h, '.znote'),
    current = path.join(h, '.zloft')
  assert.equal(resolveWorkspaceRoot(), current)
  fs.mkdirSync(path.join(h, 'space/servers'), { recursive: true })
  process.env.ZNOTE_SPACE = '~/space'
  assert.equal(resolveWorkspaceRoot(), path.join(h, 'space'))
  fs.mkdirSync(path.join(old, 'servers'), { recursive: true })
  fs.mkdirSync(current)
  assert.equal(resolveWorkspaceRoot(), old)
  const blocked = (dir) => {
    assert.throws(() => appendKnownHost(path.join(dir, 'known_hosts'), 'localhost', 22, 'test', 'key'))
    assert.throws(() => removeKnownHost(path.join(dir, 'known_hosts'), 'localhost', 22))
    assert(!fs.existsSync(path.join(dir, 'known_hosts')))
  }
  blocked(old)
  process.env.ZLOFT_SERVER_HUB = ' '
  process.env.ZNOTE_SERVER_HUB = '~/.zloft'
  assert.equal(resolveWorkspaceRoot(), current)
  blocked(current)
  process.env.ZLOFT_SERVER_HUB = '~/missing'
  assert.throws(() => resolveWorkspaceRoot())
  assert.equal(resolveWorkspaceRoot(old), old)
  process.env.ZLOFT_SERVER_HUB = current
  fs.writeFileSync(path.join(current, '.zloft-migrated'), '1')
  assertWritable(current)
  fs.writeFileSync(path.join(current, '.zloft-migrating'), '1')
  blocked(resolveWorkspaceRoot())
  const alias = path.join(h, 'link')
  fs.symlinkSync(old, alias, process.platform === 'win32' ? 'junction' : 'dir')
  blocked(alias)
  assert(
    accounts(alias).includes('master-key:' + crypto.createHash('sha256').update(alias).digest('hex').slice(0, 12)),
  )
  assert.equal(accounts(alias)[0], 'master-key')
  for (const key of [
    'SERVER_HUB',
    'SPACE',
    'VAULT_KEY_HEX',
    'VAULT_KEY_BACKEND',
    'SSH_POOL_TTL_MS',
    'SSH_MCP_ENTRY',
    'DEV_CONFIG_DIR',
    'GUARD_NO_NOTIFY',
  ]) {
    process.env['ZNOTE_' + key] = 'old'
    process.env['ZLOFT_' + key] = '  '
    assert.equal(setting(key), 'old')
    process.env['ZLOFT_' + key] = ' new '
    assert.equal(setting(key), 'new')
  }
})
test('legacy encrypted nested book read-only, v1 validation, malformed payloads and missing keys fail closed', async (t) => {
  const root = home(t)
  const nested = path.join(root, '.znote')
  fs.mkdirSync(nested)
  const file = path.join(nested, 'password-book.local.json')
  const entries = [{ id: 'demo', title: 'a', username: 'dev', password: 'sample' }]
  const old = encryptBookPayload(JSON.stringify({ entries }), nested, 'znote-password-book-v2')
  fs.writeFileSync(file, JSON.stringify(old))
  assert.deepEqual(loadPasswordBook(root).entries, entries)
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(old))
  process.env.ZNOTE_VAULT_KEY_HEX = '00'.repeat(32)
  assert.throws(() => loadPasswordBook(root))
  process.env.ZLOFT_VAULT_KEY_HEX = fs.readFileSync(path.join(nested, '.vault.key'), 'utf8')
  assert.deepEqual(loadPasswordBook(root).entries, entries)
  delete process.env.ZNOTE_VAULT_KEY_HEX
  delete process.env.ZLOFT_VAULT_KEY_HEX
  for (const attr of ['iv', 'tag']) assert.throws(() => decryptBookPayload({ ...old, [attr]: 'AA==' }, nested))
  for (const value of [
    { version: 1, entries },
    { version: 1, updatedAt: '1', entries, unknown: true },
    encryptBookPayload(JSON.stringify({ version: 1, updatedAt: '1', entries }), nested),
    { ...old, version: 1, entries },
    { ...old, cipher: 'other' },
    encryptBookPayload('{"entries":[{}]}', nested),
    encryptBookPayload('{}', nested),
  ]) {
    fs.writeFileSync(file, JSON.stringify(value))
    assert.throws(() => loadPasswordBook(root, false))
    assert.equal((await dispatchToolCall('host_list', {}, root)).isError, true)
  }
  fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: '1', entries }))
  assert.deepEqual(loadPasswordBook(root).entries, entries)
  fs.writeFileSync(file, JSON.stringify(old))
  fs.renameSync(path.join(nested, '.vault.key'), path.join(nested, 'backup'))
  assert.throws(() => loadPasswordBook(root))
  assert(!fs.existsSync(path.join(nested, '.vault.key')))
})
