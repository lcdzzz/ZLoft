import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function expand(value, home = os.homedir()) {
  const clean = value.trim().replaceAll('\\', '/')
  return clean === '~' || clean.startsWith('~/') ? path.join(home, clean.slice(1)) : clean
}

export function locations(env = process.env, home = os.homedir()) {
  const base = expand(env.CODEX_HOME?.trim() || '~/.codex', home)
  if (!path.isAbsolute(base)) throw Error('CODEX_HOME 须为绝对路径')
  const root = path.resolve(base)
  const logs = env.ZLOFT_GUARD_LOG_DIR?.trim()
  if (logs && !path.isAbsolute(expand(logs, home))) throw Error('日志目录须为绝对路径')
  return { root, logs: logs ? path.resolve(expand(logs, home)) : path.join(root, 'logs') }
}

const secret = /^(?:password-book\.local\.json|\.vault\.key)$/i
const protectedName = /^(?:hooks\.json|config\.toml|known_hosts|zloft[-_]ssh[-_]guard\.mjs|zloft_ssh_guard\.log|last_pending_cmd\.sh|guard_trust_state\.json)$/i
const guardDir = /(?:^|\/)zloft-ssh-guard(?:\/|$)/i

function classify(file) {
  const normal = file.replaceAll('\\', '/').replace(/\/+$/, '')
  const name = normal.split('/').at(-1).split(':')[0].replace(/[ .]+$/, '')
  if (secret.test(name)) return 'secret'
  if (protectedName.test(name) || guardDir.test(normal)) return 'config'
}

// Resolve the longest existing prefix as well as the lexical path (including a future download).
function canonical(file) {
  const suffix = []
  while (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    const parent = path.dirname(file)
    if (file === parent) throw Error('无法解析本地路径')
    suffix.unshift(path.basename(file))
    file = parent
  }
  return path.join(fs.realpathSync.native(file), ...suffix)
}

