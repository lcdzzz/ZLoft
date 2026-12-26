import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const legacy = '.znote' // legacy compatibility
const oldPrefix = 'ZNOTE_' // legacy compatibility
export function setting(key: string) {
  return process.env['ZLOFT_' + key]?.trim() || process.env[oldPrefix + key]?.trim()
}
export function exists(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) throw new Error('拒绝内部符号链接: ' + file)
  return !!stat
}
export function canonical(input: string): string {
  const p = path.resolve(input)
  if (fs.lstatSync(p, { throwIfNoEntry: false })) return fs.realpathSync(p)
  if (path.dirname(p) === p) throw new Error('不可访问的根目录: ' + p)
  return path.join(canonical(path.dirname(p)), path.basename(p))
}
export function expandHome(inputPath: string): string {
  if (inputPath === '~') return os.homedir()
  return inputPath.startsWith('~/') || (process.platform === 'win32' && inputPath.startsWith('~\\')) ? path.join(os.homedir(), inputPath.slice(2)) : inputPath
}
function populated(p: string) {
  return !!fs.lstatSync(p, { throwIfNoEntry: false }) && fs.readdirSync(p).some((f) => f !== '.DS_Store')
}
export function resolveWorkspaceRoot(explicit?: string): string {
  const value = explicit?.trim() || setting('SERVER_HUB')
  if (value) {
    const root = path.resolve(expandHome(value))
    fs.readdirSync(root)
    return root
  }
  const current = path.join(os.homedir(), '.zloft')
  const old = path.join(os.homedir(), legacy)
  if (populated(current)) return current
  if (populated(old)) return old
  const space = setting('SPACE')
  if (space && fs.statSync(path.resolve(expandHome(space), 'servers'), { throwIfNoEntry: false })?.isDirectory()) {
    return path.resolve(expandHome(space))
  }
  return current
}
export function assertWritable(root: string) {
  const p = canonical(root)
  const old = canonical(path.join(os.homedir(), legacy))
  const current = canonical(path.join(os.homedir(), '.zloft'))
  const within = (base: string) => p === base || p.startsWith(base + path.sep)
  if (within(old)) throw new Error('旧服务器中心只读')
  const active = setting('SERVER_HUB') || setting('SPACE')
  const roots = [p, current]
  if (active) roots.push(canonical(expandHome(active)))
  if (roots.some((r) => within(r) && exists(path.join(r, '.zloft-migrating')))) {
    throw new Error('迁移未完成，禁止写入')
  }
  if (within(current) && !exists(path.join(current, '.zloft-migrated')) && populated(old)) {
    throw new Error('服务器中心冲突，禁止写入')
  }
}
