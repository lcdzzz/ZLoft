import type { ServerEnv } from './store.js'

export interface CommandSafetyResult {
  allowed: boolean
  reason?: string
}

interface DangerousPattern {
  regex: RegExp
  reason: string
}

const CATASTROPHIC_PATTERNS: DangerousPattern[] = [
  { regex: /(?:^|[;&|]\s*)(?:sudo\s+)?rm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+){1,2}(?:\/|\/\*|\/etc|\/usr|\/bin|\/sbin|\/lib|\/boot|\/var|\/home)\s*(?:$|[;&|])/i, reason: '禁止删除系统关键目录或根目录' },
  { regex: /(?:^|[;&|]\s*)(?:sudo\s+)?rm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+--no-preserve-root/i, reason: '禁止 --no-preserve-root 强制递归删除' },
  { regex: /(?:^|[;&|]\s*)(?:sudo\s+)?mkfs(?:\.[a-z0-9]+)?\b/i, reason: '禁止格式化磁盘 (mkfs)' },
  { regex: /(?:^|[;&|]\s*)(?:sudo\s+)?dd\b[^\n]*\bof=\/dev\//i, reason: '禁止直接写入块设备 (dd of=/dev/...)' },
  { regex: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: '检测到 Fork 炸弹' },
  { regex: /(?:^|[;&|]\s*)(?:sudo\s+)?(?:shutdown|reboot|halt|poweroff)\b/i, reason: '禁止关机或重启服务器' },
  { regex: /(?:^|[;&|]\s*)(?:sudo\s+)?init\s+[06]\b/i, reason: '禁止切换至关机/重启运行级别 (init 0/6)' },
  { regex: /(?:^|[;&|]\s*)(?:sudo\s+)?(?:fdisk|parted|wipefs)\b/i, reason: '禁止磁盘分区/擦除操作' },
  { regex: /(?:^|[;&|]\s*)(?:sudo\s+)?chmod\s+-R\s+777\s+\/\s*(?:$|[;&|])/i, reason: '禁止递归修改根目录权限' },
]

export function checkCommandSafety(command: string, _env: ServerEnv): CommandSafetyResult {
  const trimmed = command.trim()
  if (!trimmed) {
    return { allowed: false, reason: '命令不能为空' }
  }
  for (const rule of CATASTROPHIC_PATTERNS) {
    if (rule.regex.test(trimmed)) {
      return { allowed: false, reason: `安全策略拦截：${rule.reason}` }
    }
  }
  return { allowed: true }
}

const GENERIC_SECRET_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '***REDACTED_PRIVATE_KEY***',
  },
  {
    regex: /(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1***REDACTED***',
  },
]

export function redactSecrets(text: string, secrets: string[]): string {
  if (!text) return text
  let masked = text
  // Sort longest first so shorter substrings do not partially mask longer secrets
  const uniqueSecrets = [...new Set(secrets.filter(s => s && s.length >= 4))].sort((a, b) => b.length - a.length)
  for (const secret of uniqueSecrets) {
    if (masked.includes(secret)) {
      masked = masked.split(secret).join('***REDACTED***')
    }
  }
  for (const pattern of GENERIC_SECRET_PATTERNS) {
    masked = masked.replace(pattern.regex, pattern.replacement)
  }
  return masked
}

export interface TruncatedText {
  text: string
  truncated: boolean
  originalBytes: number
  keptBytes: number
}

export function truncateUtf8(text: string, maxBytes: number): TruncatedText {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) {
    return { text, truncated: false, originalBytes: buf.length, keptBytes: buf.length }
  }
  // Walk back from maxBytes to avoid splitting a multi-byte UTF-8 sequence
  let end = maxBytes
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1
  }
  const sliced = buf.subarray(0, end).toString('utf8')
  return {
    text: sliced,
    truncated: true,
    originalBytes: buf.length,
    keptBytes: end,
  }
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 8192)
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}
