import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { PURE_READONLY_CMDS, VERSION_ONLY_CMDS, readonlyError } from '../mcp/zloft-ssh-guard/readonly.mjs'
import { fileError, localError, locations } from '../mcp/zloft-ssh-guard/local.mjs'
import { resolveHub, serverInfo, execCard } from '../mcp/zloft-ssh-guard/details.mjs'
import { run } from '../mcp/zloft-ssh-guard/guard.mjs'
import { appleScript, confirm, dialogSpec, environmentError } from '../mcp/zloft-ssh-guard/confirm.mjs'
import { commandFor, merge } from '../mcp/zloft-ssh-guard/install.mjs'
import { preToolUseTrustIssue, readHookTrustState, TRUST_STATE_FILE } from '../mcp/zloft-ssh-guard/trust.mjs'

const source = path.resolve(import.meta.dirname, '../mcp/zloft-ssh-guard')
const windows = process.platform === 'win32'
const text = file => fs.readFileSync(file, 'utf8')
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
}
function fixture(t) {
  const tmp = path.resolve(source, '../../.tooling/tmp')
  fs.mkdirSync(tmp, { recursive: true })
  const box = fs.mkdtempSync(path.join(tmp, "guard O'Brien 中文 "))
  t.after(() => fs.rmSync(box, { recursive: true }))
  const root = path.join(box, 'Codex Home')
  const logs = path.join(root, 'logs')
  const hub = path.join(box, 'hub')
  const env = { ...process.env, CODEX_HOME: root, HOME: box, USERPROFILE: box, ZLOFT_GUARD_NO_NOTIFY: '1',
    ZLOFT_SERVER_HUB: hub, ZNOTE_SERVER_HUB: '', ZLOFT_GUARD_LOG_DIR: '', ZLOFT_GUARD_NONINTERACTIVE: '1' }
  const opts = { cwd: box, encoding: 'utf8', timeout: 10000, env }
  // Captured with codex-cli 0.177.1, local Responses fixture and mock stdio MCP. IDs anonymized.
  const shared = { session_id: 'session', transcript_path: null, cwd: box, model: 'gpt-5.5', permission_mode: 'default' }
  const pre = (tool_name, tool_input) => ({ ...shared, turn_id: 'turn', hook_event_name: 'PreToolUse',
    tool_name, tool_input, tool_use_id: 'c1', ...(tool_name === 'apply_patch' ? { tool_target_is_remote: false } : {}) })
  const start = { ...shared, hook_event_name: 'SessionStart', source: 'startup' }
  const invoke = input => {
    const run = spawnSync(process.execPath, [path.join(source, 'guard.mjs')], { ...opts,
      input: typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input) + '\r\n' })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stderr, '')
    return JSON.parse(run.stdout)
  }
  const call = (name, args) => invoke(pre('mcp__zloft_ssh__host_' + name, args))
  return { root, logs, box, hub, env, opts, start, pre, invoke, call }
}
function denied(response, pattern = /拒绝/) {
  const out = response.hookSpecificOutput
  assert.equal(out?.hookEventName, 'PreToolUse')
  assert.equal(out.permissionDecision, 'deny')
  assert.match(out.permissionDecisionReason, pattern)
  return out.permissionDecisionReason
}
const allow = response => assert.deepEqual(response, {})

test('all utility names and supported subcommands, literal operators, CRLF, comments, pipelines', () => {
  const cases = [...PURE_READONLY_CMDS, ...[...VERSION_ONLY_CMDS].flatMap(cmd => ['-v', '-V', '-version', '--version'].map(v => cmd + ' ' + v)),
    "find /var -name '*.log' -type f -print", "sed -n '2,10p' a", "sed --quiet -e '/foo/p' a",
    "awk -F: '{print $1}' a", 'nginx -T -v', 'httpd -t', 'go version', 'crontab -l', 'git --version',
    'ip -4 -br a', 'ip -j -c=auto route get 127.0.0.1', 'ip link list', 'ip neigh ls', 'ip -Version',
    'git -C /srv --no-pager status --short', 'git --git-dir=/tmp/a --work-tree . -P log -1',
    'git remote', 'git remote -v', 'git remote get-url origin', 'git remote show -n origin',
    'git branch -avv', 'git branch --show-current', 'git branch --contains HEAD', 'git branch --list feature',
    'git tag -n10', 'git tag --list v1', 'git tag --verify v1', 'git tag --sort=-version:refname',
    "echo 'x && > & $(false) `false`' | grep 'x' 2>/dev/null", 'cat a 2>&1 || true; /bin/ls -l && pwd',
    '# comment\r\ncd /srv\r\n\r\n ls | wc -l\r\n', String.raw`echo a\&b; grep "a|b" x`,
    'hostname -I', 'date +%F', 'cat /var/log/*.log', 'ls *.log', 'echo "$HOME"']
  for (const [cmd, subs] of Object.entries({
    git: 'status log diff show rev-parse describe ls-files shortlog',
    systemctl: 'status is-active is-enabled list-units list-unit-files show cat',
    docker: 'ps logs inspect images stats top port version info -v --version',
    podman: 'ps logs inspect images stats top port version info -v --version',
    kubectl: 'get describe logs top version cluster-info',
  })) for (const sub of subs.split(' ')) cases.push(cmd + ' ' + sub)
  for (const cmd of cases) assert.equal(readonlyError(cmd), null, cmd)
})

