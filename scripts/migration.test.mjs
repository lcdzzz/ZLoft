import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { encryptBookPayload } from '../mcp/ssh-server/test/fixture.mjs'

const helper = path.resolve('src-tauri/target/debug', process.platform === 'win32' ? 'zloft.exe' : 'zloft')
const script = 'scripts/migrate-znote-to-zloft.mjs'
const tmp = path.resolve('.tooling/tmp')
before(() => {
  fs.mkdirSync(tmp, { recursive: true })
  execFileSync(process.execPath, ['scripts/desktop.mjs', 'helper'], { stdio: 'inherit' })
})
function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmp, 'migration-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const p = (...names) => path.join(root, ...names)
  const put = (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  const lib = 'notes/workspace-a'
  const libB = 'notes/workspace-b'
  for (const name of [lib, libB]) {
    put(p(name, '.gitignore'), 'custom\n')
    execFileSync('git', ['-C', p(name), 'init', '--quiet'])
    put(p(name, '.znote/attachments/x.png'), 'old')
    put(p(name, '.znote/history/key/100-0-ver'), 'snapshot')
    put(p(name, '.znote/unclaimed-history/item'), 'orphan')
  }
  put(p('.znote/servers/id.md'), 'server')
  put(p('.znote/known_hosts'), 'fingerprint')
  put(p('.znote/.znote/history/key/123'), 'manifest')
  put(p('.znote/server-envs.json'), '["dev"]')
  const payload = JSON.stringify({ entries: [{ id: 'a', username: 'u', password: 'sample', title: 'demo' }] })
  const envelope = encryptBookPayload(payload, p('.znote'), 'znote-password-book-v2')
  put(p('.znote/password-book.local.json'), JSON.stringify(envelope))
  put(p('Library/Application Support/com.znote.desktop/knowledge-bases.json'), '[]')
  const dir = p('Library/WebKit/com.znote.desktop/WebsiteData/Default/hash/hash/LocalStorage')
  fs.mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(path.join(dir, 'localstorage.sqlite3'))
  db.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value BLOB)')
  for (const [key, v] of [
    ['znote.theme', 'obsidian'],
    ['znote.pdf.page:文档', '4'],
    ['znote.password', 'never'],
  ]) {
    db.prepare('INSERT INTO ItemTable VALUES (?,?)').run(key, Buffer.from(v, 'utf16le'))
  }
  db.close()
  function run(...params) {
    return spawnSync(process.execPath, [script, '--helper', helper, '--root', root, '--lib', lib, '--lib', libB, ...params], {
      encoding: 'utf8',
      timeout: 15000,
    })
  }
  return { root, p, put, run, lib, envelope }
}
test('dry run, interrupted resume, backups, UUID conflicts, whitelist, stable retries', (t) => {
  const { p, put, run, lib, envelope } = fixture(t)
  const id = crypto.randomUUID(),
    same = crypto.randomUUID()
  for (const ns of ['.znote', '.zloft'])
    for (const uid of [id, same]) {
      const item = p(lib, ns, 'trash', uid)
      put(path.join(item, 'item.json'), JSON.stringify({ id: uid, path: 'a.md', timestamp: 1 }))
      put(path.join(item, 'payload'), uid === id ? ns : 'same')
    }
  const dry = run('--dry-run')
  assert.equal(dry.status, 0, dry.stderr)
  assert(!fs.existsSync(p('.zloft')))
  assert(!fs.existsSync(p('.zloft-phase2-backup')))
  const interrupted = run('--apply', '--stop-after-copy')
  assert.match(interrupted.stderr, /模拟中断/)
  assert(fs.existsSync(p('.zloft/.zloft-migrating')))
  const result = run('--apply')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /VERIFIED 1/)
  assert(fs.existsSync(p('.zloft/.zloft-migrated')))
  assert(!fs.existsSync(p('.zloft/.zloft-migrating')))
  const text = (...a) => fs.readFileSync(p(...a), 'utf8')
  assert.equal(text('.zloft/known_hosts'), 'fingerprint')
  assert.equal(text('.zloft/.zloft/history/key/123'), 'manifest')
  assert.equal(text('.zloft/.vault.key'), text('.znote/.vault.key'))
  assert.equal(text('.znote/password-book.local.json'), JSON.stringify(envelope))
  const sealed = text('.zloft/password-book.local.json')
  assert.notEqual(JSON.parse(sealed).iv, envelope.iv)
  assert(!sealed.includes('sample'))
  assert.equal(text('.zloft-phase2-backup/snapshot', lib, '.gitignore'), 'custom\n')
  assert.equal(text(lib, '.znote/attachments/x.png'), 'old')
  assert.equal(text(lib, '.zloft/unclaimed-history/item'), 'orphan')
  for (const ns of ['.znote', '.zloft']) assert(text(lib, '.gitignore').includes(ns + '/.vault.key'))
  const dest = p(lib, '.zloft/trash')
  const ids = fs.readdirSync(dest)
  assert.equal(ids.length, 3)
  for (const name of ids) {
    assert.match(name, /^[0-9a-f-]{36}$/)
    assert.equal(JSON.parse(text(lib, '.zloft/trash', name, 'item.json')).id, name)
  }
  const prefs = JSON.parse(text('Library/Application Support/com.zloft.desktop/legacy-localstorage-import.json'))
  assert.deepEqual(prefs, { 'znote.theme': 'obsidian', 'znote.pdf.page:文档': '4' })
  assert.match(run('--apply').stdout, /already migrated/)
  assert.equal(text('.zloft/password-book.local.json'), sealed)
})
test('interrupted source drift and double hubs fail closed', (t) => {
  const { p, put, run } = fixture(t)
  run('--apply', '--stop-after-copy')
  put(p('.znote/known_hosts'), 'changed')
  assert.notEqual(run('--apply').status, 0)
  assert(!fs.existsSync(p('.zloft/.zloft-migrated')))
  const other = fixture(t)
  other.put(other.p('.zloft/servers/other.md'), 'untouched')
  assert.notEqual(other.run('--apply').status, 0)
})
test('second migration cannot acquire the same lock', async (t) => {
  const { root, run, p } = fixture(t)
  const child = spawn(helper, ['--migration-session'], { env: { ...process.env, HOME: root, USERPROFILE: root } })
  const exited = once(child, 'exit')
  try {
    assert.match(String((await once(child.stdout, 'data'))[0]), /LOCKED/)
    assert.notEqual(run('--apply').status, 0)
    assert(!fs.existsSync(p('.zloft')))
  } finally {
    child.stdin.end('finish\n')
    await exited
  }
})

