// Phase 2D only. The default mode inventories files without creating anything.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'

const { values: args } = parseArgs({
  options: {
    root: { type: 'string' },
    lib: { type: 'string', multiple: true },
    'dry-run': { type: 'boolean' },
    apply: { type: 'boolean' },
    helper: { type: 'string' },
    'stop-after-copy': { type: 'boolean' },
  },
})
const windows = process.platform === 'win32'
if (windows && !args.root) throw new Error('旧版 WebKit 迁移仅支持 macOS，Windows 需指定独立的 --root 副本')
const join = path.join
const repo = fileURLToPath(new URL('..', import.meta.url))
const home = fs.realpathSync(args.root || os.homedir())
const old = '.znote' // legacy compatibility
const oldId = 'com.znote.desktop' // legacy compatibility
const prefix = 'znote.' // legacy compatibility
const current = '.zloft'
const from = join(home, old),
  to = join(home, current)
const libs = (args.lib ?? []).map((p) => path.resolve(home, p))
const config = join(home, 'Library/Application Support')
const webkit = join(home, 'Library/WebKit', oldId)
const oldConfig = join(config, oldId),
  newConfig = join(config, 'com.zloft.desktop')
const backup = join(home, '.zloft-phase2-backup')
const marker = join(to, '.zloft-migrating'),
  done = join(to, '.zloft-migrated')
const book = 'password-book.local.json'
const hash = (data) => createHash('sha256').update(data).digest('hex')
const bytes = (p) => fs.readFileSync(p)
const json = (value) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const relative = (p) => path.relative(home, p)
const apply = args.apply && !args['dry-run']
const helper = path.resolve(args.helper || join(repo, 'ZLoft.app/Contents/MacOS/zloft'))
const rules = [old, current].flatMap((ns) =>
  [book, '*.local.*', '.vault.key', 'history/', 'trash/', 'unclaimed-history/', '.legacy-imported'].map(
    (f) => ns + '/' + f,
  ),
)

