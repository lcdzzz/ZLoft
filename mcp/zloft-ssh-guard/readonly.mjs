// A restricted shell language, never evaluated. Only literal argv may select commands/options.
const words = text => new Set(text.split(/\s+/))
export const PURE_READONLY_CMDS = words(`ls ll cat head tail grep egrep fgrep rg zgrep zcat wc sort uniq cut tr pwd whoami
id hostname uname uptime date df du free ps pgrep ss netstat lsof stat file md5sum sha256sum readlink realpath
which whereis env printenv echo true cd lsblk journalctl dmesg last w who jps jstat jinfo dig nslookup tree nl
basename dirname test [ nproc lscpu arch`)
export const VERSION_ONLY_CMDS = words(`java javac mvn gradle node npm pnpm yarn pm2 python python3 pip pip3 php
composer ruby perl rustc cargo mysql mysqld psql redis-server redis-cli caddy haproxy supervisorctl`)
const subcommands = {
  systemctl: words('status is-active is-enabled list-units list-unit-files show cat'),
  docker: words('ps logs inspect images stats top port version info'),
  kubectl: words('get describe logs top version cluster-info'),
}
subcommands.podman = subcommands.docker
const ipFlags = words('-br -brief --brief -4 -6 -o -oneline --oneline -s -stat -stats -statistics -d -details -h -human -human-readable -j -json -p -pretty -c -color -r -resolve')
const ipObjects = words('a addr address r route l link n neigh neighbour')
const gitReads = words('status log diff show rev-parse describe ls-files shortlog')

function gitList(kind, args) {
  const tag = kind === 'tag'
  let listing = false, positional = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--list' || (tag && arg === '--verify')) listing = true
    else if (arg === '--sort' || arg === '--format') {
      if (!args[++i] || args[i].startsWith('-')) return false
    } else if (/^--(sort|format|color)=.+/.test(arg) || /^--(ignore-case|column|no-column|no-color)$/.test(arg)) continue
    else if (/^--(contains|no-contains|merged|no-merged|points-at)(=.+)?$/.test(arg)) {
      if (!arg.includes('=') && args[i + 1] && !args[i + 1].startsWith('-')) i++
    } else if (!tag && /^--(all|remotes|verbose|show-current|no-abbrev|abbrev(=\d+)?)$/.test(arg)) continue
    else if (tag && /^-n\d*$/.test(arg)) continue
    else if ((tag ? /^-[lvi]+$/ : /^-[arvli]+$/).test(arg)) {
      listing ||= arg.includes('l') || (tag && arg.includes('v'))
    } else if (arg.startsWith('-')) return false
    else positional = true
  }
  return listing || !positional
}

function gitRead(args) {
  let i = 0
  while (i < args.length) {
    const a = args[i]
    if (['-C', '--git-dir', '--work-tree'].includes(a)) {
      if (!args[++i] || args[i].startsWith('-')) return false
    } else if (!/^(-P|--no-pager|--(git-dir|work-tree)=.+)$/.test(a)) break
    i++
  }
  const [sub, ...rest] = args.slice(i)
  if (gitReads.has(sub)) return !rest.some(a => /^--(out|ext|textconv|exec|config-env|open-files-in-pager|filters|show-signature|remerge|rotate-to)/.test(a))
  if (sub === 'remote') return rest.every(a => ['-v', '--verbose'].includes(a)) ||
    rest[0] === 'get-url' || (rest[0] === 'show' && rest.includes('-n'))
  return (sub === 'branch' || sub === 'tag') && gitList(sub, rest)
}

function pureRead(cmd, args) {
  // Some otherwise diagnostic utilities also set state, run helpers, or take an output file.
  const bad = pattern => args.some(a => pattern.test(a))
  switch (cmd) {
    case 'env': return args.every(a => /^(-0|--null|--version|--help)$/.test(a))
    case 'hostname': return args.every(a => /^(-[aAdfiIsVy]+|--(fqdn|short|domain|ip-address|all-ip-addresses|version|help))$/.test(a))
    case 'date': return !bad(/^(?:-[^-]*s|--s(?:e|$|=)|\d{8,})/)
    case 'sort': return !bad(/^(?:-[^-]*o|--(?:o|comp|files0))/)
    case 'uniq': return args.filter(a => !a.startsWith('-')).length <= 1 && !args.includes('--')
    case 'rg': return !bad(/^(?:--pre|--hostname-bin|-[^-]*z|--search-zip)/)
    case 'tree': return !bad(/^-[^-]*o|^--out/)
    case 'ss': return !bad(/^-[^-]*[KD]|^--(kill|diag)/)
    case 'file': return !bad(/^-[^-]*C|^--compile/)
    case 'lsof': return !bad(/^-[^-]*D/)
    case 'dmesg': return !bad(/^-[^-]*[cCDEn]|^--(cle|read-cle|console)/)
    case 'journalctl': return !bad(/^--(vac|rot|flu|sync|setup|relinquish|update|smart|rebuild|force)/)
    case 'jinfo': return !bad(/^-J/) && (!bad(/^-flag/) || args.every(a => !/^[+-][A-Z]|=/.test(a)))
    case 'jps': case 'jstat': return !bad(/^-J/)
    case 'dig': return !bad(/^-k|^\+yaml/)
    default: return true
  }
}