test('dangerous argv, expansions, redirection and parser ambiguities are denied', () => {
  for (const cmd of [
    '', '# only', 'ls\rrm x', 'ls\nid\nrm x', 'cat a >out', 'id >>x', 'id 2>/dev/nullx', 'id <x',
    'id >&2', 'ls &', 'id |& cat', 'echo $(rm x)', 'echo "$(id)"', 'echo `id`', 'echo "`id`"',
    'echo ${v:=x}', 'cat <(id)', 'ls || rm x', 'ls;sudo id', 'id | tee x', 'ls &&', 'cat "x', "echo '",
    'ls\\\nrm x', '/tmp/ls', 'echo x; ./cat', 'eval id', 'bash -c id', 'env rm x', 'env -S id',
    'hostname new', 'date -s now', 'sort -o x', 'uniq a b', 'tree -o out', 'ss -K', 'dmesg -C',
    'journalctl --vacuum-size=1M', 'rg --pre=sh a', 'find . -exec rm {} \\;', 'find . -execdir id +',
    'find . "-de$SUFFIX"', 'find . -de*', 'sort "-$OPTIONS"', 'jinfo -J-javaagent:x',
    'find . -delete', 'find . -fprint0 x', 'find . -ok id', 'sed -i s/a/b/ x', 'sed -n -ni 1p x',
    'sed -n -f x', "sed -n 's/x/id/e' x", "sed -n 'w/tmp/x' x", 'awk -f x',
    "awk 'BEGIN { system (\"id\") }'", "awk '{print > \"x\"}'", "awk '{getline}'", "awk '{print | \"id\"}'",
    'systemctl restart app', 'docker exec x id', 'podman run x', 'kubectl apply -f x', 'kubectl cluster-info dump',
    'git -c x=y status', 'git --config-env=x=y log', 'git --exec-path=x diff', 'git -C', 'git diff --ext-diff',
    'git show --output=x', 'git remote show origin', 'git remote add x y', 'git branch new', 'git branch -D test',
    'git branch --set-upstream-to=x', 'git branch -am old new', 'git tag new', 'git tag -d old', 'git tag -f x',
    'git push', 'nginx -s reload', 'httpd -k stop', 'java -jar a', 'npm version major', 'node -e x',
    'go run x', 'crontab -r', 'ip -batch x', 'ip link set eth0 down', 'ip route del default',
  ]) assert.ok(readonlyError(cmd), cmd)
})

test('native event replay via UTF-8 stdin/stdout, both SSH names, audit without raw command or file content', t => {
  const { start, pre, invoke, call, logs } = fixture(t)
  const context = invoke(start).hookSpecificOutput
  assert.equal(context.hookEventName, 'SessionStart')
  assert.match(context.additionalContext, /ZLoft SSH/)
  for (const server of ['zloft_ssh', 'zloft-ssh', 'znote_ssh', 'znote-ssh']) {
    allow(invoke(pre('mcp__' + server + '__host_list', {})))
    denied(invoke(pre('mcp__' + server + '__future', {})), /未知/)
  }
  allow(call('inspect', { host: '测试', include_remote: false }))
  allow(call('read', { host: '测试', path: '/x', tail_lines: 12 }))
  allow(call('exec', { host: '测试', command: 'echo private-marker', background: true }))
  allow(call('job', { action: 'list' }))
  for (const action of ['status', 'output']) allow(call('job', { action, job_id: 'J' }))
  denied(call('job', { action: 'cancel', job_id: 'J' }), /SIGTERM/)
  denied(call('job', { action: 'restart' }), /未知/)
  const log = text(path.join(logs, 'zloft_ssh_guard.log'))
  assert.doesNotMatch(log, /private-marker/)
  const rows = log.trim().split('\n').map(JSON.parse)
  assert.equal(rows.filter(x => x.decision === 'allow').length, 10)
  assert.equal(rows.filter(x => x.decision === 'deny').length, 6)
  assert(rows.some(r => r.host === '测试'))
})

test('bad event, nested arguments, unknown tools, invalid UTF-8 and unavailable logs all fail closed', t => {
  const { pre, invoke, call, box, env } = fixture(t)
  for (const input of ['not JSON', 'null', '{}', Buffer.from([255]), pre('unknown', {}), pre('Bash', {}),
    pre('apply_patch', { command: 'garbage' }), pre('read_file', {}), pre('mcp__zloft_ssh__host_list', 'bad')]) denied(invoke(input))
  for (const args of [[], null, '{}', 1, { host: 'a', command: ['id'] }, { command: 'ls' },
    { host: 'a', command: 'ls', background: 'false' }, { host: 'a', command: 'ls', extra: true }]) denied(call('exec', args))
  denied(call('job', { action: 'output' }))
  denied(call('read', { host: 'a' }))
  denied(call('transfer', { direction: 'download', host: 'a' }))
  env.ZLOFT_GUARD_LOG_DIR = path.join(box, 'file')
  write(env.ZLOFT_GUARD_LOG_DIR, 'not a directory')
  denied(call('list', {}))
})

test('transfer checks native and foreign paths including mixed case, Windows streams, and symlinks', t => {
  const { box, call, root } = fixture(t)
  const args = { host: 'a', direction: 'download', local_path: path.join(box, 'report.txt'), remote_path: '/x' }
  allow(call('transfer', args))
  for (const local_path of [path.join(root, 'config.toml'), '~/.ssh/known_hosts', '~/.znote/password-book.local.json',
    '.zloft/.vault.key', 'C:\\User data\\.CoDeX\\HoOks.JsOn', 'd:/旧中心/KNOWN_HOSTS. ', 'C:\\a\\.VAULT.KEY:stream',
    'c:\\X\\mcp\\zloft-ssh-guard\\guard.mjs', 'a/.codex/hooks.json']) denied(call('transfer', { ...args, local_path }))
  denied(call('transfer', { ...args, direction: 'other' }), /未知/)
  denied(call('transfer', { ...args, direction: 'upload', overwrite: true }), /服务器：a[\s\S]*覆盖已有远端文件/)
  if (!windows) {
    write(path.join(root, 'hooks.json'), '{}')
    const alias = path.join(box, 'safe.txt')
    fs.symlinkSync(path.join(root, 'hooks.json'), alias)
    denied(call('transfer', { ...args, local_path: alias }))
    write(path.join(box, '.vault.key'), 'dummy')
    fs.symlinkSync(path.join(box, '.vault.key'), path.join(box, 'alias'))
    assert.ok(localError('Bash', { command: 'cat alias' }, box))
    fs.linkSync(path.join(box, '.vault.key'), path.join(box, 'second'))
    assert.ok(fileError('second', false, box))
  }
})

