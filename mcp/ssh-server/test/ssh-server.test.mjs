import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { checkCommandSafety, isBinaryBuffer, redactSecrets, truncateUtf8 } from '../dist/guard.js'
import { removeKnownHost, verifyHostKey } from '../dist/knownHosts.js'
import { shutdownAllBackgroundJobs } from '../dist/jobs.js'
import { closeAllPooledConnections, getPoolStats } from '../dist/ssh.js'
import { extractServicesSummary, loadPasswordBook, loadServerManifests, resolveHostConnection, splitFrontmatter } from '../dist/store.js'
import { dispatchToolCall, TOOL_DEFINITIONS } from '../dist/tools.js'
import { encryptBookPayload } from './fixture.mjs'
import { decryptBookPayload, isEncryptedEnvelope } from '../dist/vault.js'


import {generateTestHostKeyPair,generateTestClientEd25519Key,startMockSshServer} from './mock.mjs'

test('splitFrontmatter and extractServicesSummary parse manifest accurately', () => {
  const md = `---
id: prod-order-01
name: 订单生产主节点
env: prod
host: 10.20.30.40
port: 22
username: appuser
auth_type: password
credential_id: cred-prod-order-01
default_dir: /opt/app
tags:
  - java
  - prod
---

# 订单生产主节点

## 部署服务与代码映射
| 服务名 | JAR 路径 | 端口 | 本地 Java 工程名 | 模块 |
|---|---|---|---|---|
| order-service | \`/opt/app/order/order-service.jar\` | 8081 | \`order-center\` | \`order-web\` |
`
  const { frontmatter, body } = splitFrontmatter(md)
  assert.equal(frontmatter?.id, 'prod-order-01')
  assert.equal(frontmatter?.credential_id, 'cred-prod-order-01')
  assert.deepEqual(extractServicesSummary(body), ['order-service -> order-center (8081)'])
})

test('guard blocks catastrophic commands and redacts secrets', () => {
  assert.equal(checkCommandSafety('rm -rf /', 'prod').allowed, false)
  assert.equal(checkCommandSafety('sudo mkfs.ext4 /dev/sda1', 'prod').allowed, false)
  assert.equal(checkCommandSafety('reboot', 'dev').allowed, false)
  assert.equal(checkCommandSafety('tail -n 100 /opt/app/logs/app.log', 'prod').allowed, true)
  assert.equal(checkCommandSafety('rm -rf /tmp/build-cache', 'dev').allowed, true)

  const masked = redactSecrets('login with SuperSecret99! and Bearer abcdef123456789', ['SuperSecret99!'])
  assert.ok(!masked.includes('SuperSecret99!'))
  assert.ok(masked.includes('***REDACTED***'))

  assert.equal(isBinaryBuffer(Buffer.from([0x68, 0x65, 0x00, 0x6c])), true)
  assert.equal(isBinaryBuffer(Buffer.from('hello utf8 中文')), false)

  const trunc = truncateUtf8('你好世界ABC', 7)
  assert.equal(trunc.truncated, true)
  assert.equal(trunc.text, '你好')
})