function sensitivity(file, cwd) {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0')) throw Error('无效文件路径')
  const expanded = expand(file)
  const lexical = classify(expanded)
  if (lexical === 'secret') return lexical
  if (process.platform !== 'win32' && /^[a-z]:/i.test(expanded)) return lexical
  if (process.platform === 'win32' && /^\/\//.test(expanded)) throw Error('不检查网络或设备路径')
  const absolute = path.resolve(cwd, expanded)
  const resolved = canonical(absolute)
  const real = classify(resolved)
  if (real === 'secret') return real
  const stat = fs.statSync(resolved, { throwIfNoEntry: false })
  if (stat?.isFile() && stat.nlink > 1) return 'secret'
  return lexical || real || classify(absolute)
}

function hasOverlongSegment(file) {
  return file.replaceAll('\\', '/').split('/').some(segment => Buffer.byteLength(segment, 'utf8') > 255)
}

function probeShellSensitivity(file, cwd) {
  const expanded = expand(file)
  const lexical = classify(expanded)
  if (lexical === 'secret') return lexical
  if (hasOverlongSegment(expanded)) return lexical
  try {
    return sensitivity(file, cwd)
  } catch (error) {
    if (['ENAMETOOLONG', 'ENOTDIR', 'EINVAL'].includes(error?.code)) return lexical
    throw error
  }
}

export function fileError(file, write, cwd = process.cwd()) {
  const kind = sensitivity(file, cwd)
  if (kind === 'secret') return '禁止读取或修改密码簿和密钥文件'
  if (write && kind) return '禁止修改受保护的安全配置或安检文件'
}

// Shell arguments may be patterns, headers or display text. Only probe plausible
// local paths; explicit file, patch and transfer targets always use sensitivity directly.
function windowsShellPath(operand) {
  const drive = /^[a-z]:/i.test(operand)
  // A colon can also name an NTFS stream. Inspect its base file for links.
  const stream = operand.indexOf(':', drive ? 2 : 0)
  const file = stream < 0 ? operand : operand.slice(0, stream)
  if (!file.trim() || /[<>"|\x01-\x1f]/.test(file)) return
  if (drive) {
    const root = file.slice(0, 2) + '/'
    try {
      if (!fs.lstatSync(root, { throwIfNoEntry: false })) return
    } catch (error) {
      if (['ENOENT', 'ENODEV', 'EINVAL'].includes(error.code)) return
      throw error
    }
  }
  return file
}

// A separate, deliberately small grammar for local inspection. Never apply the
// broader SSH command list to a shell that can access the user's home directory.
const viewerOptions = new Map([
  ['wc', /^-[clmw]+$/], ['cat', /^-[benstuv]+$/], ['ls', /^-[alhdt]+$/],
  ['stat', /^-[Lx]+$/], ['head', /^-(?:n|n?\d+)$/], ['tail', /^-(?:n|n?\d+)$/],
  ['grep', /^-[EFicnvw]+$/], ['rg', /^-[Ficnvw]+$/],
])

function literalReadArg(raw, cwd) {
  const quoted = raw.startsWith('"') || raw.startsWith("'")
  let arg = quoted ? raw.slice(1, -1) : raw
  if (arg.startsWith('$')) {
    const match = /^\$(HOME|CODEX_HOME)\//.exec(arg)
    if (!match || !raw.startsWith('"')) return false
    const base = match[1] === 'HOME' ? os.homedir() : locations().root
    arg = base + '/' + arg.slice(match[0].length)
  } else if (arg.startsWith('~') && (quoted || !arg.startsWith('~/'))) return false
  if (arg.trim() !== arg || arg.split('/').includes('..') || arg.startsWith('-')) return false
  return sensitivity(arg, cwd) !== 'secret'
}

function localReadChain(command, cwd) {
  // Operators inside quoted words are unsupported too. Each segment must have
  // balanced, whole-word quotes, and every character must belong to a token.
  if (/[^\t\x20-\x7e]|>/.test(command)) return false
  const parts = command.split(/(&&|\|\||[;|])/)
  return parts.every((part, index) => {
    if (index % 2) return true // separator
    const stage = part.trim()
    if (/^(?:\/(?:usr\/)?bin\/)?date(?:[ \t]+-u)?(?:[ \t]+(?:\+[\w%:./+-]+|'\+[\w%: ./+-]+'|"\+[\w%: ./+-]+"))?$/.test(stage)) return true
    const [left, input, ...extra] = stage.split('<')
    const [name, ...args] = left.trim().split(/[ \t]+/)
    const cmd = name.replace(/^\/(?:usr\/)?bin\//, '')
    const options = viewerOptions.get(cmd)
    if (!options || extra.length) return false
    // Only wc accepts a single stdin path. No descriptors, heredocs or extra argv.
    if (input !== undefined && (cmd !== 'wc' || !args.every(arg => options.test(arg)))) return false
    const words = input === undefined ? left.slice(name.length).trim() : input.trim()
    const token = /(?:[\w./~+-]+|"(?:(?:\$HOME|\$CODEX_HOME)\/)?[\w./ +\-]+"|'[\w./ +\-]+')(?=[ \t]|$)[ \t]*/gy
    let files = 0
    while (token.lastIndex < words.length) {
      const match = token.exec(words)
      if (!match) return false
      const arg = match[0].trim()
      if (input === undefined && options.test(arg)) continue
      if (!literalReadArg(arg, cwd)) return false
      files++
    }
    if (input !== undefined) return files === 1
    // rg without an explicit input may recursively search the working directory.
    // Only allow it as a filter on a pipe, with one literal pattern and no paths.
    if (cmd === 'rg') return files === 1 && parts[index - 1] === '|'
    if (cmd === 'grep') return files >= 2 || (files === 1 && parts[index - 1] === '|')
    return true
  })
}

function shellError(command, cwd, tool) {
  const flat = command.replace(/\\\r?\n/g, '').replace(/['"`^]/g, '').replaceAll('\\', '/').toLowerCase()
  const joined = flat.replace(/\/(?=[a-z.])/g, '').replace(/\s*\+\s*/g, '')
  if (['password-book.local.json', '.vault.key'].some(name => joined.includes(name) || flat.includes(name))) {
    return '命令涉及密码簿或密钥'
  }
  if (/(?:\.zloft|\.znote|\.codex|codex_home|server_hub|\.ssh)[^;|\n]*[*?\[]|(?:password-book|\.vault)[^\s]*[*?]/.test(flat)) {
    return '禁止用通配符访问敏感目录'
  }
  let guarded = ['hooks.json', 'known_hosts', 'config.toml', 'zloft-ssh-guard', 'zloft_ssh_guard', 'last_pending_cmd.sh', 'guard_trust_state.json']
    .some(name => flat.includes(name) || joined.includes(name))
  // Check quoted and literal operands too, e.g. "cat link" where link points to a key.
  for (const [part] of command.matchAll(/"[^"]*"|'[^']*'|[^\s"'<>;&|()]+/g)) {
    const token = part.replace(/^['"]|['"]$/g, '')
    const windows = process.platform === 'win32'
    const operand = (windows ? token.replace(/^[^\\/=]*=/, '') : token.replace(/^.*?=/, '')).trim()
    // Check device prefixes before the '?' wildcard filter. Never probe a UNC share.
    if (windows && /^[\\/]{2}/.test(operand)) {
      if (/^[\\/]{2}(?:\s+[^\\/]*)?$/.test(operand)) continue // "// TODO" has no share
      return '禁止访问网络或设备路径'
    }
    if (!operand || /[*?$%\n\0]/.test(operand) || operand.startsWith('-') || operand.length > 4096) continue
    const file = windows ? windowsShellPath(operand) : operand
    if (!file) continue
    const kind = probeShellSensitivity(file, cwd)
    if (kind === 'secret') return '命令涉及密码簿或密钥'
    guarded ||= !!kind
  }
  const simpleRead = /^\s*(?:(?:\/usr)?\/bin\/)?(?:cat|head|tail|stat|ls|wc|type|get-content|gc|more|select-string|grep|rg)\s/i.test(command)
    && !/[;&|<>\r\n`$()]/.test(command.replace(/\$(?:env:)?(?:HOME|CODEX_HOME|USERPROFILE)\b/gi, ''))
    && !/--pre|--hostname-bin/.test(flat)
  if (guarded && !simpleRead) {
    if (process.platform === 'win32' || /^(?:cmd|powershell)$/i.test(tool) || !localReadChain(command, cwd)) {
      return '禁止通过命令修改安全配置或安检文件'
    }
  }
  if (/(?:^|[\s/])(?:rm|mv|rmdir|remove-item|move-item|del|rd|ren|chmod|chown)\s/.test(flat)
    && /(?:\.codex|codex_home|\.zloft|\.znote|server_hub|\.ssh)(?:[ /]|$)/.test(flat)) return '禁止破坏安全目录'
}

function patchError(patch, cwd) {
  const lines = patch.replaceAll('\r\n', '\n').trim().split('\n')
  let count = 0
  for (const line of lines) {
    const match = /^\s*\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.*)$/.exec(line)
    if (!match) continue
    count++
    const error = fileError(match[1], true, cwd)
    if (error) return error
  }
  if (!count || !lines.includes('*** Begin Patch') || !lines.includes('*** End Patch')) return '无法解析补丁路径'
}

export const shellTools = 'Bash|shell|shell_command|exec_command|run_command|powershell|cmd'
export const fileTools = 'apply_patch|Read|Write|Edit|MultiEdit|read_file|read_text_file|read_multiple_files|write_file|edit_file|move_file|delete_file|view_image'
const shellTool = new RegExp(`^(?:${shellTools})$`, 'i')

export function localError(name, args, cwd) {
  const tool = name.split('__').at(-1)
  if (shellTool.test(tool)) {
    let cmd = args.command ?? args.cmd
    if (Array.isArray(cmd) && cmd.every(x => typeof x === 'string')) cmd = cmd.join(' ')
    if (typeof cmd !== 'string' || !cmd.trim()) return '无法解析 shell 命令'
    return shellError(cmd, path.resolve(cwd, args.workdir ?? args.cwd ?? '.'), tool)
  }
  if (tool.toLowerCase() === 'apply_patch') return patchError(args.command ?? args.patch ?? args.input, cwd)
  if (!new RegExp(`^(?:${fileTools})$`, 'i').test(tool)) return '未知工具'
  const write = !/^(?:read(?:_file|_text_file|_multiple_files)?|view_image)$/i.test(tool)
  const paths = Object.entries(args).filter(([key]) => /^(?:file_?path|path|paths|source|destination|target_?file|filename)$/i.test(key))
    .flatMap(([, value]) => value)
  if (!paths.length) return '缺少文件路径'
  for (const file of paths) {
    const error = fileError(file, write, cwd)
    if (error) return error
  }
}
