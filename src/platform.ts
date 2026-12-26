const platform = typeof navigator === 'undefined' ? '' : navigator.platform
export const isMac = /Mac/i.test(platform)
export const isWindows = /^Win/i.test(platform)
export const fileManager = isMac ? 'Finder' : isWindows ? '文件资源管理器' : '文件管理器'

// Format only authored labels. File names, user content and paths are never rewritten.
export function shortcut(label: string, mac = isMac) {
  return mac ? label : label.replaceAll('⌘', 'Ctrl+').replaceAll('⇧', 'Shift+')
    .replaceAll('⌥', 'Alt+').replaceAll('↵', 'Enter')
}