test('file tools, apply_patch and Bash including PowerShell, cmd, redirects and quoted fragments', t => {
  const { box, invoke, pre } = fixture(t)
  allow(invoke(pre('Bash', { command: 'cat foo' })))
  denied(invoke(pre('Bash', { command: 'cat .vault.key' })))
  const patch = '*** Begin Patch\r\n*** Add File: foo\r\n+test\r\n*** End Patch'
  allow(invoke(pre('apply_patch', { command: patch })))
  for (const header of ['Delete File: .codex/config.toml', 'Update File: foo\n*** Move to: .codex/hooks.json',
    'Add File: C:\\hub\\known_hosts', 'Update File: mcp/zloft-ssh-guard/local.mjs']) {
    denied(invoke(pre('apply_patch', { command: patch.replace('Add File: foo', header) })))
  }
  for (const command of ['cat "$HOME/.zloft/.vault.key"', 'cat ~/.znote/pass"word"-book.local.json',
    'Get-Content C:\\users\\me\\.ZLoft\\.VAULT.KEY', 'type %USERPROFILE%\\.znote\\password-book.local.json',
    'echo x > "$CODEX_HOME/hooks.json"', 'Set-Content "$env:CODEX_HOME\\config.toml" x',
    'rm ~/.ssh/known_hosts', 'cat x | tee ~/.codex/hooks.json', 'sed -i s/x/y/ mcp/zloft-ssh-guard/guard.mjs',
    'cat ~/.zloft/*', 'echo z >> ~/.codex/config.toml']) assert.ok(localError('Bash', { command }, box), command)
  assert.ok(!localError('Bash', { command: 'cat ~/.codex/config.toml' }, box))
  assert.ok(!localError('Bash', { command: 'cat "$CODEX_HOME/config.toml"' }, box))
  assert.ok(!fileError('C:/a/.codex/config.toml', false, box))
  for (const name of ['Read', 'mcp__fs__read_file', 'read_text_file', 'view_image']) denied(invoke(pre(name, { path: '.vault.key' })))
  for (const name of ['Edit', 'Write', 'write_file', 'edit_file']) denied(invoke(pre(name, { file_path: 'known_hosts' })))
  allow(invoke(pre('read_file', { path: '.codex/hooks.json' })))
})

test('local guarded reads: count audit lines and show time, with no remote policy change', { skip: windows }, t => {
  const { box, pre, invoke, call } = fixture(t)
  const log = '~/.codex/logs/zloft_ssh_guard.log'
  const original = `wc -l < ${log} && date '+%Y-%m-%d %H:%M:%S %Z %z'`
  allow(invoke(pre('Bash', { command: original })))
  allow(invoke(pre('exec_command', { cmd: 'wc -l < "$CODEX_HOME/logs/zloft_ssh_guard.log" && /bin/date -u +%FT%TZ' })))
  for (const command of [
    `wc -l <${log}`, `tail -n 5 ${log} | grep -F allow | wc -l`, `cat ${log} | rg -F host_exec`,
    'cat ~/.codex/hooks.json && head -n 2 ~/.codex/config.toml',
    'wc -l < "logs with spaces/zloft_ssh_guard.log"; date',
    `date && /usr/bin/wc -l ${log} || tail -1 ${log}`,
  ]) assert.equal(localError('Bash', { command }, box), undefined, command)
  denied(call('exec', { host: 'fixture', command: original }), /重定向/)
})

test('local guarded compounds deny unsafe stages, ambiguous syntax, and indirect secret reads', t => {
  const { box, pre, invoke } = fixture(t)
  const log = '~/.codex/logs/zloft_ssh_guard.log'
  const count = `wc -l < ${log}`
  denied(invoke(pre('Bash', { command: `${count} && date > ~/.codex/hooks.json` })))
  for (const command of [
    `${count} && date -s tomorrow`, `${count} && date 010101012025`, `${count} && date +%F >> other`,
    `${count} && touch x && date`, `echo x | tee ${log} | wc -l`, `cat ${log} | sh`,
    `${count} && rg --pre=cat text file`, `${count} && /tmp/date`, `${count} && env date`,
    `${count} && rg allow`, `${count} && rg allow .`, `${count} | rg allow ~/.zloft`,
    `${count} && \u00a0date`, `${count} && date\u00a0`, `${count} && cat ../link`,
    `${count} && cat ~/.zloft/.vault.key`, `cat password-book.local.json || ${count}`,
    `${count} && cat ~/.ssh/*`, `${count} && cat "$OTHER"`, `${count} && date "$(id)"`,
    `${count} && date \`id\``, `wc -l <(cat ${log}) && date`, `wc -l << ${log}`,
    `wc -l <> ${log}`, `wc -l <& ${log}`, `wc -l < ${log} < other`, `${count} & date`,
    `${count} &&`, `${count} && date '+%F`, `${count}\nrm x`, `${count} && cat x; chmod 600 y`,
  ]) assert.ok(localError('Bash', { command }, box), command)
  for (const name of ['PowerShell', 'cmd']) assert.ok(localError(name, { command: `${count} && date` }, box))
  if (!windows) {
    write(path.join(box, '.vault.key'), 'fixture')
    fs.symlinkSync('.vault.key', path.join(box, 'alias'))
    fs.linkSync(path.join(box, '.vault.key'), path.join(box, 'hardlink'))
    for (const file of ['alias', 'hardlink']) assert.ok(localError('Bash', { command: `${count} && cat ${file}` }, box))
  }
})

