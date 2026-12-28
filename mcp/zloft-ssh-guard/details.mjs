import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expand } from './local.mjs'
import { readonlyError } from './readonly.mjs'

function scalar(raw, toml) {
  const value = raw.trim()
  if (value.startsWith('"')) {
    const quoted = /^("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/.exec(value)
    if (quoted) return JSON.parse(quoted[1])
  } else if (value.startsWith("'")) {
    const quoted = /^'((?:[^']|'')*)'\s*(?:#.*)?$/.exec(value)
    if (quoted) return quoted[1].replaceAll("''", "'")
  } else if (!toml && !/^[>|[{*!&]/.test(value)) return value.replace(/\s+#.*$/, '').trim()
  throw Error('无法解析服务器配置标量')
}

function readSettings(root) {
  const file = path.join(root, 'config.toml')
  const settings = {}
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return settings
  let section
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      const table = line.replace(/["'\s]/g, '')
      section = /^\[mcp_servers\.(zloft-ssh|znote-ssh)\.env\](?:#.*)?$/.exec(table)?.[1]
    } else if (section) {
      const m = /^["']?(Z(?:LOFT|NOTE)_(?:SERVER_HUB|SPACE))["']?\s*=\s*(.*)$/.exec(line)
      if (m) settings[section + '.' + m[1]] = scalar(m[2], true)
    }
  }
  return settings
}

export function resolveHub(root, env = process.env, home = os.homedir()) {
  const resolve = value => path.resolve(expand(value, home))
  if (env.ZLOFT_SERVER_HUB?.trim()) return resolve(env.ZLOFT_SERVER_HUB)
  const settings = readSettings(root)
  function candidates(key) {
    return [env['ZLOFT_' + key], settings['zloft-ssh.ZLOFT_' + key], env['ZNOTE_' + key],
      settings['zloft-ssh.ZNOTE_' + key], settings['znote-ssh.ZNOTE_' + key]].filter(x => x?.trim()).map(resolve)
  }
  const explicit = candidates('SERVER_HUB')[0]
  if (explicit) return explicit
  const current = path.join(home, '.zloft')
  for (const dir of [current, path.join(home, '.znote')]) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false }) && fs.readdirSync(dir).some(x => x !== '.DS_Store')) return dir
  }
  return candidates('SPACE').find(x => fs.statSync(path.join(x, 'servers'), { throwIfNoEntry: false })?.isDirectory()) ?? current
}

function manifest(file) {
  const fd = fs.openSync(file, 'r')
  const buffer = Buffer.alloc(32768)
  let header
  try {
    header = buffer.toString('utf8', 0, fs.readSync(fd, buffer)).replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  } finally { fs.closeSync(fd) }
  const block = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(header)
  if (!block) return
  const info = {}
  for (const line of block[1].split('\n')) {
    const m = /^(id|host|name|port|env|default_dir):\s*(.*)$/.exec(line)
    if (m) info[m[1]] = scalar(m[2], false).trim()
  }
  info.id ||= path.basename(file, '.md')
  info.name ||= info.id
  return info.host ? info : undefined
}

export function serverInfo(host, hub) {
  const dir = path.join(hub, 'servers')
  const unknown = { label: `${host}（未在清单查到详情，按生产处理）` }
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return unknown
  const items = fs.readdirSync(dir, { withFileTypes: true })
    .filter(x => x.isFile() && !x.name.startsWith('.') && x.name.endsWith('.md'))
    .map(x => manifest(path.join(dir, x.name))).filter(Boolean)
  const match = key => items.find(x => x[key] === host) ?? items.find(x => x[key].toLowerCase() === host.toLowerCase())
  const item = match('id') ?? match('name')
  if (!item) return unknown
  const title = item.name === item.id ? item.name : `${item.name} (${item.id})`
  const env = item.env || '生产'
  const risk = /^(prod|production|生产|线上|正式|online)/i.test(env) ? '⚠️ ' : ''
  const port = item.port && item.port !== '22' ? ':' + item.port : ''
  return { label: `${title}｜${item.host}${port}｜${risk}${env}`, workdir: item.default_dir }
}

const verbs = {
  mkdir: '创建目录', touch: '创建文件或更新时间戳', ln: '创建链接', chmod: '修改权限', chown: '修改属主',
  unzip: '解压', zip: '压缩', kill: '终止进程', pkill: '终止进程', killall: '终止进程',
  docker: '容器操作', podman: '容器操作', 'docker-compose': '容器操作', kubectl: 'K8s 操作', git: 'Git 操作',
  sh: '执行脚本', bash: '执行脚本', zsh: '执行脚本', nohup: '后台启动进程', java: '运行 Java 进程',
  curl: '发起网络请求或下载', wget: '发起网络请求或下载', cd: '切换目录到',
}
const service = { restart: '重启服务', start: '启动服务', stop: '停止服务', reload: '重载服务配置',
  enable: '设置开机自启', disable: '禁用开机自启', 'daemon-reload': '重载 systemd 配置', status: '查看服务状态' }

