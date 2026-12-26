import { preference } from './preferences'
export const themes = {
  cloud: '云白',
  obsidian: '深空',
} as const

export type Theme = keyof typeof themes

export const themeMeta: Record<Theme, { label: string; subtitle: string; chromeBg: string }> = {
  cloud: {
    label: '云白',
    subtitle: '纯净通透的浅色工作空间',
    chromeBg: '#f6f7fa',
  },
  obsidian: {
    label: '深空',
    subtitle: '低饱和中性石墨暗色空间',
    chromeBg: '#111214',
  },
}

export const darkThemes = new Set<Theme>(['obsidian'])

export function isDarkTheme(theme: Theme): boolean {
  return darkThemes.has(theme)
}

export function normalizeTheme(raw: string | null | undefined): Theme {
  if (raw === 'obsidian' || raw === 'night') return 'obsidian'
  if (raw === 'system') {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
      return 'obsidian'
    }
    return 'cloud'
  }
  return 'cloud'
}

export const seasons = {
  auto: '自动',
  spring: '春 · 樱语',
  summer: '夏 · 晴风',
  autumn: '秋 · 枫金',
  winter: '冬 · 初雪',
  none: '纯净',
} as const

export type Season = keyof typeof seasons
export type ActiveSeason = Exclude<Season, 'auto'>

export const seasonMeta: Record<Exclude<ActiveSeason, 'none'>, { short: string; label: string; tagline: string }> = {
  spring: { short: '春', label: '樱语', tagline: '樱落轻风' },
  summer: { short: '夏', label: '晴风', tagline: '晴空微光' },
  autumn: { short: '秋', label: '枫金', tagline: '枫染流金' },
  winter: { short: '冬', label: '初雪', tagline: '初雪静谧' },
}

export function detectSeason(date = new Date()): Exclude<ActiveSeason, 'none'> {
  const month = date.getMonth() + 1
  if (month >= 3 && month <= 5) return 'spring'
  if (month >= 6 && month <= 8) return 'summer'
  if (month >= 9 && month <= 11) return 'autumn'
  return 'winter'
}

export function resolveSeason(season: Season, date = new Date()): ActiveSeason {
  return season === 'auto' ? detectSeason(date) : season
}

const themeStorageKey = 'zloft.theme'
const seasonStorageKey = 'zloft.season'

export function readTheme(): Theme {
  try {
    const saved = preference(themeStorageKey)
    if (saved) return normalizeTheme(saved)
  } catch { /* The default also works when preferences are unavailable. */ }
  return 'cloud'
}

export function saveTheme(theme: Theme) {
  try { localStorage.setItem(themeStorageKey, theme) }
  catch { /* A read-only preference store still allows a session theme. */ }
}

export function applyDocumentTheme(theme: Theme) {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.theme = theme
  document.documentElement.style.backgroundColor = themeMeta[theme].chromeBg
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta) meta.content = themeMeta[theme].chromeBg
}

export function readSeason(): Season {
  try {
    const saved = preference(seasonStorageKey)
    if (saved && Object.hasOwn(seasons, saved)) return saved as Season
  } catch { /* The default also works when preferences are unavailable. */ }
  return 'auto'
}

export function saveSeason(season: Season) {
  try { localStorage.setItem(seasonStorageKey, season) }
  catch { /* A read-only preference store still allows a session season. */ }
}