test('Windows shell text and unavailable drives do not turn ordinary arguments into file errors', t => {
  const { box } = fixture(t)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const lstat = fs.lstatSync
  // Keep real filesystem checks for relative paths, but never depend on a mapped Z: drive.
  t.mock.method(fs, 'lstatSync', (file, options) => {
    const normalized = String(file).replaceAll('\\', '/')
    if (/^Z:\/$/i.test(normalized)) return undefined
    if (/(?:^|\/)(?:[YZ]:\/|foo:bar|Accept: |foo\|bar)/i.test(normalized)) {
      throw Object.assign(Error('invalid Windows path'), { code: 'EINVAL' })
    }
    if (normalized.endsWith('/unreadable')) throw Object.assign(Error('access denied'), { code: 'EACCES' })
    return lstat(file, options)
  })
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    for (const tool of ['Bash', 'PowerShell']) {
      assert.ok(localError(tool, { command: 'wc -l < zloft_ssh_guard.log && date' }, box))
      for (const command of ['rg "// TODO" src/', 'git grep "// fix"', 'rg "foo:bar" src/', 'rg "foo|bar" src/',
        'curl -H "Accept: application/json"', 'echo Z:\\foo', 'echo Y:\\foo']) {
        assert.equal(localError(tool, { command }, box), undefined, command)
      }
    }
    assert.throws(() => fileError('Z:\\foo', true, box), { code: 'EINVAL' })
    assert.throws(() => fileError('foo:bar', false, box), { code: 'EINVAL' })
    assert.throws(() => fileError('// TODO', false, box), /网络或设备路径/)
    assert.throws(() => localError('Bash', { command: 'cat unreadable' }, box), { code: 'EACCES' })
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('Windows devices and UNC paths are blocked before wildcard filtering, and aliases still resolve', t => {
  const { box } = fixture(t)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  write(path.join(box, '.vault.key'), 'dummy')
  fs.linkSync(path.join(box, '.vault.key'), path.join(box, 'hard-alias'))
  if (!windows) {
    write(path.join(box, 'password-book.local.json'), 'dummy')
    fs.symlinkSync(path.join(box, 'password-book.local.json'), path.join(box, 'soft-alias'))
  }
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    for (const command of ['type \\\\?\\C:\\Users\\u\\.zloft\\password-book.local.json',
      'type \\\\?\\C:\\data\\alias', 'Get-Content "\\\\.\\PhysicalDrive0"', 'cat //./pipe/example',
      'cat \\\\server\\share\\.vault.key', 'Set-Content \\\\server\\share\\hooks.json x',
      'type \\\\server\\share\\alias', 'type \\\\?\\C:\\data\\a=b', 'tool --input=\\\\.\\pipe\\test',
      'echo Z:\\foo > Z:\\.codex\\config.toml',
      'rg "// TODO" hard-alias', 'type hard-alias:stream']) {
      assert.ok(localError('PowerShell', { command }, box), command)
    }
    if (!windows) assert.ok(localError('Bash', { command: 'cat soft-alias' }, box))
    assert.throws(() => fileError('\\\\?\\C:\\data\\alias', true, box), /网络或设备路径/)
    assert.throws(() => fileError('\\\\server\\share\\alias', false, box), /网络或设备路径/)
    assert.ok(fileError('hard-alias', false, box))
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('hub precedence, quoted TOML, old space fallback, YAML labels and production defaults', t => {
  const { root, box } = fixture(t)
  const cfg = path.join(root, 'config.toml')
  const legacySpace = path.join(box, 'old space')
  const current = path.join(box, '.zloft')
  const old = path.join(box, '.znote')
  const get = env => resolveHub(root, env, box)
  const env = { ZNOTE_SPACE: legacySpace }
  assert.equal(get(env), current)
  write(path.join(legacySpace, 'servers', 'a.md'), '---\nhost: 127.0.0.1\n---')
  assert.equal(get(env), legacySpace)
  assert.match(serverInfo('a', legacySpace).label, /⚠️ 生产/)
  write(path.join(old, 'known_hosts'), '')
  assert.equal(get(env), old)
  write(path.join(current, '.zloft-migrated'), '')
  assert.equal(get(env), current)
  write(cfg, "[mcp_servers.znote-ssh.env]\nZNOTE_SERVER_HUB = '~/legacy'")
  assert.equal(get(env), path.join(box, 'legacy'))
  env.ZNOTE_SERVER_HUB = old
  assert.equal(get(env), old)
  write(cfg, '[mcp_servers."zloft-ssh".env]\r\nZLOFT_SERVER_HUB = "~/test #1" # note\r\n[other]\r\nZLOFT_SERVER_HUB = "bad"')
  assert.equal(get(env), path.join(box, 'test #1'))
  assert.equal(get({ ...env, ZLOFT_SERVER_HUB: box }), box)
  assert.equal(locations({}, box).root, path.join(box, '.codex'))
  write(cfg, "[mcp_servers.zloft-ssh.env]\nZLOFT_SERVER_HUB = 'C:\\Data Folder\\hub'")
  if (windows) assert.equal(get({}), 'C:\\Data Folder\\hub')
  else assert.ok(get({}).endsWith('/C:/Data Folder/hub'))
})

test('exec review includes target, translation, bounded preview, complete private script and override logs', t => {
  const { call, env, box, hub } = fixture(t)
  const logs = env.ZLOFT_GUARD_LOG_DIR = path.join(box, 'custom logs')
  write(path.join(hub, 'servers', 'web.md'), '\uFEFF---\r\nid: Web\r\nname: "主站"\r\nhost: 192.0.2.1\r\nport: 2222\r\nenv: production # risk\r\ndefault_dir: /srv\r\n---\r\n')
  const command = "cd /srv && sudo cp 'a;b' a.bak && systemctl restart app; echo x >> file; rm -rf old; nginx -s reload; touch final"
  const reason = denied(call('exec', { host: 'web', command, timeout_sec: 90, background: true }))
  const pending = path.join(logs, 'last_pending_cmd.sh')
  for (const part of ['主站 (Web)', '192.0.2.1:2222', '⚠️ production', '工作目录：/srv', '后台任务', '90s', '备份', '重启服务 app',
    '追加写入', '强制递归删除', '平滑重载', '原脚本预览', `完整脚本见 ${pending}（共 7 行）`]) assert.ok(reason.includes(part), part)
  assert.doesNotMatch(reason, /touch final/)
  assert.match(text(pending), /cd \/srv &&\nsudo cp 'a;b' a.bak &&\nsystemctl restart app;[\s\S]*touch final\n$/)
  if (!windows) assert.equal(fs.statSync(pending).mode & 0o777, 0o600)
  denied(call('exec', { host: '主站', command: 'ls\r\npwd\r\nrm old', workdir: '/override' }), /工作目录：\/override[\s\S]*第 3 行/)
  assert.match(text(pending), /ls\npwd\nrm old/)
  assert.doesNotMatch(text(path.join(logs, 'zloft_ssh_guard.log')), /rm old/)
  write(path.join(hub, 'servers', 'web.md'), '---\nname: "broken\nhost: invalid\n---')
  denied(call('exec', { host: 'web', command: 'touch x' }), /清单解析异常/)
  assert.match(text(pending), /touch x/)
  const card = execCard({ command: 'tar -xf a.tar; echo hello | sudo tee -a log; git push' }, { label: 'a' }, 'blocked')
  assert.match(card.preview, /解压归档[\s\S]*追加写入文件 log[\s\S]*Git 操作/)
})

test('installer CLI: dry-run, existing unrelated hooks, CRLF, idempotency, invocation from a different cwd', t => {
  const { root, box, opts, pre } = fixture(t)
  const copy = path.join(box, 'Repo Folder', 'zloft-ssh-guard')
  fs.mkdirSync(copy, { recursive: true })
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.isFile()) fs.copyFileSync(path.join(source, entry.name), path.join(copy, entry.name))
  }
  assert.equal(fs.existsSync(path.join(copy, 'install.mjs')), true)
  const install = (...args) => spawnSync(process.execPath, [path.join(copy, 'install.mjs'), ...args], opts)
  const run = (...args) => {
    const res = install(...args)
    assert.equal(res.status, 0, res.stderr)
    return JSON.parse(res.stdout)
  }
  const file = path.join(root, 'hooks.json')
  assert.equal(run('--install', '--dry-run').wouldChange, true)
  assert.equal(run('--status').status, 'absent')
  assert.equal(fs.existsSync(root), false)
  const existing = { description: '用户', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'old' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'stop' }] }] } }
  write(file, JSON.stringify(existing, null, 2).replaceAll('\n', '\r\n'))
  const { command } = run('--install')
  const installed = text(file)
  assert.match(installed, /\r\n/)
  assert.equal(run('--install').written, false)
  assert.equal(run('--status').status, 'installed')
  assert.equal(text(file), installed)
  const hooks = JSON.parse(installed).hooks
  assert.equal(hooks.PreToolUse.length, 2)
  assert.equal(hooks.PreToolUse[1].hooks[0].onFailure, 'block')
  assert.equal(hooks.PreToolUse[1].hooks[0].timeout, 120)
  assert.equal(hooks.SessionStart[0].hooks[0].timeout, 10)
  assert.match(hooks.PreToolUse[1].matcher, /zloft/)
  assert.equal(hooks.SessionStart[0].hooks[0].command, command)
  const shell = windows ? 'powershell.exe' : process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh'
  const result = spawnSync(shell, windows ? ['-NoProfile', '-Command', command] : ['-c', command],
    { ...opts, input: JSON.stringify(pre('mcp__zloft_ssh__host_job', { action: 'cancel', job_id: '1' })) })
  assert.equal(result.status, 0, result.stderr)
  denied(JSON.parse(result.stdout), /取消/)
  if (windows) {
    const fallback = commandFor(process.execPath, path.join(copy, 'guard.mjs'), 'cmd')
    const viaCmd = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', '"' + fallback + '"'],
      { ...opts, windowsVerbatimArguments: true, input: JSON.stringify(pre('Bash', { command: 'type .vault.key' })) })
    assert.equal(viaCmd.status, 0, viaCmd.stderr)
    denied(JSON.parse(viaCmd.stdout), /密钥/)
  }
  run('--uninstall', '--dry-run')
  assert.equal(text(file), installed)
  assert.equal(run('--uninstall').written, true)
  assert.equal(run('--uninstall').written, false)
  assert.deepEqual(JSON.parse(text(file)), existing)
  for (const bad of ['{', '[]', '{"hooks":null}', '{"hooks":{"PreToolUse":{}}}']) {
    write(file, bad)
    assert.equal(install('--install').status, 1)
    assert.equal(text(file), bad)
  }
})