// Refuse links even in intermediate components. Never write through a path outside this home.
function stat(p) {
  assert(p === home || p.startsWith(home + path.sep), '路径超出指定根目录')
  let dir = home,
    info = fs.lstatSync(home)
  for (const part of relative(p).split(path.sep).filter(Boolean)) {
    dir = join(dir, part)
    info = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (!info) return undefined
    assert(!info.isSymbolicLink(), '拒绝符号链接 ' + relative(dir))
  }
  return info
}
function files(p) {
  const info = stat(p)
  if (!info) return []
  if (info.isFile()) return [p]
  assert(info.isDirectory(), '拒绝特殊文件 ' + relative(p))
  return fs
    .readdirSync(p)
    .sort()
    .flatMap((name) => files(join(p, name)))
}
function mkdir(p) {
  stat(p)
  fs.mkdirSync(p, { recursive: true, mode: 0o700 })
}
function protectDirectory(dir) {
  if (!windows) return fs.chmodSync(dir, 0o700)
  const system = join(process.env.SystemRoot, 'System32')
  const identity = execFileSync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
  const sid = identity.match(/"(S-1-[\d-]+)"\s*$/)?.[1]
  assert(sid, '无法识别当前 Windows 用户')
  execFileSync(join(system, 'icacls.exe'), [dir, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'])
}
function atomic(p, data, replace = false) {
  if (stat(p)) {
    if (bytes(p).equals(data)) return
    assert(replace, '目标冲突，保留双方并停止 ' + relative(p))
  }
  mkdir(path.dirname(p))
  const tmp = join(path.dirname(p), '.migration-' + randomUUID())
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  assert.equal(hash(bytes(tmp)), hash(data))
  fs.renameSync(tmp, p)
  assert.equal(hash(bytes(p)), hash(data))
}
function inventory(paths) {
  return Object.fromEntries(paths.flatMap(files).map((p) => [relative(p), hash(bytes(p))]))
}
function sourcePaths() {
  return [
    from,
    oldConfig,
    webkit,
    join(home, 'Library/Preferences', oldId + '.plist'),
    ...libs.map((p) => join(p, old)),
  ]
}
function harden(lib) {
  const p = join(lib, '.gitignore')
  const text = stat(p) ? bytes(p).toString() : ''
  const missing = rules.filter((rule) => !text.split(/\r?\n/).includes(rule))
  if (missing.length)
    atomic(
      p,
      Buffer.from(text.trimEnd() + '\n# ZLoft local credentials and history\n' + missing.join('\n') + '\n'),
      true,
    )
  if (stat(join(lib, '.git'))) {
    const git = (...argv) => execFileSync('git', ['--no-optional-locks', '-C', lib, ...argv], { encoding: 'utf8' })
    const tracked = git('ls-files', '--', old, current).trim().split('\n')
    assert(
      !tracked.some((name) =>
        /\/(password-book\.local\.json|\.vault\.key|history\/|trash\/|unclaimed-history\/)/.test(name),
      ),
      '敏感文件已被 Git 跟踪',
    )
    for (const rule of rules) git('check-ignore', '-q', '--', rule.replace('*', 'probe').replace(/\/$/, '/probe'))
  }
}
function exportSettings() {
  const result = {}
  const dbs = files(webkit).filter((p) => path.basename(p) === 'localstorage.sqlite3')
  for (const dbPath of dbs) {
    // SQLite may need its own SHM. Only open a scratch copy with its matching WAL.
    const temp = join(backup, 'sqlite', randomUUID(), 'storage.sqlite3')
    atomic(temp, bytes(dbPath))
    if (stat(dbPath + '-wal')) atomic(temp + '-wal', bytes(dbPath + '-wal'))
    const db = new DatabaseSync(temp, { readOnly: true })
    try {
      const rows = db.prepare('SELECT key, value FROM ItemTable WHERE key LIKE ?').all(prefix + '%')
      for (const { key, value } of rows) {
        if (
          !key.startsWith(prefix) ||
          !/^(theme|season|sidebarWidth|noteFormatBar|pinnedWorkspaces|workspace\.v1:.+|pdf\.page:.+|text-wrap|text-zoom)$/.test(
            key.slice(prefix.length),
          )
        )
          continue
        const raw = typeof value === 'string' ? value : new TextDecoder('utf-16le', { fatal: true }).decode(value)
        assert(!(key in result) || result[key] === raw, '不同 WebKit 数据库配置冲突')
        result[key] = raw
      }
    } finally {
      db.close()
    }
  }
  if (Object.keys(result).length) atomic(join(newConfig, 'legacy-localstorage-import.json'), json(result))
  return Object.keys(result).length
}
function copyEmptyDirs(src, dest) {
  if (!stat(src)?.isDirectory()) return
  mkdir(dest)
  for (const name of fs.readdirSync(src)) {
    const sub = join(src, name)
    if (stat(sub)?.isDirectory()) copyEmptyDirs(sub, join(dest, name))
  }
}
function migrateLibrary(lib, dest, transaction) {
  const src = join(lib, old),
    out = join(dest, current)
  for (const area of ['history', 'unclaimed-history', 'attachments']) {
    if (area === 'attachments' && lib === dest) continue // tracked paths stay in the knowledge base
    for (const f of files(join(src, area))) {
      let target = join(out, path.relative(src, f))
      if (stat(target) && !bytes(target).equals(bytes(f)) && area !== 'attachments') {
        target = join(
          out,
          'unclaimed-history',
          hash(relative(f)),
          path.basename(path.dirname(f)),
          path.basename(f),
        )
      }
      atomic(target, bytes(f))
    }
  }
  const trash = join(src, 'trash')
  for (const id of stat(trash) ? fs.readdirSync(trash).sort() : []) {
    if (id === '.DS_Store') continue
    assert(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id), '回收站 UUID 无效')
    const dir = join(trash, id)
    const all = files(dir)
    assert(stat(join(dir, 'item.json'))?.isFile(), '缺少回收站元数据')
    const item = JSON.parse(bytes(join(dir, 'item.json')))
    assert(
      item.id === id &&
        typeof item.path === 'string' &&
        item.path.length > 0 &&
        Number.isSafeInteger(item.timestamp) &&
        item.timestamp >= 0 &&
        stat(join(dir, 'payload')),
      '回收站元数据异常',
    )
    const preferred = join(out, 'trash', id)
    const key = relative(dir)
    const digest = (p) => files(p).map((f) => [path.relative(p, f), hash(bytes(f))])
    if (!transaction.trash[key]) {
      const conflict = stat(preferred) && JSON.stringify(digest(dir)) !== JSON.stringify(digest(preferred))
      transaction.trash[key] = conflict ? randomUUID() : id
      atomic(marker, json(transaction), true)
    }
    const mapped = transaction.trash[key]
    assert(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(mapped), '迁移记录 UUID 异常')
    for (const f of all) {
      const name = path.relative(dir, f)
      atomic(
        join(out, 'trash', mapped, name),
        name === 'item.json' && mapped !== id ? json({ ...item, id: mapped }) : bytes(f),
      )
    }
    copyEmptyDirs(join(dir, 'payload'), join(out, 'trash', mapped, 'payload'))
  }
  if (stat(src)) atomic(join(out, '.legacy-imported'), Buffer.from('1\n'))
}

async function run() {
  if (!apply) {
    const manifest = inventory([
      ...sourcePaths(),
      to,
      newConfig,
      ...libs.flatMap((p) => [join(p, current), join(p, '.gitignore')]),
    ])
    console.log(
      JSON.stringify({
        dryRun: true,
        files: Object.keys(manifest).length,
        interrupted: !!stat(marker),
        complete: !!stat(done),
      }),
    )
    return
  }
  assert(stat(from)?.isDirectory() && libs.every((p) => stat(p)?.isDirectory()), '缺少旧中心或知识库目录')
  assert(fs.statSync(helper).isFile(), '找不到 Rust 迁移程序')
  const child = spawn(helper, ['--migration-session'], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ...(args.root
        ? {
            ZLOFT_VAULT_KEY_BACKEND: 'file',
            ZLOFT_VAULT_KEY_HEX: '',
            [old.slice(1).toUpperCase() + '_VAULT_KEY_HEX']: '',
          }
        : {}),
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const exit = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const reply = async () => {
    const line = await lines.next()
    if (line.done) throw new Error('迁移锁或密码簿校验失败')
    return line.value
  }
  try {
    assert.equal(await reply(), 'LOCKED')
    const manifestPath = join(backup, 'manifest.json')
    if (!stat(marker) && stat(done)) {
      assert.equal(JSON.parse(bytes(done)).version, 1)
      console.log('already migrated')
      return
    }
    const books = [from, join(from, current), join(from, old)].map((p) => join(p, book)).filter((p) => stat(p))
    assert(books.length <= 1, '多个密码簿须人工核对归属')
    let expectedEntries
    if (books.length) {
      child.stdin.write('preflight\n')
      const ready = await reply()
      assert.match(ready, /^READY \d+$/)
      expectedEntries = Number(ready.split(' ')[1])
    }
    const sources = inventory(sourcePaths())
    let transaction
    if (stat(marker)) {
      transaction = JSON.parse(bytes(marker))
      assert.equal(transaction.sources, hash(json(sources)), '旧数据已变化，禁止自动续传')
      assert(stat(manifestPath)?.isFile(), '缺少迁移备份清单')
      const manifest = JSON.parse(bytes(manifestPath))
      for (const [name, digest] of Object.entries(manifest)) {
        const file = join(backup, 'snapshot', name)
        assert(stat(file) && hash(bytes(file)) === digest, '备份不完整')
      }
    } else {
      assert(!stat(to) || fs.readdirSync(to).every((n) => n === '.DS_Store'), '新旧中心冲突，禁止覆盖')
      if (windows) { mkdir(backup); protectDirectory(backup) }
      const manifest = inventory([
        ...sourcePaths(),
        ...libs.flatMap((p) => [join(p, current), join(p, '.gitignore')]),
        newConfig,
      ])
      // A previous interruption may already have hardened a library's ignore rules.
      if (stat(manifestPath)) {
        const original = JSON.parse(bytes(manifestPath))
        for (const [name, digest] of Object.entries(original)) {
          const file = join(backup, 'snapshot', name)
          assert(stat(file) && hash(bytes(file)) === digest, '备份校验失败')
          if (!libs.some((lib) => name === relative(join(lib, '.gitignore'))))
            assert.equal(manifest[name], digest, '源文件已改变')
        }
        for (const name of Object.keys(manifest)) {
          assert(
            name in original || libs.some((lib) => name === relative(join(lib, '.gitignore'))),
            '出现未备份文件',
          )
        }
      } else {
        for (const p of Object.keys(manifest)) atomic(join(backup, 'snapshot', p), bytes(join(home, p)))
        for (const dir of [...sourcePaths(), newConfig, ...libs.map((p) => join(p, current))]) {
          copyEmptyDirs(dir, join(backup, 'snapshot', relative(dir)))
        }
        atomic(manifestPath, json(manifest))
      }
      transaction = { version: 1, sources: hash(json(sources)), trash: {} }
      libs.forEach(harden)
      mkdir(to)
      protectDirectory(to)
      atomic(marker, json(transaction))
    }
    libs.forEach(harden)
    for (const f of files(from)) {
      const rel = path.relative(from, f).split(path.sep).join('/')
      if (
        rel.startsWith(old + '/') &&
        ['history', 'trash', 'attachments', 'unclaimed-history'].includes(rel.split('/')[1])
      )
        continue
      const target = join(to, rel)
      if (f === books[0] && stat(target)) continue // resumed after atomic re-encryption; Rust verifies all entries
      atomic(target, bytes(f))
    }
    for (const p of ['servers', 'known_hosts', 'server-envs.json']) {
      const source = join(from, p)
      if (stat(source)?.isDirectory()) mkdir(join(to, p))
    }
    if (args['stop-after-copy'] && args.root) throw new Error('模拟中断')
    migrateLibrary(from, to, transaction)
    for (const lib of libs) migrateLibrary(lib, lib, transaction)
    for (const f of files(oldConfig)) atomic(join(newConfig, path.relative(oldConfig, f)), bytes(f))
    const preferences = exportSettings()
    let vault = 'absent'
    if (books.length) {
      child.stdin.write('vault\n')
      vault = await reply()
      assert.equal(vault, 'VERIFIED ' + expectedEntries)
    }
    assert.deepEqual(inventory(sourcePaths()), sources, '源数据在迁移期间发生变化')
    const hostCount = (dir) => files(join(dir, 'servers')).filter((f) => f.endsWith('.md')).length
    assert.equal(hostCount(from), hostCount(to), '主机清单数量不一致')
    if (!windows) assert.equal(fs.statSync(to).mode & 0o777, 0o700, '中心目录权限异常')
    if (!windows) for (const f of files(to)) assert.equal(fs.statSync(f).mode & 0o777, 0o600, '新中心文件权限异常')
    for (const name of ['known_hosts', 'server-envs.json']) {
      if (stat(join(from, name))) assert.equal(hash(bytes(join(from, name))), hash(bytes(join(to, name))))
    }
    const fingerprints = (hub) => {
      const file = join(hub, 'known_hosts')
      return stat(file)
        ? bytes(file)
            .toString()
            .split(/\r?\n/)
            .filter((line) => line.trim() && !line.trim().startsWith('#')).length
        : 0
    }
    assert.equal(fingerprints(from), fingerprints(to))
    assert(child.exitCode === null && !child.signalCode, '独占迁移锁丢失')
    atomic(done, json({ version: 1, sources: transaction.sources }))
    fs.unlinkSync(marker)
    console.log(
      JSON.stringify({
        complete: true,
        vault,
        hosts: hostCount(to),
        fingerprints: fingerprints(to),
        preferences,
        verifiedFiles: Object.keys(sources).length,
      }),
    )
  } finally {
    if (child.exitCode === null) child.stdin.end('finish\n')
    const [code] = await exit
    assert.equal(code, 0, '独占迁移会话异常终止')
  }
}
run().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
