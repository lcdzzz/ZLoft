const oldPrefix = 'znote.' // legacy compatibility
const allowed =
  /^(theme|season|sidebarWidth|noteFormatBar|pinnedWorkspaces|text-wrap|text-zoom|workspace\.v1:.+|pdf\.page:.+)$/

export function preference(key: string) {
  return window.localStorage.getItem(key) ?? window.localStorage.getItem(oldPrefix + key.slice('zloft.'.length))
}

export async function importPreferences(
  read: () => Promise<unknown>,
  confirm: () => Promise<void>,
  storage: Storage,
) {
  const raw = await read()
  if (raw === null) return
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('迁移配置格式无效')
  const items = Object.entries(raw).map(([name, value]) => {
    const suffix = name.slice(oldPrefix.length)
    if (!name.startsWith(oldPrefix) || !allowed.test(suffix) || typeof value !== 'string') {
      throw new Error('迁移配置含无效字段')
    }
    return ['zloft.' + suffix, value]
  })
  for (const [key, value] of items) {
    if (storage.getItem(key) !== null) continue
    storage.setItem(key, value)
    if (storage.getItem(key) !== value) throw new Error('迁移配置回读失败')
  }
  await confirm()
}