function describe(step) {
  const redirect = /(?:\|\s*(?:sudo\s+)?tee\s+(-a\s+)?|(?<!2)(>>?)\s*)([^|;<>]+)$/.exec(step)
  if (redirect) return (redirect[1] || redirect[2] === '>>' ? '追加写入文件 ' : '覆盖写入文件 ') + redirect[3]
  if (step.startsWith('sudo ')) return '以 sudo ' + describe(step.slice(5).trimStart())
  const [exe, ...args] = step.match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) || [step]
  const cmd = path.posix.basename(exe)
  const pos = args.filter(x => !x.startsWith('-'))
  const flags = args.filter(x => x.startsWith('-')).join('')
  if (cmd === 'rm') return (/r/i.test(flags) ? flags.includes('f') ? '强制递归删除 ' : '递归删除 ' : '删除 ') + pos.join(' ')
  if (cmd === 'cp' || cmd === 'mv') {
    const verb = cmd === 'mv' ? '移动/替换' : /bak|backup|old|\$\(date/i.test(pos.at(-1)) ? '备份' : '复制'
    return verb + ' ' + pos.slice(0, -1).join(' ') + ' → ' + pos.at(-1)
  }
  if (cmd === 'systemctl' || cmd === 'service') {
    const [action, target] = cmd === 'service' ? [pos[1], pos[0]] : [pos[0], pos.slice(1).join(' ')]
    return Object.hasOwn(service, action) ? service[action] + ' ' + target : '服务操作 ' + step
  }
  if (cmd === 'nginx' || cmd === 'httpd') {
    const signal = args.includes('-s') ? args[args.indexOf('-s') + 1] : ''
    const signals = { reload: '平滑重载', stop: '停止', quit: '优雅退出', reopen: '重开日志' }
    return Object.hasOwn(signals, signal) ? signals[signal] + ' ' + cmd : args.includes('-t') ? '校验配置 ' + cmd : '执行 ' + step
  }
  if (cmd === 'tar') return (flags.includes('x') ? '解压归档 ' : '打包归档 ') + pos.join(' ')
  if (cmd === 'sed' && /-i|--in-place/.test(flags)) return '原地修改文件内容 ' + pos.at(-1)
  if (Object.hasOwn(verbs, cmd)) return verbs[cmd] + ' ' + args.join(' ')
  if (cmd.endsWith('.sh')) return '执行脚本 ' + step
  return (readonlyError(step) ? '执行命令 ' : '只读查看 ') + step
}

// Formatting is display-only. Preserve complex/multiline input verbatim, including here-doc bodies.
export function execCard(args, server, reason, pendingPath = 'last_pending_cmd.sh') {
  let script = args.command.replaceAll('\r\n', '\n')
  if (!/[\n`]|<<|\$\(/.test(script)) {
    script = script.replace(/'(?:[^']*)'|"(?:\\.|[^"\\])*"|\\.|(?:&&|\|\||;)[ \t]*/g,
      part => /^(?:&&|\|\||;)/.test(part) ? part.trimEnd() + '\n' : part)
  }
  const lines = script.split('\n')
  const steps = lines.map(s => s.trim().replace(/(?:&&|\|\||;)$/, '').trim()).filter(s => s && !s.startsWith('#'))
  const summaries = steps.map(s => describe(s.slice(0, 1024)))
  const background = args.background ? `（后台任务，超时 ${args.timeout_sec ?? 600}s）` : ''
  const clip = line => line.length > 120 ? line.slice(0, 120) + '…' : line
  const header = [`服务器：${server.label}`, `工作目录：${args.workdir?.trim() || server.workdir || '远端默认目录'}`,
    `拦截原因：${reason}${background}`]
  const preview = [...header, '操作白话：', ...summaries.slice(0, 6).map((s, i) => `${i + 1}. ${clip(s)}`),
    '原脚本预览：', ...lines.slice(0, 6).map(clip), `完整脚本见 ${pendingPath}（共 ${lines.length} 行）`].join('\n')
  const comments = [...header, ...summaries].join('\n').replace(/^/gm, '# ')
  return { preview, pending: `${comments}\n\n${script}\n` }
}
