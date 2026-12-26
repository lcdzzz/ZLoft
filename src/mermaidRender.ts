import { useEffect, useState } from 'react'
import { darkThemes, type Theme } from './themes'

export const MERMAID_TEMPLATE = [
  'flowchart TD',
  '  A[开始] --> B{条件判断}',
  '  B -->|是| C[执行任务]',
  '  B -->|否| D[结束]',
].join('\n')

export interface MermaidRenderOutput {
  svg: string
  width: number
  height: number
  diagramType: string
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i
const MAX_CACHE_SIZE = 64
const FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'

const LIGHT_FALLBACK = {
  ink: '#121622',
  muted: '#566074',
  line: '#d6dce8',
  rail: '#f6f7fa',
  page: '#ffffff',
  accent: '#4c6ef5',
  accentSoft: '#eef2ff',
}

const DARK_FALLBACK = {
  ink: '#eceef2',
  muted: '#9398a4',
  line: '#343842',
  rail: '#1a1b20',
  page: '#16171a',
  accent: '#6c9bff',
  accentSoft: '#202532',
}

let mermaidLoader: Promise<typeof import('mermaid').default> | null = null
let renderSequence = 0
const renderCache = new Map<string, MermaidRenderOutput>()

export function isMermaidLanguage(language?: string | null): boolean {
  const token = (language ?? '').trim().toLowerCase().split(/\s+/)[0]
  return token === 'mermaid' || token === 'mmd'
}

export function isMermaidFile(path: string): boolean {
  return /\.(mmd|mermaid)$/i.test(path)
}

function getCurrentThemeName(): string {
  if (typeof document === 'undefined') return 'cloud'
  return document.documentElement.dataset.theme || 'cloud'
}

function isDarkThemeName(themeName: string): boolean {
  return darkThemes.has(themeName as Theme)
}

function readHexVar(styles: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const value = styles?.getPropertyValue(name).trim() ?? ''
  return HEX_COLOR.test(value) ? value : fallback
}

function buildThemeConfig(themeName: string) {
  const darkMode = isDarkThemeName(themeName)
  const fallback = darkMode ? DARK_FALLBACK : LIGHT_FALLBACK
  const styles = typeof window !== 'undefined' && typeof document !== 'undefined'
    ? window.getComputedStyle(document.documentElement)
    : null

  const ink = readHexVar(styles, '--ink', fallback.ink)
  const muted = readHexVar(styles, '--muted', fallback.muted)
  const line = readHexVar(styles, '--mermaid-border', readHexVar(styles, '--line', fallback.line))
  const rail = readHexVar(styles, '--mermaid-cluster', readHexVar(styles, '--rail', fallback.rail))
  const page = readHexVar(styles, '--mermaid-bg', readHexVar(styles, '--page', fallback.page))
  const accent = readHexVar(styles, '--mermaid-accent', readHexVar(styles, '--accent', fallback.accent))
  const accentSoft = readHexVar(styles, '--mermaid-node', readHexVar(styles, '--accent-soft', fallback.accentSoft))

  return {
    theme: 'base' as const,
    securityLevel: 'strict' as const,
    fontFamily: FONT_FAMILY,
    fontSize: 14,
    themeVariables: {
      darkMode,
      background: page,
      fontFamily: FONT_FAMILY,
      fontSize: '14px',
      primaryColor: accentSoft,
      primaryTextColor: ink,
      primaryBorderColor: accent,
      lineColor: muted,
      secondaryColor: rail,
      secondaryTextColor: ink,
      secondaryBorderColor: line,
      tertiaryColor: page,
      tertiaryTextColor: ink,
      tertiaryBorderColor: line,
      mainBkg: accentSoft,
      nodeBorder: accent,
      clusterBkg: rail,
      clusterBorder: line,
      edgeLabelBackground: page,
      textColor: ink,
      titleColor: ink,
      noteBkgColor: accentSoft,
      noteTextColor: ink,
      noteBorderColor: accent,
      actorBkg: rail,
      actorBorder: accent,
      actorTextColor: ink,
      actorLineColor: muted,
      signalColor: ink,
      signalTextColor: ink,
      labelBoxBkgColor: rail,
      labelBoxBorderColor: line,
      labelTextColor: ink,
      loopTextColor: ink,
      activationBkgColor: accentSoft,
      activationBorderColor: accent,
      sectionBkgColor: rail,
      altSectionBkgColor: page,
      gridColor: line,
      taskBkgColor: accentSoft,
      taskBorderColor: accent,
      taskTextColor: ink,
      taskTextOutsideColor: ink,
      activeTaskBkgColor: accent,
      activeTaskBorderColor: accent,
      doneTaskBkgColor: rail,
      doneTaskBorderColor: line,
      critBkgColor: accent,
      critBorderColor: accent,
    },
  }
}

async function loadMermaid() {
  if (!mermaidLoader) {
    mermaidLoader = import('mermaid').then(module => module.default)
  }
  return mermaidLoader
}

export function formatMermaidError(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const firstLine = raw
    .split('\n')
    .map(line => line.trim())
    .find(Boolean)
  return firstLine || 'Mermaid 语法解析失败，请检查图表定义。'
}

export async function renderMermaid(source: string, themeName = getCurrentThemeName()): Promise<MermaidRenderOutput> {
  const trimmed = source.trim()
  if (!trimmed) {
    throw new Error('Mermaid 内容为空')
  }

  const cacheKey = `${themeName}\0${trimmed}`
  const cached = renderCache.get(cacheKey)
  if (cached) {
    // Refresh insertion order for simple LRU eviction.
    renderCache.delete(cacheKey)
    renderCache.set(cacheKey, cached)
    return cached
  }

  const mermaid = await loadMermaid()
  const id = `zloft-mermaid-${++renderSequence}`
  const result = await mermaid.render(id, trimmed, {
    config: buildThemeConfig(themeName),
  })

  const output: MermaidRenderOutput = {
    svg: result.svg,
    width: result.width,
    height: result.height,
    diagramType: result.diagramType,
  }

  renderCache.set(cacheKey, output)
  if (renderCache.size > MAX_CACHE_SIZE) {
    const oldestKey = renderCache.keys().next().value
    if (oldestKey !== undefined) renderCache.delete(oldestKey)
  }

  return output
}

export function clearMermaidCache() {
  renderCache.clear()
}

export function useDocumentThemeName(): string {
  const [themeName, setThemeName] = useState(getCurrentThemeName)

  useEffect(() => {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    const sync = () => setThemeName(root.dataset.theme || 'cloud')
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  return themeName
}