test('damaged password book stops before any migration writes', (t) => {
  const { run, p, put, lib } = fixture(t)
  const source = p('.znote/password-book.local.json')
  put(source, '{')
  assert.notEqual(run('--apply').status, 0)
  assert.equal(fs.readFileSync(source, 'utf8'), '{')
  assert.equal(fs.readFileSync(p(lib, '.gitignore'), 'utf8'), 'custom\n')
  assert(!fs.existsSync(p('.zloft')))
})
test('successful migration, history collisions and rollback-safe copies', (t) => {
  const { run, p, put, lib } = fixture(t)
  put(p(lib, '.zloft/history/key/100-0-ver'), 'different')
  const result = run('--apply')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).fingerprints, 1)
  assert.equal(JSON.parse(result.stdout).hosts, 1)
  const dir = p(lib, '.zloft/unclaimed-history')
  const folder = fs.readdirSync(dir).find((x) => x !== 'item')
  assert.equal(fs.readFileSync(path.join(dir, folder, 'key/100-0-ver'), 'utf8'), 'snapshot')
  assert.equal(fs.readFileSync(p(lib, '.zloft/history/key/100-0-ver'), 'utf8'), 'different')
  assert.equal(fs.readFileSync(p(lib, '.znote/history/key/100-0-ver'), 'utf8'), 'snapshot')
})