test('simulated Windows commands, mixed ownership, quote escaping and idempotent merge', () => {
  const node = 'C:\\Program Files\\nodejs\\node.exe'
  const guard = "D:\\O'Brien $Home\\zloft-ssh-guard\\guard.mjs"
  const ps = commandFor(node, guard, 'powershell')
  assert.equal(ps, "& 'C:\\Program Files\\nodejs\\node.exe' 'D:\\O''Brien $Home\\zloft-ssh-guard\\guard.mjs'")
  const cmd = commandFor(node, guard, 'cmd')
  assert.equal(cmd, `"${node}" "${guard}"`)
  assert.throws(() => commandFor(node, 'C:\\%bad%\\guard.mjs', 'cmd'))
  assert.throws(() => commandFor(node, 'C:\\it’s\\guard.mjs', 'powershell'))
  for (const command of [ps, cmd]) {
    const base = { hooks: {} }
    const first = merge(base, command, true)
    assert.deepEqual(merge(first, command, true), first)
    assert.deepEqual(merge(first, command, false), base)
    const other = { type: 'command', command: 'other' }
    first.hooks.PreToolUse[0].hooks.push(other)
    const next = merge(first, command, false)
    assert.deepEqual(next.hooks.PreToolUse[0].hooks, [other])
    assert.deepEqual(merge(next, command, false), next)
  }
})