function sedRead(args) {
  // Explicitly recognize print programs; don't try to enumerate every form of GNU e/w.
  let quiet = false, program = false
  for (const a of args) {
    if (['-n', '--quiet', '--silent'].includes(a)) quiet = true
    else if (['-E', '-r', '--regexp-extended', '-e', '--expression'].includes(a)) {
      if (a === '-e' || a === '--expression') program = false
    } else if (a.startsWith('-')) return false
    else if (!program) {
      const address = String.raw`(?:\d+|\$|\/(?:\\.|[^/\\])*\/)`
      const print = new RegExp(`^(?:${address}(?:,${address})?)?\\s*!?\\s*[pP]$`)
      if (!a.split(';').every(part => print.test(part.trim()))) return false
      program = true
    }
  }
  return quiet && program
}

function allowed(cmd, args) {
  if (PURE_READONLY_CMDS.has(cmd)) return pureRead(cmd, args)
  if (VERSION_ONLY_CMDS.has(cmd)) return args.length === 1 && ['-v', '-V', '-version', '--version'].includes(args[0])
  if (['git', 'docker', 'podman'].includes(cmd) && args.length === 1 && ['-v', '--version'].includes(args[0])) return true
  if (Object.hasOwn(subcommands, cmd)) {
    if (!subcommands[cmd].has(args[0])) return false
    if (cmd === 'kubectl' && args[0] === 'cluster-info' && args.includes('dump')) return false
    return !args.some(a => /^--(output-dir|log-file|log-dir|log_file|log_dir|url|connection|hook|runtime|ssh|kubeconfig|context|host|root|module|machine|image)/.test(a))
  }
  switch (cmd) {
    case 'find': return !args.some(a => /^-(delete|exec|ok|fprint|fls)/.test(a))
    case 'sed': return sedRead(args)
    case 'awk': return args.length > 0 && !args.some(a => /^-(?!F|v)|system\s*\(|getline|[>|@]|\\\s*$/.test(a))
    case 'git': return gitRead(args)
    case 'nginx': case 'httpd': return args.length > 0 && args.every(a => /^-[tTvV]$/.test(a))
    case 'go': return args.length === 1 && args[0] === 'version'
    case 'crontab': return args.length === 1 && args[0] === '-l'
    case 'ip': {
      if (args.length === 1 && ['-V', '-Version'].includes(args[0])) return true
      const i = args.findIndex(a => !ipFlags.has(a) && !/^--?c(?:olor)?=(auto|always|never)$/.test(a))
      return ipObjects.has(args[i]) && (i === args.length - 1 || ['show', 'list', 'ls', 'get'].includes(args[i + 1]))
    }
    default: return false
  }
}

// Scan one physical line. Reject continuation and expansions that could change argv after inspection.
function checkLine(line) {
  let quote = '', word = '', started = false, argv = [], variable = false, glob = false
  function endWord() {
    if (started) argv.push(word)
    word = ''
    started = false
  }
  function endCommand() {
    endWord()
    const [raw, ...args] = argv
    argv = []
    if (!raw) return '空命令段'
    const cmd = raw.replace(/^\/(?:usr\/)?s?bin\//, '')
    if (variable && cmd !== 'echo') return '不允许变量动态构造命令参数'
    if (glob && !['ls', 'll', 'cat', 'head', 'tail', 'wc', 'du', 'echo', 'stat', 'md5sum', 'sha256sum'].includes(cmd)) {
      return '通配符可能改变实际参数'
    }
    variable = glob = false
    if (!allowed(cmd, args)) return `${raw} 命令或参数不在只读白名单内`
  }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '\\' && quote !== "'") {
      if (++i === line.length) return '不允许续行或悬空转义'
      if (quote && !'\\$"`'.includes(line[i])) word += '\\'
      word += line[i]
      started = true
    } else if (quote && c === quote) quote = ''
    else if (!quote && (c === "'" || c === '"')) {
      quote = c
      started = true
    } else if (quote !== "'" && (c === '`' || c === '$')) {
      if (c !== '$' || !quote || !/[A-Za-z_]/.test(line[i + 1] || '')) return '包含命令替换或动态展开'
      variable = true
      word += c
    } else if (quote) word += c
    else if (c === ' ' || c === '\t') endWord()
    else if (c === '2' && !started && line[i + 1] === '>') {
      const safe = /^2>[ \t]*(?:\/dev\/null|&1)(?=$|[ \t;|&])/.exec(line.slice(i))
      if (!safe) return '包含重定向'
      i += safe[0].length - 1
    } else if ('<>'.includes(c)) return '包含重定向'
    else if (';&|'.includes(c)) {
      const op = line.slice(i, i + 2)
      if (c === '&' && op !== '&&') return '包含后台执行符 &'
      const error = endCommand()
      if (error) return error
      if (op === '&&' || op === '||') i++
      if (c === ';' && /^[ \t]*$/.test(line.slice(i + 1))) return
    } else if ('(){}#'.includes(c)) return '包含未支持的 shell 语法'
    else {
      if ('*?['.includes(c) && !(c === '[' && !argv.length && !started)) glob = true
      started = true
      word += c
    }
  }
  return quote ? '引号未闭合' : endCommand()
}

export function readonlyError(script) {
  if (typeof script !== 'string' || !script.trim()) return '远端命令为空'
  const normalized = script.replaceAll('\r\n', '\n')
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(normalized)) return '包含非法控制字符'
  let count = 0
  for (const [index, line] of normalized.split('\n').entries()) {
    if (/^[ \t]*(#|$)/.test(line)) continue
    const reason = checkLine(line)
    if (reason) return `第 ${index + 1} 行：${reason}`
    count++
  }
  return count ? null : '远端命令为空'
}