test('vault encrypts and decrypts password book with AES-256-GCM and detects tampering', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zloft-vault-test-'))
  try {
    const payload = JSON.stringify({
      entries: [{ id: 'c1', title: 'Prod', username: 'root', password: 'TopSecretPassword!99' }],
    })
    const envelope = encryptBookPayload(payload, dir)
    assert.equal(isEncryptedEnvelope(envelope), true)
    assert.equal(envelope.version, 2)
    assert.equal(envelope.cipher, 'aes-256-gcm')
    assert.ok(!JSON.stringify(envelope).includes('TopSecretPassword!99'))

    const bookPath = path.join(dir, 'password-book.local.json')
    fs.writeFileSync(bookPath, JSON.stringify(envelope, null, 2), 'utf8')

    const loaded = loadPasswordBook(dir, true)
    assert.equal(loaded.version, 2)
    assert.equal(loaded.vaultStatus?.encrypted, true)
    assert.equal(loaded.entries.length, 1)
    assert.equal(loaded.entries[0].password, 'TopSecretPassword!99')

    // Tamper ciphertext -> must fail GCM authentication
    const tampered = { ...envelope, ciphertext: Buffer.from('corrupted-data').toString('base64') }
    assert.throws(() => decryptBookPayload(tampered, dir), /解密校验失败/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('known_hosts supports TOFU, strict, off, MITM mismatch detection, and hashed entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zloft-kh-test-'))
  try {
    const khPath = path.join(dir, 'known_hosts')
    const key1 = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), crypto.randomBytes(32)])
    const key2 = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), crypto.randomBytes(32)])

    // strict rejects unknown host
    const strictUnknown = verifyHostKey({
      host: '10.1.2.3',
      port: 2222,
      keyBuf: key1,
      policy: 'strict',
      zloftKnownHostsPath: khPath,
      includeSystemKnownHosts: false,
    })
    assert.equal(strictUnknown.trusted, false)
    assert.equal(strictUnknown.status, 'unknown_strict')

    // tofu trusts and persists first key
    const first = verifyHostKey({
      host: '10.1.2.3',
      port: 2222,
      keyBuf: key1,
      policy: 'tofu',
      zloftKnownHostsPath: khPath,
      includeSystemKnownHosts: false,
    })
    assert.equal(first.trusted, true)
    assert.equal(first.status, 'tofu_added')

    // subsequent connection with same key matches
    const second = verifyHostKey({
      host: '10.1.2.3',
      port: 2222,
      keyBuf: key1,
      policy: 'strict',
      zloftKnownHostsPath: khPath,
      includeSystemKnownHosts: false,
    })
    assert.equal(second.trusted, true)
    assert.equal(second.status, 'matched')

    // different key triggers MITM mismatch
    const mitm = verifyHostKey({
      host: '10.1.2.3',
      port: 2222,
      keyBuf: key2,
      policy: 'tofu',
      zloftKnownHostsPath: khPath,
      includeSystemKnownHosts: false,
    })
    assert.equal(mitm.trusted, false)
    assert.equal(mitm.status, 'mismatch')
    assert.match(mitm.reason ?? '', /指纹变更告警/)

    // off skips verification
    const offRes = verifyHostKey({
      host: '10.1.2.3',
      port: 2222,
      keyBuf: key2,
      policy: 'off',
      zloftKnownHostsPath: khPath,
      includeSystemKnownHosts: false,
    })
    assert.equal(offRes.trusted, true)
    assert.equal(offRes.status, 'skipped')

    // removeKnownHost allows re-trusting key2
    assert.equal(removeKnownHost(khPath, '10.1.2.3', 2222), 1)
    const reAdded = verifyHostKey({
      host: '10.1.2.3',
      port: 2222,
      keyBuf: key2,
      policy: 'tofu',
      zloftKnownHostsPath: khPath,
      includeSystemKnownHosts: false,
    })
    assert.equal(reAdded.trusted, true)
    assert.equal(reAdded.status, 'tofu_added')

    // Hashed OpenSSH known_hosts entry matching
    const salt = crypto.randomBytes(20)
    const hash = crypto.createHmac('sha1', salt).update('hashed.example.internal').digest()
    fs.appendFileSync(
      khPath,
      `|1|${salt.toString('base64')}|${hash.toString('base64')} ssh-ed25519 ${key1.toString('base64')}\n`,
    )
    const hashedMatch = verifyHostKey({
      host: 'hashed.example.internal',
      port: 22,
      keyBuf: key1,
      policy: 'strict',
      zloftKnownHostsPath: khPath,
      includeSystemKnownHosts: false,
    })
    assert.equal(hashedMatch.trusted, true)
    assert.equal(hashedMatch.status, 'matched')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('store and tool dispatch support tag filter, encrypted book, key auth, and jump loop detection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zloft-ssh-test-'))
  try {
    fs.mkdirSync(path.join(dir, 'servers'), { recursive: true })
    const keyFile = path.join(dir, 'id_test')
    fs.writeFileSync(keyFile, generateTestClientEd25519Key().privateKey, 'utf8')

    fs.writeFileSync(
      path.join(dir, 'servers', 'prod-order-01.md'),
      `---
id: prod-order-01
name: 订单生产主节点
env: prod
host: 10.20.30.40
port: 22
username: appuser
auth_type: password
credential_id: cred-prod-order-01
default_dir: /opt/app
tags: [java, prod]
---

# 订单生产主节点

## 部署服务与代码映射
| 服务名 | JAR 路径 | 端口 | 本地 Java 工程名 | 模块 |
|---|---|---|---|---|
| order-service | \`/opt/app/order.jar\` | 8081 | \`order-center\` | \`order-web\` |
`,
      'utf8',
    )

    fs.writeFileSync(
      path.join(dir, 'servers', 'bastion-01.md'),
      `---
id: bastion-01
name: 跳板机
env: ops
host: 10.20.0.1
port: 22
username: ops
auth_type: key
private_key_path: ${keyFile}
host_key_policy: strict
tags: [bastion, gateway]
---
# 跳板机
`,
      'utf8',
    )

    fs.writeFileSync(
      path.join(dir, 'servers', 'loop-a.md'),
      `---\nid: loop-a\nhost: 10.0.0.1\nusername: root\nauth_type: key\nprivate_key_path: ${keyFile}\njump_host: loop-b\n---\n`,
      'utf8',
    )
    fs.writeFileSync(
      path.join(dir, 'servers', 'loop-b.md'),
      `---\nid: loop-b\nhost: 10.0.0.2\nusername: root\nauth_type: key\nprivate_key_path: ${keyFile}\njump_host: loop-a\n---\n`,
      'utf8',
    )

    // Store encrypted v2 book
    const envelope = encryptBookPayload(
      JSON.stringify({
        entries: [
          {
            id: 'cred-prod-order-01',
            title: '订单生产账号',
            username: 'appuser',
            password: 'MyUltraSecretPassword#2026',
          },
        ],
      }),
      dir,
    )
    fs.writeFileSync(path.join(dir, 'password-book.local.json'), JSON.stringify(envelope), 'utf8')

    assert.equal(TOOL_DEFINITIONS.length, 6)

    const manifests = loadServerManifests(dir)
    assert.equal(manifests.length, 4)

    const resolved = resolveHostConnection(dir, 'prod-order-01')
    assert.equal(resolved.username, 'appuser')
    assert.equal(resolved.password, 'MyUltraSecretPassword#2026')
    assert.equal(resolved.authType, 'password')

    const resolvedKey = resolveHostConnection(dir, 'bastion-01')
    assert.equal(resolvedKey.authType, 'key')
    assert.ok(Buffer.isBuffer(resolvedKey.privateKey))
    assert.equal(resolvedKey.hostKeyPolicy, 'strict')

    // Jump loop must throw clear error
    assert.throws(() => resolveHostConnection(dir, 'loop-a'), /跳板机循环引用/)

    // host_list tag filter works (case-insensitive)
    const tagRes = await dispatchToolCall('host_list', { tag: 'BASTION' }, dir)
    assert.equal(tagRes.isError, undefined)
    const parsedTag = JSON.parse(tagRes.content[0].text)
    assert.equal(parsedTag.count, 1)
    assert.equal(parsedTag.hosts[0].id, 'bastion-01')
    assert.equal(parsedTag.hosts[0].auth_type, 'key')
    assert.equal(parsedTag.hosts[0].has_credential, true)

    // host_list without password leak
    const listRes = await dispatchToolCall('host_list', { tag: 'java' }, dir)
    assert.equal(listRes.isError, undefined)
    assert.ok(!listRes.content[0].text.includes('MyUltraSecretPassword#2026'))
    const parsedList = JSON.parse(listRes.content[0].text)
    assert.equal(parsedList.count, 1)
    assert.equal(parsedList.hosts[0].id, 'prod-order-01')

    const inspectRes = await dispatchToolCall('host_inspect', { host: 'prod-order-01', include_remote: false }, dir)
    assert.equal(inspectRes.isError, undefined)
    const parsedInspect = JSON.parse(inspectRes.content[0].text)
    assert.ok(parsedInspect.manifest.includes('order-center'))
    assert.ok(!inspectRes.content[0].text.includes('MyUltraSecretPassword#2026'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('end-to-end SSH pool reuse, private key auth, jump host forwarding, host key verification, and async background jobs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zloft-ssh-e2e-'))
  const bastionHostKey = generateTestHostKeyPair().privateKey
  const targetHostKey = generateTestHostKeyPair().privateKey
  const clientKey = generateTestClientEd25519Key()
  const keyPath = path.join(dir, 'client_ed25519')
  fs.writeFileSync(keyPath, clientKey.privateKey, { mode: 0o600 })

  const bastion = await startMockSshServer({
    hostKeyPem: bastionHostKey,
    username: 'ops',
    acceptPublicKey: clientKey.publicKey,
    allowForward: true,
    label: 'bastion',
  })
  const target = await startMockSshServer({
    hostKeyPem: targetHostKey,
    username: 'app',
    acceptPassword: 'TargetPass#2026',
    label: 'target',
  })

  try {
    fs.mkdirSync(path.join(dir, 'servers'), { recursive: true })
    const envelope = encryptBookPayload(
      JSON.stringify({
        entries: [{ id: 'cred-target', title: 'Target', username: 'app', password: 'TargetPass#2026' }],
      }),
      dir,
    )
    fs.writeFileSync(path.join(dir, 'password-book.local.json'), JSON.stringify(envelope), 'utf8')

    fs.writeFileSync(
      path.join(dir, 'servers', 'bastion.md'),
      `---
id: bastion
name: Bastion
env: ops
host: 127.0.0.1
port: ${bastion.port}
username: ops
auth_type: key
private_key_path: ${keyPath}
host_key_policy: tofu
---
# Bastion
`,
    )
    fs.writeFileSync(
      path.join(dir, 'servers', 'target.md'),
      `---
id: target
name: Target
env: prod
host: 127.0.0.1
port: ${target.port}
username: app
auth_type: password
credential_id: cred-target
jump_host: bastion
host_key_policy: tofu
---
# Target
`,
    )

    // 1. First exec via jump host (private key -> bastion -> password -> target)
    const res1 = await dispatchToolCall('host_exec', { host: 'target', command: 'echo hello-1' }, dir)
    assert.equal(res1.isError, undefined, res1.content[0].text)
    const body1 = JSON.parse(res1.content[0].text)
    assert.equal(body1.exit_code, 0)
    assert.equal(body1.stdout, 'OUT:target:echo hello-1')
    assert.equal(body1.stderr, 'ERR:target')
    assert.equal(body1.reused_connection, false)
    assert.equal(target.getConnectionCount(), 1)
    assert.equal(bastion.getConnectionCount(), 1)

    // 2. Second exec reuses pooled connection (no new TCP handshake!)
    const res2 = await dispatchToolCall('host_exec', { host: 'target', command: 'echo hello-2' }, dir)
    assert.equal(res2.isError, undefined, res2.content[0].text)
    const body2 = JSON.parse(res2.content[0].text)
    assert.equal(body2.stdout, 'OUT:target:echo hello-2')
    assert.equal(body2.reused_connection, true)
    assert.equal(target.getConnectionCount(), 1)
    assert.ok(getPoolStats().activeConnections >= 1)

    // 3. Verify TOFU wrote both bastion and target fingerprints to known_hosts
    const khContent = fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')
    assert.ok(khContent.includes(`[127.0.0.1]:${bastion.port}`))
    assert.ok(khContent.includes(`[127.0.0.1]:${target.port}`))

    // 4. Async background job: start, poll output incrementally, wait completion
    const bgStart = await dispatchToolCall(
      'host_exec',
      { host: 'target', command: '__SLOW_JOB__', background: true, timeout_sec: 30 },
      dir,
    )
    assert.equal(bgStart.isError, undefined, bgStart.content[0].text)
    const bgInfo = JSON.parse(bgStart.content[0].text)
    assert.equal(bgInfo.mode, 'background')
    assert.ok(bgInfo.job_id.startsWith('job-'))

    await new Promise(r => setTimeout(r, 320))
    const bgOut = await dispatchToolCall(
      'host_job',
      { action: 'output', job_id: bgInfo.job_id, stream: 'stdout' },
      dir,
    )
    assert.equal(bgOut.isError, undefined, bgOut.content[0].text)
    const outObj = JSON.parse(bgOut.content[0].text)
    assert.equal(outObj.status, 'completed')
    assert.equal(outObj.exit_code, 0)
    assert.ok(outObj.stdout.text.includes('step-1'))
    assert.ok(outObj.stdout.text.includes('step-done'))

    // 5. Async background job cancel
    const bgLong = await dispatchToolCall(
      'host_exec',
      { host: 'target', command: '__NEVER_ENDS__', background: true, timeout_sec: 30 },
      dir,
    )
    const longInfo = JSON.parse(bgLong.content[0].text)
    const cancelRes = await dispatchToolCall('host_job', { action: 'cancel', job_id: longInfo.job_id }, dir)
    assert.equal(cancelRes.isError, undefined)
    assert.equal(JSON.parse(cancelRes.content[0].text).status, 'cancelled')

    const listJobsRes = await dispatchToolCall('host_job', { action: 'list', host: 'target' }, dir)
    assert.equal(JSON.parse(listJobsRes.content[0].text).count, 2)
  } finally {
    target.beginClose()
    bastion.beginClose()
    shutdownAllBackgroundJobs()
    closeAllPooledConnections()
    await target.close()
    await bastion.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