test('confirmation process decisions are isolated to module injection and audited', t => {
  const { pre, env, logs, call } = fixture(t)
  const saved = { ...process.env }
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved) })
  Object.assign(process.env, env, { ZLOFT_GUARD_NONINTERACTIVE: '', CI: '', SSH_CONNECTION: '', SSH_TTY: '', ZLOFT_GUARD_HARD_DENY: '' })
  // On non-desktop runners the safety gate itself is separately tested; no real dialog is called.
  if (!['darwin', 'win32'].includes(process.platform)) return
  const invoke = (name, args, result) => run(Buffer.from(JSON.stringify(pre('mcp__zloft_ssh__host_' + name, args))), () => result)
  for (const [name, args] of [['exec', { host: 'a', command: 'rm -rf ~/test' }],
    ['transfer', { host: 'a', direction: 'upload', local_path: '/local', remote_path: '/remote' }],
    ['job', { action: 'cancel', job_id: 'job' }]]) allow(invoke(name, args, 'confirmed'))
  for (const code of ['user_rejected', 'timeout', 'dialog_error']) denied(invoke('exec', { host: 'a', command: 'touch secret-marker' }, code), new RegExp(code))
  const rows = text(path.join(logs, 'zloft_ssh_guard.log')).trim().split('\n').map(JSON.parse)
  assert.equal(rows.filter(x => x.decision === 'allow_confirmed').length, 3)
  for (const code of ['user_rejected', 'timeout', 'dialog_error']) assert(rows.some(x => x.reason_code === code))
  assert.doesNotMatch(JSON.stringify(rows), /secret-marker/)
  assert.match(text(path.join(logs, 'last_pending_cmd.sh')), /secret-marker/)
  process.env.ZLOFT_GUARD_HARD_DENY = '1'
  denied(invoke('exec', { host: 'a', command: 'touch x' }, 'confirmed'), /hard_deny/)
  denied(call('exec', { host: 'a', command: 'touch x' }), /noninteractive|hard_deny/)
})

test('native dialog construction treats hostile text as data and fails closed', () => {
  const hostile = `中文 '\" \\ \n $(touch /x) \`whoami\`\r\n第二行`
  assert.doesNotMatch(appleScript, /System Events/)
  assert.match(appleScript, /\n\s*activate\s*\n/)
  assert.match(appleScript, /gave up of res[\s\S]*TIMEOUT/)
  assert.match(appleScript, /button returned of res[\s\S]*CONFIRMED/)
  assert.match(appleScript, /return "REJECTED"/)
  for (const platform of ['darwin', 'win32']) {
    const spec = dialogSpec(hostile, {}, platform)
    if (platform === 'darwin') { assert.equal(spec.args[4], hostile); assert(!spec.args[1].includes(hostile)) }
    else {
      const decoded = Buffer.from(spec.options.env.ZLOFT_DIALOG_TEXT, 'base64').toString()
      assert.equal(decoded, hostile.replace(/\r?\n/g, '\r\n'))
      assert.match(decoded, /\r\n/)
      assert.doesNotMatch(decoded, /(?<!\r)\n/)
      assert(!spec.args.join(' ').includes(hostile))
    }
    const run = result => confirm(hostile, { env: {}, platform, execute: () => result })
    assert.equal(run({ status: 0, stdout: 'CONFIRMED' }), 'confirmed')
    assert.equal(run({ status: 0, stdout: 'REJECTED' }), 'user_rejected')
    assert.equal(run({ status: 0, stdout: 'CONFIRMED extra' }), 'dialog_error')
    assert.equal(run({ status: 1, stdout: 'CONFIRMED' }), 'dialog_error')
    assert.equal(run({ error: { code: 'ETIMEDOUT' } }), 'timeout')
    assert.equal(run({ status: 0, stdout: 'TIMEOUT' }), 'timeout')
    if (platform === 'darwin') assert.equal(run({ status: 1, stderr: 'User canceled. (-128)' }), 'user_rejected')
  }
  for (const env of [{ ZLOFT_GUARD_HARD_DENY: '1' }, { CI: 'true' }, { CI: '1' }, { SSH_CONNECTION: 'x' }, { SSH_TTY: 'x' }, { ZLOFT_GUARD_NONINTERACTIVE: '1' }]) {
    assert(environmentError(env, 'darwin'))
    assert.notEqual(confirm('x', { env, platform: 'darwin', execute: () => { throw Error('must not run') } }), 'confirmed')
  }
  assert.equal(environmentError({}, 'linux'), 'noninteractive')
  assert.throws(() => dialogSpec('x', { ZLOFT_GUARD_DIALOG_TIMEOUT_SEC: '119' }, 'darwin'))
})

test('guard entry point executes through a symlink', t => {
  const { box, opts, pre } = fixture(t)
  const link = path.join(box, 'guard-link.mjs')
  try { fs.symlinkSync(path.join(source, 'guard.mjs'), link, 'file') }
  catch (err) {
    if (windows && ['EPERM', 'EACCES'].includes(err.code)) return t.skip('Windows does not permit symlink creation')
    throw err
  }
  const invoke = event => {
    const result = spawnSync(process.execPath, [link], { ...opts, input: JSON.stringify(event) })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  allow(invoke(pre('mcp__zloft_ssh__host_list', {})))
  denied(invoke(pre('mcp__zloft_ssh__host_exec', { host: 'x', command: 'touch x' })), /noninteractive/)
})

test('SessionStart warns when PreToolUse is missing, untrusted, disabled, or stale after upgrade', t => {
  const { root, logs, box, opts, start, invoke } = fixture(t)
  const hooksFile = path.join(root, 'hooks.json')
  const configFile = path.join(root, 'config.toml')

  // 1. Missing hooks.json -> missing_hook warning
  const missingOut = invoke(start).hookSpecificOutput.additionalContext
  assert.match(missingOut, /⛔[\s\S]*missing_hook[\s\S]*严禁执行任何远程写操作/)

  // 2. Install hooks into isolated CODEX_HOME without trusting PreToolUse in config.toml -> untrusted
  const runInstall = (...args) => {
    const res = spawnSync(process.execPath, [path.join(source, 'install.mjs'), ...args], opts)
    assert.equal(res.status, 0, res.stderr)
    return JSON.parse(res.stdout)
  }
  const firstInstall = runInstall('--install')
  assert.equal(firstInstall.retrustRequired, true)
  const untrustedOut = invoke(start).hookSpecificOutput.additionalContext
  assert.match(untrustedOut, /⛔[\s\S]*untrusted[\s\S]*严禁执行任何远程写操作/)

  // 3. Trust PreToolUse in config.toml -> warning clears, restrained hint without blind override
  const key = `${hooksFile.replaceAll('\\', '/')}:pre_tool_use:0:0`
  write(configFile, `[hooks.state]\n\n[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "sha256:oldhash111"\n`)
  const trustedOut = invoke(start).hookSpecificOutput.additionalContext
  assert.doesNotMatch(trustedOut, /⛔/)
  assert.doesNotMatch(trustedOut, /不要提前替用户拒绝/)
  assert.match(trustedOut, /ZLoft SSH 安检提示/)

  // 4. Disable PreToolUse in config.toml -> disabled warning
  write(configFile, `[hooks.state]\n\n[hooks.state.${JSON.stringify(key)}]\nenabled = false\ntrusted_hash = "sha256:oldhash111"\n`)
  assert.match(invoke(start).hookSpecificOutput.additionalContext, /⛔[\s\S]*disabled/)

  // 5. Simulate upgrade from old timeout:10 PreToolUse while config.toml still keeps old trusted_hash -> stale_trust
  write(configFile, `[hooks.state]\n\n[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "sha256:oldhash111"\n`)
  const hooksData = JSON.parse(text(hooksFile))
  hooksData.hooks.PreToolUse[0].hooks[0].timeout = 10
  write(hooksFile, JSON.stringify(hooksData, null, 2) + '\n')
  const upgraded = runInstall('--install')
  assert.equal(upgraded.written, true)
  assert.equal(upgraded.retrustRequired, true)
  assert.equal(fs.existsSync(path.join(logs, TRUST_STATE_FILE)), true)
  assert.match(invoke(start).hookSpecificOutput.additionalContext, /⛔[\s\S]*stale_trust[\s\S]*严禁执行任何远程写操作/)

  // 6. User re-trusts PreToolUse in /hooks (new trusted_hash in config.toml) -> clears stale warning
  write(configFile, `[hooks.state]\n\n[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "sha256:newhash222"\n`)
  assert.equal(preToolUseTrustIssue({ root, logs }), null)
  assert.doesNotMatch(invoke(start).hookSpecificOutput.additionalContext, /⛔/)

  // 7. Windows path format in config.toml (both single-quoted literal and double-quoted escaped)
  const winRoot = path.join(box, 'win-codex')
  const winHooks = 'C:\\Users\\Alice\\.codex\\hooks.json'
  write(path.join(winRoot, 'config.toml'), `[hooks.state.'C:\\Users\\Alice\\.codex\\hooks.json:pre_tool_use:0:0']\ntrusted_hash = "sha256:win1"\n`)
  assert.equal(readHookTrustState(winRoot, winHooks, 0, 0, true).trustedHash, 'sha256:win1')
  write(path.join(winRoot, 'config.toml'), `[hooks.state."c:\\\\users\\\\alice\\\\.codex\\\\hooks.json:pre_tool_use:0:0"]\nenabled = false\ntrusted_hash = "sha256:win2"\n`)
  const winState = readHookTrustState(winRoot, winHooks, 0, 0, true)
  assert.equal(winState.enabled, false)
  assert.equal(winState.trustedHash, 'sha256:win2')

  // 8. guard_trust_state.json is write-protected by local.mjs
  assert.ok(localError('Bash', { command: `rm -f ~/.codex/logs/${TRUST_STATE_FILE}` }, box))
  assert.ok(fileError(path.join(logs, TRUST_STATE_FILE), true, box))
})

test('macOS/Linux Bash source code operands avoid false guard_error while preserving strict protections', { skip: windows }, t => {
  const { box, logs, env, pre, invoke } = fixture(t)
  write(path.join(box, 'existing.txt'), 'plain file')
  const heredoc = [
    "cat <<'EOF' > Sample.java",
    'class Sample {',
    '  String sep = " ";',
    '  String kv = "key=   ";',
    '  String nul = "\0";',
    '  String py = "key=\' \'";',
    '  String mime = "existing.txt/subpath";',
    '}',
    'EOF',
  ].join('\n')
  allow(invoke(pre('Bash', { command: heredoc })))
  allow(invoke(pre('Bash', { command: 'python3 -c \'x = " "; key=" "; print(x)\'' })))

  // >255 UTF-8 byte single segments (ASCII and multi-byte UTF-8) and ENOTDIR paths are allowed.
  const longAscii = 'a'.repeat(300)
  const longUtf8 = '汉'.repeat(90) // 270 UTF-8 bytes
  allow(invoke(pre('Bash', { command: `echo "${longAscii}" && echo "${longUtf8}"` })))
  allow(invoke(pre('Bash', { command: 'rg "existing.txt/subpath" .' })))
  // Multi-segment path exceeding PATH_MAX triggers ENAMETOOLONG and degrades to lexical classification.
  const deepPath = Array.from({ length: 30 }, (_, i) => `dir_${i}_${'x'.repeat(80)}`).join('/')
  allow(invoke(pre('Bash', { command: `echo "${deepPath}"` })))

  // Overlong prefix or ENOTDIR prefix combined with secret/protected filenames must still be denied.
  for (const command of [
    `cat "${longAscii}/password-book.local.json"`,
    `cat "${longAscii}/.vault.key"`,
    `echo x > "${longAscii}/hooks.json"`,
    'cat "existing.txt/password-book.local.json"',
    'echo x > "existing.txt/hooks.json"',
  ]) denied(invoke(pre('Bash', { command })))

  // Symlinks and hardlinks to secrets remain blocked even alongside benign code tokens.
  write(path.join(box, '.vault.key'), 'secret')
  fs.symlinkSync(path.join(box, '.vault.key'), path.join(box, 'soft-secret'))
  fs.linkSync(path.join(box, '.vault.key'), path.join(box, 'hard-secret'))
  fs.symlinkSync(path.join(box, '.vault.key'), path.join(box, 'spaced secret link'))
  for (const linkName of ['soft-secret', 'hard-secret', 'spaced secret link']) {
    denied(invoke(pre('Bash', { command: `echo " " existing.txt/subpath && cat "${linkName}"` })))
  }

  // Write / apply_patch with blank or invalid paths must still fail closed with sanitized error_code.
  const secretMarker = 'TOP_SECRET_MARKER_XYZ'
  denied(invoke(pre('Write', { file_path: '   ', content: secretMarker })), /安全检查失败/)
  denied(invoke(pre('Write', { file_path: `bad\0${secretMarker}` })), /安全检查失败/)
  denied(invoke(pre('apply_patch', { command: '*** Begin Patch\n*** Add File:    \n+hello\n*** End Patch' })), /安全检查失败/)
  denied(invoke('{invalid json ' + secretMarker), /安全检查失败/)

  const auditRaw = text(path.join(logs, 'zloft_ssh_guard.log'))
  assert.doesNotMatch(auditRaw, new RegExp(secretMarker))
  const rows = auditRaw.trim().split('\n').map(JSON.parse)
  const guardErrors = rows.filter(r => r.error === 'guard_error')
  assert.ok(guardErrors.some(r => r.tool === 'Write' && r.error_code === 'Error'))
  assert.ok(guardErrors.some(r => r.tool === 'apply_patch' && r.error_code === 'Error'))
  assert.ok(guardErrors.some(r => r.tool === 'invalid' && r.error_code === 'SyntaxError'))

  // Permission errors (EACCES / EPERM) during Bash probe must NOT be downgraded and must audit error_code.
  const saved = { ...process.env }
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved) })
  Object.assign(process.env, env)
  const origLstat = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (file, options) => {
    const str = String(file)
    if (str.endsWith('/deny-eacces')) throw Object.assign(Error('permission denied ' + secretMarker), { code: 'EACCES' })
    if (str.endsWith('/deny-eperm')) throw Object.assign(Error('operation not permitted ' + secretMarker), { code: 'EPERM' })
    return origLstat(file, options)
  })
  assert.throws(() => localError('Bash', { command: 'cat deny-eacces' }, box), { code: 'EACCES' })
  assert.throws(() => localError('Bash', { command: 'cat deny-eperm' }, box), { code: 'EPERM' })
  denied(run(Buffer.from(JSON.stringify(pre('Bash', { command: 'cat deny-eacces' })))), /安全检查失败/)
  denied(run(Buffer.from(JSON.stringify(pre('Bash', { command: 'cat deny-eperm' })))), /安全检查失败/)
  const afterPermRaw = text(path.join(logs, 'zloft_ssh_guard.log'))
  assert.doesNotMatch(afterPermRaw, new RegExp(secretMarker))
  assert.doesNotMatch(afterPermRaw, /deny-eacces|deny-eperm/)
  const afterPermRows = afterPermRaw.trim().split('\n').map(JSON.parse)
  assert.ok(afterPermRows.some(r => r.tool === 'Bash' && r.error === 'guard_error' && r.error_code === 'EACCES'))
  assert.ok(afterPermRows.some(r => r.tool === 'Bash' && r.error === 'guard_error' && r.error_code === 'EPERM'))
})
