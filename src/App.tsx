import { shortcut, fileManager, isMac, isWindows } from './platform'
import { preference } from './preferences'
import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type FormEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  AlertTriangle, ArrowLeft, ArrowLeftRight, ArrowRight, BookOpen, Bot, ChevronDown, ChevronRight, CircleCheck, CircleHelp, Clock, Columns2, Copy, Crosshair, Database,
  FileCode2, FilePlus2, FileSpreadsheet, FileText, FolderMinus, FolderOpen, FolderPlus, Folders,
  History, KeyRound, Keyboard, ListTree, Maximize2, Minimize2, Moon, MoreHorizontal, Palette, PanelLeft, Pencil, Plus,
  RefreshCw, Search, Server, Settings2, Sparkles, Star, Sun, Terminal, Trash2, WrapText, X,
} from 'lucide-react'
import {
  api, desktop, developerFormats, displayName, documentKind, DocumentSession, explain, nameOf, parentOf,
  type Entry, type HistoryItem, type NewEntryKind, type NewFileFormat, type SearchHit, type SearchTarget, type TrashItem,
} from './api'
import { Dialog, KindIcon, NO_AUTOCORRECT } from './ui'
import {
  contextMenuLayout, prefersReducedMotion, scrollBehavior, useClosingValue, useSlidingIndicator, useTransientTrigger,
} from './motion'
import { nextListIndex } from './listNavigation'
import { searchLibrary } from './librarySearch'
import { literalMatches } from './textSearch'
import ThemePicker from './ThemePicker'
import {
  WorkspacePopover, WorkspaceTrigger, loadPinnedWorkspaces, savePinnedWorkspaces,
} from './WorkspaceSwitcher'
import { SeasonAmbient, SeasonIcon } from './SeasonDecor'
import CommandPalette, { type PaletteCommand } from './CommandPalette'
import ShortcutsDialog from './ShortcutsDialog'
import ServerHubPanel, { type ServerHubTab } from './ServerHubPanel'
import AgentSetupDialog from './AgentSetupDialog'
import UninstallDialog from './UninstallDialog'
import KnowledgeBasePanel from './KnowledgeBasePanel'
import {
  envTone,
  formatEnvLabel,
  kbApi,
  serverApi,
  type KnowledgeBaseInfo,
  type ServerManifestIssue,
  type ServerSummary,
} from './serverApi'
import { applyDocumentTheme, isDarkTheme, readSeason, readTheme, resolveSeason, saveSeason, saveTheme, seasonMeta, seasons, themeMeta, themes } from './themes'
import { mediaZoomLimits, readTextWrap, readTextZoom, saveViewPreferences, stepZoom, textZoomLimits, zoomKey, type ZoomStep } from './viewControls'
import {
  formatRelativeTime, loadWorkspaceState, pruneMissingPaths, recordOpenTab, recordRecentFile,
  remapPath, saveWorkspaceState, togglePinnedFile, type RecentFile,
} from './workspaceState'

const NoteEditor = lazy(() => import('./NoteEditor'))
const SheetEditor = lazy(() => import('./SheetEditor'))
const TextEditor = lazy(() => import('./TextEditor'))
const FilePreview = lazy(() => import('./FilePreview'))
type SaveStatus = 'saved' | 'waiting' | 'saving' | 'error'
type Heading = { id: string; level: number; text: string }
type ToastItem = { id: number; message: string; actionLabel?: string; onAction?: () => void; closing?: boolean }
type Modal =
  | { type: 'create'; kind: NewEntryKind }
  | { type: 'rename' | 'trash'; entry: Entry }
  | { type: 'quick'; initialQuery?: string }
  | { type: 'recycle' | 'history' | 'reload' | 'theme' | 'libraries' | 'shortcuts' }
  | { type: 'delete-trash'; item: TrashItem | null }

const emptyHits: SearchHit[] = []
const ZLOFT_GITHUB_URL = 'https://github.com/lcdzzz/ZLoft'
const names: Record<NewEntryKind, string> = { note: '笔记', sheet: '表格', folder: '文件夹' }
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const sidebarWidthKey = 'zloft.sidebarWidth'
const lastServerTabKey = 'zloft.lastServerTab'
const minSidebarWidth = 190
const maxSidebarWidth = 600
const clampSidebarWidth = (width: number) => Math.min(maxSidebarWidth, Math.max(minSidebarWidth, width))
function readSidebarWidth() {
  try {
    const stored = preference(sidebarWidthKey)
    const width = Number(stored)
    return stored && Number.isFinite(width) ? clampSidebarWidth(width) : 264
  } catch { return 264 }
}
function readLastServerTab(): ServerHubTab {
  try {
    return preference(lastServerTabKey) === 'passwords' ? 'passwords' : 'servers'
  } catch { return 'servers' }
}
function saveLastServerTab(tab: ServerHubTab) {
  try {
    window.localStorage.setItem(lastServerTabKey, tab)
  } catch { /* Persistence is best-effort. */ }
}
const isInside = (path: string, folder: string) => path === folder || path.startsWith(folder + '/')
const allDocuments = (entries: Entry[]): Entry[] =>
  entries.flatMap(entry => entry.kind === 'folder' ? allDocuments(entry.children) : [entry])
function findEntry(list: Entry[], path: string): Entry | null {
  for (const entry of list) {
    if (entry.path === path) return entry
    if (entry.kind === 'folder') {
      const found = findEntry(entry.children, path)
      if (found) return found
    }
  }
  return null
}
function summarizeFolder(entry: Entry) {
  let fileCount = 0
  let folderCount = 0
  const sampleFiles: string[] = []
  const walk = (children: Entry[]) => {
    for (const child of children) {
      if (child.kind === 'folder') {
        folderCount += 1
        walk(child.children)
      } else {
        fileCount += 1
        if (sampleFiles.length < 3) sampleFiles.push(displayName(child.name))
      }
    }
  }
  if (entry.kind === 'folder') walk(entry.children)
  return { fileCount, folderCount, sampleFiles }
}

const quickFormats: { format: NewFileFormat; label: string; desc: string; kind: 'note' | 'sheet' | 'text' }[] = [
  { format: 'txt', label: '纯文本', desc: '.txt 默认', kind: 'text' },
  { format: 'md', label: 'Markdown', desc: '.md 笔记', kind: 'note' },
  { format: 'xlsx', label: 'Excel 表格', desc: '.xlsx 推荐', kind: 'sheet' },
  { format: 'csv', label: 'CSV 数据', desc: '.csv 表格', kind: 'sheet' },
  { format: 'json', label: 'JSON', desc: '.json 配置', kind: 'text' },
  { format: 'sql', label: 'SQL', desc: '.sql 查询', kind: 'text' },
]

function SearchExcerpt({ text, query }: { text: string; query: string }) {
  const matches = literalMatches(text, query)
  let offset = 0
  return <>{matches.map(({ from, to }) => {
    const start = offset
    offset = to
    return <Fragment key={from}>{text.slice(start, from)}<mark>{text.slice(from, to)}</mark></Fragment>
  })}{text.slice(offset)}</>
}

export default function App() {
  const [theme, setTheme] = useState(readTheme)
  const [season, setSeason] = useState(readSeason)
  const resolvedSeason = useMemo(() => resolveSeason(season), [season])
  const [wrap, setWrap] = useState(readTextWrap)
  const [textZoom, setTextZoom] = useState(readTextZoom)
  const [mediaZoom, setMediaZoom] = useState(100)
  const textWrap = { wrap, toggleWrap: () => setWrap(value => !value) }
  const scale = textZoom / 100
  const mediaView = {
    scale: mediaZoom / 100,
    zoomBy: (step: ZoomStep) => {
      const active = session.current
      if (!active) return
      const kind = documentKind(active.path)
      if (kind === 'pdf' || kind === 'image') setMediaZoom(value => stepZoom(value, step, mediaZoomLimits[kind]))
    },
  }
  const [root, setRoot] = useState<string | null>(null)
  const [initializing, setInitializing] = useState(desktop)
  const [entries, setEntries] = useState<Entry[]>([])
  const [expanded, setExpanded] = useState(new Set<string>())
  const [selected, setSelected] = useState<Entry | null>(null)
  const [document, setDocument] = useState<DocumentSession | null>(null)
  const session = useRef<DocumentSession | null>(null)
  const [editorId, setEditorId] = useState(0)
  const [status, setStatus] = useState<SaveStatus>('saved')
  const [splitDocument, setSplitDocument] = useState<DocumentSession | null>(null)
  const splitSession = useRef<DocumentSession | null>(null)
  const [splitEditorId, setSplitEditorId] = useState(0)
  const [splitStatus, setSplitStatus] = useState<SaveStatus>('saved')
  const [splitReadOnly, setSplitReadOnly] = useState<'none' | 'left' | 'right'>('none')
  const [splitRatio, setSplitRatio] = useState(50)
  const [splitResizing, setSplitResizing] = useState(false)
  const [splitResetting, setSplitResetting] = useState(false)
  const splitWorkspace = useRef<HTMLDivElement>(null)
  const splitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const working = useRef(false)
  const operationPending = useRef(false)
  const editorHost = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const sidebarTabsRef = useRef<HTMLDivElement>(null)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [sideVisible, setSideVisible] = useState(true)
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth)
  const [focusMode, setFocusMode] = useState(false)
  const [sideMode, setSideMode] = useState<'tree' | 'outline'>('tree')
  const [kbRefreshSpin, triggerKbRefreshSpin] = useTransientTrigger(460)
  const [srvRefreshSpin, triggerSrvRefreshSpin] = useTransientTrigger(460)
  const [swapSpin, triggerSwapSpin] = useTransientTrigger(220)
  const [libraryTreeOpen, setLibraryTreeOpen] = useState(true)
  const [serversTreeOpen, setServersTreeOpen] = useState(true)
  const lastServerTabRef = useRef<ServerHubTab>(readLastServerTab())
  const [serverHubTab, setServerHubTab] = useState<ServerHubTab | null>(null)
  const [serverHubAction, setServerHubAction] = useState<{ type: 'new' } | { type: 'edit'; serverId: string } | null>(null)
  function selectServerHubTab(tab: ServerHubTab | null) {
    if (tab) {
      lastServerTabRef.current = tab
      saveLastServerTab(tab)
    }
    setServerHubTab(tab)
  }
  const [agentSetupOpen, setAgentSetupOpen] = useState(false)
  const [uninstallOpen, setUninstallOpen] = useState(false)
  useEffect(() => {
    if (!desktop) return
    let active = true
    let unlisten: (() => void) | null = null
    void listen('open-uninstall-dialog', () => {
      if (!active) return
      setFocusMode(false)
      setUninstallOpen(true)
    }).then(fn => {
      if (active) unlisten = fn
      else fn()
    })
    return () => {
      active = false
      unlisten?.()
    }
  }, [])
  const [kbPanelOpen, setKbPanelOpen] = useState(false)
  const [kbPanelAction, setKbPanelAction] = useState<'new' | null>(null)
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseInfo[]>([])
  const [expandedKbs, setExpandedKbs] = useState<Set<string>>(() => new Set())
  const [kbEntriesMap, setKbEntriesMap] = useState<Record<string, Entry[]>>({})
  const [kbExpandedDirs, setKbExpandedDirs] = useState<Set<string>>(() => new Set())
  const [sidebarServers, setSidebarServers] = useState<ServerSummary[]>([])
  const [serverIssues, setServerIssues] = useState<ServerManifestIssue[]>([])
  const [serverLoadError, setServerLoadError] = useState('')
  const [passwordBookCount, setPasswordBookCount] = useState(0)
  const [query, setQuery] = useState('')
  const [searchResults, setSearchResults] = useState<{ query: string; hits: SearchHit[]; done: boolean }>({ query: '', hits: [], done: false })
  const [searchRevision, setSearchRevision] = useState(0)
  const searchAbort = useRef<AbortController>(null)
  const openFirstResult = useRef('')
  const [target, setTarget] = useState<SearchTarget>()
  const [recentLibraries, setRecentLibraries] = useState<string[]>([])
  const [pinnedWorkspaces, setPinnedWorkspaces] = useState<string[]>(loadPinnedWorkspaces)
  const searchInput = useRef<HTMLInputElement>(null)
  const queryRef = useRef('')
  const [searchIndex, setSearchIndex] = useState(0)
  const [headings, setHeadings] = useState<Heading[]>([])
  useSlidingIndicator(sidebarTabsRef, `${sideVisible}:${Boolean(root)}:${sideMode}:${headings.length}`)
  const [menu, setMenu] = useState<
    | { type: 'create' }
    | { type: 'entry'; entry: Entry; x: number; y: number; origin: string }
    | { type: 'root'; x: number; y: number; origin: string }
    | { type: 'tab'; path: string; x: number; y: number; origin: string }
    | { type: 'workspace'; anchor: 'sidebar' }
    | null
  >(null)
  const menuState = useClosingValue(menu, 90)
  const [modal, setModal] = useState<Modal | null>(null)
  const [trashConfirmed, setTrashConfirmed] = useState(false)
  const [input, setInput] = useState('')
  const [newFormat, setNewFormat] = useState<NewFileFormat>('txt')
  const [versions, setVersions] = useState<HistoryItem[]>([])
  const [trash, setTrash] = useState<TrashItem[]>([])
  const [dragged, setDragged] = useState('')
  const [drop, setDrop] = useState<string | null>(null)

  // Workspace ergonomic states: tabs, recents, favorites, navigation history, toasts
  const [openTabs, setOpenTabs] = useState<string[]>([])
  const [recents, setRecents] = useState<RecentFile[]>([])
  const [pinned, setPinned] = useState<string[]>([])
  const [navHistory, setNavHistory] = useState<string[]>([])
  const [navIndex, setNavIndex] = useState(-1)
  const navLock = useRef(false)
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const toastSeq = useRef(0)

  const documents = useMemo(() => allDocuments(entries), [entries])
  const documentSet = useMemo(() => new Set(documents.map(doc => doc.path)), [documents])

  const toastTimers = useRef(new Map<number, number>())

  function dismissToast(id: number) {
    const existing = toastTimers.current.get(id)
    if (existing !== undefined) {
      window.clearTimeout(existing)
      toastTimers.current.delete(id)
    }
    if (prefersReducedMotion()) {
      setToasts(current => current.filter(item => item.id !== id))
      return
    }
    setToasts(current => current.map(item => item.id === id ? { ...item, closing: true } : item))
    window.setTimeout(() => {
      setToasts(current => current.filter(item => item.id !== id))
    }, 130)
  }

  function showToast(message: string, actionLabel?: string, onAction?: () => void) {
    const id = ++toastSeq.current
    setToasts(current => [...current.slice(-2), { id, message, actionLabel, onAction }])
    const timerId = window.setTimeout(() => {
      toastTimers.current.delete(id)
      dismissToast(id)
    }, actionLabel ? 5000 : 2600)
    toastTimers.current.set(id, timerId)
  }

  useEffect(() => { saveViewPreferences(wrap, textZoom) }, [wrap, textZoom])
  useEffect(() => {
    try { window.localStorage.setItem(sidebarWidthKey, String(sidebarWidth)) } catch { /* Width still works for this session. */ }
  }, [sidebarWidth])

  // Persist workspace tabs, recents, and pinned files per library
  useEffect(() => {
    if (!root) return
    saveWorkspaceState(root, {
      tabs: openTabs,
      activePath: document?.path ?? null,
      recents,
      pinned,
    })
  }, [root, openTabs, document?.path, recents, pinned])

  useLayoutEffect(() => {
    applyDocumentTheme(theme)
    saveTheme(theme)
    if (desktop) {
      const win = getCurrentWindow()
      void win.setTheme(isDarkTheme(theme) ? 'dark' : 'light').catch(() => { /* CSS still applies. */ })
      void win.setBackgroundColor(themeMeta[theme].chromeBg).catch(() => { /* CSS still applies. */ })
    }
  }, [theme])

  useLayoutEffect(() => {
    window.document.documentElement.dataset.season = resolvedSeason
    saveSeason(season)
  }, [season, resolvedSeason])

  async function refresh() {
    const list = await api.entries()
    setEntries(list)
    return list
  }

  async function restoreLibraryWorkspace(libraryPath: string, list: Entry[]) {
    const valid = new Set(allDocuments(list).map(entry => entry.path))
    const saved = loadWorkspaceState(libraryPath)
    const validTabs = pruneMissingPaths(saved.tabs, valid)
    const validRecents = saved.recents.filter(item => valid.has(item.path))
    const validPinned = pruneMissingPaths(saved.pinned, valid)
    setOpenTabs(validTabs)
    setRecents(validRecents)
    setPinned(validPinned)
    setNavHistory([])
    setNavIndex(-1)
    if (saved.activePath && valid.has(saved.activePath)) {
      try {
        await load(saved.activePath)
      } catch {
        // Fallback to launchpad if the previously open file cannot be read.
      }
    }
  }

  useEffect(() => {
    if (!desktop) return
    void (async () => {
      const [path, recentsList] = await Promise.all([
        api.current(),
        api.recentLibraries().catch(() => [] as string[]),
        refreshServerSidebarRef.current(),
        refreshKnowledgeBases(),
      ])
      setRecentLibraries(recentsList)
      if (path) {
        const list = await refresh()
        setRoot(path)
        await restoreLibraryWorkspace(path, list)
      } else {
        selectServerHubTab(lastServerTabRef.current)
      }
    })().catch(error => setError(explain(error))).finally(() => setInitializing(false))
  }, [])

  const searchQuery = query.trim()
  const hits = searchResults.query === searchQuery ? searchResults.hits : emptyHits
  const searching = !!searchQuery && (searchResults.query !== searchQuery || !searchResults.done)

  useEffect(() => {
    if (!root || !searchQuery) return
    const controller = new AbortController()
    searchAbort.current = controller
    const runSearch = async () => {
      let latest: SearchHit[] = []
      if (session.current?.dirty) {
        try { await flushRef.current(false) }
        catch (error) { if (!controller.signal.aborted) setError(explain(error)) }
      }
      if (controller.signal.aborted) return
      try {
        await searchLibrary(searchQuery, allDocuments(entries), controller.signal, hits => {
          latest = hits
          setSearchResults({ query: searchQuery, hits, done: false })
        })
        if (!controller.signal.aborted) setSearchResults({ query: searchQuery, hits: latest, done: true })
      } catch (error) {
        if (controller.signal.aborted) return
        setSearchResults({ query: searchQuery, hits: latest, done: true })
        setError(explain(error))
      }
    }
    const delay = setTimeout(() => { void runSearch() }, 180)
    return () => { controller.abort(); clearTimeout(delay) }
  }, [root, searchQuery, entries, searchRevision])

  function updateSearch(value: string) {
    if (queryRef.current.trim() !== value.trim()) {
      searchAbort.current?.abort()
      setSearchResults({ query: '', hits: [], done: false })
      openFirstResult.current = ''
    }
    queryRef.current = value
    setQuery(value)
    setSearchIndex(0)
  }

  function focusEditor() {
    requestAnimationFrame(() => editorHost.current?.querySelector<HTMLElement>('[data-editor-focus]')?.focus({ preventScroll: true }))
  }

  function openSearchHit(hit: SearchHit) {
    const location = hit.location ?? (hit.content ? { kind: 'text' as const } : undefined)
    open(hit.path, false, location ? { query: searchQuery, location } : undefined)
  }

  function openSearchResult() {
    if (!searchQuery || working.current) return
    const hit = hits[Math.min(searchIndex, hits.length - 1)]
    if (hit) openSearchHit(hit)
    else if (searching) openFirstResult.current = searchQuery
  }

  useEffect(() => {
    if (openFirstResult.current !== searchQuery || !searchQuery) return
    if (hits[0] && !working.current) {
      openFirstResult.current = ''
      openSearchHit(hits[0])
    } else if (!searching) openFirstResult.current = ''
  }, [hits, searchQuery, searching, busy])

  async function flush(refreshSearch = true) {
    const active = session.current
    clearTimeout(timer.current)
    if (!active?.dirty) return
    setStatus('saving')
    try {
      await active.flush()
      if (active === session.current) {
        setStatus('saved')
        if (refreshSearch && queryRef.current.trim()) setSearchRevision(revision => revision + 1)
      }
      if (active.path.startsWith('@servers/')) {
        void refreshServerSidebarRef.current()
      }
    } catch (error) {
      if (active === session.current) setStatus('error')
      throw error
    }
  }

  async function flushSplit(refreshSearch = true) {
    const active = splitSession.current
    clearTimeout(splitTimer.current)
    if (!active?.dirty) return
    setSplitStatus('saving')
    try {
      await active.flush()
      if (active === splitSession.current) {
        setSplitStatus('saved')
        if (refreshSearch && queryRef.current.trim()) setSearchRevision(revision => revision + 1)
      }
      if (active.path.startsWith('@servers/')) {
        void refreshServerSidebarRef.current()
      }
    } catch (error) {
      if (active === splitSession.current) setSplitStatus('error')
      throw error
    }
  }

  async function flushAll(refreshSearch = true) {
    await Promise.all([flush(refreshSearch), flushSplit(refreshSearch)])
  }

  function stage(active: DocumentSession, write: () => Uint8Array | Promise<Uint8Array>, xlsxDraft?: () => Promise<Uint8Array>) {
    if (active !== session.current || leftReadOnly) return
    active.stage(write, xlsxDraft)
    setStatus('waiting')
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      void flush().catch(error => setError(explain(error)))
    }, 550)
  }

  function stageSplit(active: DocumentSession, write: () => Uint8Array | Promise<Uint8Array>, xlsxDraft?: () => Promise<Uint8Array>) {
    if (active !== splitSession.current || rightReadOnly) return
    active.stage(write, xlsxDraft)
    setSplitStatus('waiting')
    clearTimeout(splitTimer.current)
    splitTimer.current = setTimeout(() => {
      void flushSplit().catch(error => setError(explain(error)))
    }, 550)
  }

  function commitSheetField() {
    const field = editorHost.current?.querySelector<HTMLElement>('#cell-formula:focus, .sheet-grid input:focus')
    if (!field) return false
    field.blur()
    return true
  }

  function lockEditor() {
    const host = editorHost.current
    const focused = window.document.activeElement
    const active = session.current
    if (host && focused instanceof HTMLElement && host.contains(focused)) focused.blur()
    if (host) host.inert = true
    return () => {
      if (host) host.inert = false
      if (session.current && session.current !== active) focusEditor()
      else if (host && focused instanceof HTMLElement && host.contains(focused)) {
        requestAnimationFrame(() => {
          if (window.document.activeElement === window.document.body && !window.document.querySelector('dialog[open]')) {
            focused.focus({ preventScroll: true })
          }
        })
      }
    }
  }

  async function run(action: () => Promise<void>, lockDocument = false) {
    if (working.current) return
    if (lockDocument && operationPending.current) {
      setError('正在保存或上传附件，请稍后重试。')
      return
    }
    working.current = true
    setBusy(true)
    setError('')
    const unlock = lockDocument ? lockEditor() : undefined
    try { await action() }
    catch (error) { setError(explain(error)) }
    finally { unlock?.(); setBusy(false); working.current = false }
  }

  function recoverDraft() {
    void run(async () => {
      const active = session.current
      if (!active?.dirty) return
      clearTimeout(timer.current)
      const draft = await active.draft()
      const parent = parentOf(active.path)
      const name = nameOf(active.path)
      const title = Array.from(name.slice(0, name.lastIndexOf('.'))).slice(0, 48).join('')
      for (let index = 1; index <= 100; index += 1) {
        const suffix = index === 1 ? '' : ` ${index}`
        const name = `${title}（恢复草稿${suffix}）${draft.suffix}`
        try {
          const path = await api.createDraft(parent, name, draft.bytes)
          await load(path)
          await refresh()
          updateSearch('')
          setSideMode('tree')
          setModal(null)
          showToast('已另存恢复草稿')
          return
        } catch (error) {
          if (explain(error) !== '这个名称已存在。') throw error
        }
      }
      throw new Error('恢复草稿数量过多，请先为已有草稿重命名。')
    }, true)
  }

  function showDocument(active: DocumentSession | null) {
    if (!active || documentKind(active.path) === 'file') setFocusMode(false)
    if (!active) clearSplitState()
    setMediaZoom(100)
    setTarget(undefined)
    session.current = active
    setDocument(active)
    setEditorId(id => id + 1)
    setHeadings([])
    setStatus('saved')
  }

  function clearSplitState() {
    clearTimeout(splitTimer.current)
    splitSession.current = null
    setSplitDocument(null)
    setSplitStatus('saved')
    setSplitReadOnly('none')
  }

  function showSplitDocument(active: DocumentSession | null) {
    clearTimeout(splitTimer.current)
    splitSession.current = active
    setSplitDocument(active)
    setSplitEditorId(id => id + 1)
    setSplitStatus('saved')
  }

  function reveal(path: string) {
    setExpanded(previous => {
      const next = new Set(previous)
      for (let parent = parentOf(path); parent; parent = parentOf(parent)) next.add(parent)
      return next
    })
  }

  function recordNavigation(path: string) {
    if (navLock.current) return
    setNavHistory(prev => {
      const sliced = prev.slice(0, navIndex + 1)
      if (sliced[sliced.length - 1] === path) return sliced
      const next = [...sliced, path].slice(-40)
      setNavIndex(next.length - 1)
      return next
    })
  }

  async function readSession(path: string) {
    const { bytes, version, text } = await api.read(path)
    const kind = documentKind(path)
    if (kind === 'note') {
      try { new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch { throw new Error('这篇 Markdown 笔记需要使用 UTF-8 编码。') }
    }
    return { kind, doc: new DocumentSession(path, bytes, version, text) }
  }

  async function load(path: string, recordNav = true) {
    const { kind, doc } = await readSession(path)
    showDocument(doc)
    setSelected({ path, name: nameOf(path), kind, children: [] })
    reveal(path)
    setOpenTabs(tabs => recordOpenTab(tabs, path))
    setRecents(items => recordRecentFile(items, path))
    if (recordNav) recordNavigation(path)
  }

  function openSplit(path: string) {
    if (working.current) return
    if (splitSession.current?.path === path) return
    void run(async () => {
      if (path === session.current?.path) {
        await flush()
        if (splitReadOnly === 'none') setSplitReadOnly('right')
      }
      await flushSplit()
      const { doc } = await readSession(path)
      showSplitDocument(doc)
      setOpenTabs(tabs => recordOpenTab(tabs, path))
      setRecents(items => recordRecentFile(items, path))
    }, true)
  }

  function closeSplit(saveFirst = true) {
    if (!splitSession.current) return
    if (!saveFirst) { clearSplitState(); return }
    void run(async () => {
      await flushSplit()
      clearSplitState()
    }, true)
  }

  function swapSplit() {
    const left = session.current
    const right = splitSession.current
    if (!left || !right || working.current) return
    triggerSwapSpin()
    void run(async () => {
      await flushAll()
      const [nextLeft, nextRight] = await Promise.all([readSession(right.path), readSession(left.path)])
      session.current = nextLeft.doc
      setDocument(nextLeft.doc)
      setEditorId(id => id + 1)
      setHeadings([])
      setStatus('saved')
      splitSession.current = nextRight.doc
      setSplitDocument(nextRight.doc)
      setSplitEditorId(id => id + 1)
      setSplitStatus('saved')
      setSplitReadOnly(prev => prev === 'left' ? 'right' : prev === 'right' ? 'left' : 'none')
      setSelected({ path: nextLeft.doc.path, name: nameOf(nextLeft.doc.path), kind: nextLeft.kind, children: [] })
      reveal(nextLeft.doc.path)
    }, true)
  }

  function togglePaneReadOnly(side: 'left' | 'right') {
    if (!splitSession.current || working.current) return
    const isCurrentlyReadOnly = side === 'left' ? leftReadOnly : rightReadOnly
    const nextMode: 'none' | 'left' | 'right' = isCurrentlyReadOnly
      ? (sameSplitFile ? (side === 'left' ? 'right' : 'left') : 'none')
      : side
    void run(async () => {
      await flushAll()
      if (sameSplitFile && session.current && splitSession.current) {
        const [{ doc: leftDoc }, { doc: rightDoc }] = await Promise.all([
          readSession(session.current.path),
          readSession(splitSession.current.path),
        ])
        session.current = leftDoc
        setDocument(leftDoc)
        setEditorId(id => id + 1)
        setStatus('saved')
        splitSession.current = rightDoc
        setSplitDocument(rightDoc)
        setSplitEditorId(id => id + 1)
        setSplitStatus('saved')
      }
      setSplitReadOnly(nextMode)
    }, true)
  }

  function toggleSplit() {
    if (splitSession.current) { closeSplit(); return }
    const activePath = session.current?.path
    if (!activePath) return
    const otherTab = openTabs.find(tab => tab !== activePath)
    const fallbackDoc = otherTab ?? documents.find(doc => doc.path !== activePath)?.path ?? activePath
    openSplit(fallbackDoc)
  }

  function startSplitResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    event.preventDefault()
    const container = splitWorkspace.current
    if (!container) return
    const handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    setSplitResizing(true)
    setSplitResetting(false)
    window.document.body.classList.add('is-resizing-col')
    const rect = container.getBoundingClientRect()
    let latestRatio = splitRatio
    let frame = 0
    const onMove = (moveEvent: globalThis.PointerEvent) => {
      latestRatio = Math.min(75, Math.max(25, ((moveEvent.clientX - rect.left) / rect.width) * 100))
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        container.style.setProperty('--split-ratio', `${latestRatio}%`)
      })
    }
    const onEnd = () => {
      if (frame) { cancelAnimationFrame(frame); frame = 0 }
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onEnd)
      handle.removeEventListener('pointercancel', onEnd)
      setSplitResizing(false)
      window.document.body.classList.remove('is-resizing-col')
      container.style.setProperty('--split-ratio', `${latestRatio}%`)
      setSplitRatio(latestRatio)
    }
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onEnd)
    handle.addEventListener('pointercancel', onEnd)
  }

  function resetSplitRatio() {
    setSplitResetting(true)
    setSplitRatio(50)
    splitWorkspace.current?.style.setProperty('--split-ratio', '50%')
    window.setTimeout(() => setSplitResetting(false), 200)
  }

  function startSidebarResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    event.preventDefault()
    const aside = sidebarRef.current
    if (!aside) return
    const handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    setSidebarResizing(true)
    window.document.body.classList.add('is-resizing-col')
    const leftEdge = aside.getBoundingClientRect().left
    let latestWidth = sidebarWidth
    let frame = 0
    const onMove = (moveEvent: globalThis.PointerEvent) => {
      latestWidth = clampSidebarWidth(moveEvent.clientX - leftEdge)
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        aside.style.setProperty('--sidebar-width', `${latestWidth}px`)
      })
    }
    const onEnd = () => {
      if (frame) { cancelAnimationFrame(frame); frame = 0 }
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onEnd)
      handle.removeEventListener('pointercancel', onEnd)
      setSidebarResizing(false)
      window.document.body.classList.remove('is-resizing-col')
      aside.style.setProperty('--sidebar-width', `${latestWidth}px`)
      setSidebarWidth(latestWidth)
    }
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onEnd)
    handle.addEventListener('pointercancel', onEnd)
  }

  const refreshKnowledgeBases = async () => {
    const list = await kbApi.list().catch(() => [] as KnowledgeBaseInfo[])
    setKnowledgeBases(list)
    setExpandedKbs(prev => {
      if (prev.size > 0) return prev
      const active = list.find(item => item.isActive && !item.hidden) ?? list.find(item => !item.hidden)
      return active ? new Set([active.id]) : prev
    })
  }

  const refreshServerSidebar = async () => {
    if (!desktop) {
      setSidebarServers([])
      setServerIssues([])
      setServerLoadError('')
      setPasswordBookCount(0)
      return true
    }
    try {
      const [report, creds] = await Promise.all([
        serverApi.listServersReport(),
        serverApi.listPasswordBook(),
      ])
      setSidebarServers(report.servers)
      setServerIssues(report.issues)
      setServerLoadError('')
      setPasswordBookCount(creds.length)
      return true
    } catch (err) {
      setServerLoadError(explain(err))
      return false
    }
  }

  const refreshServerSidebarRef = useRef(refreshServerSidebar)
  refreshServerSidebarRef.current = refreshServerSidebar

  function openServerHub(tab: ServerHubTab, action: { type: 'new' } | { type: 'edit'; serverId: string } | null = null) {
    setFocusMode(false)
    setKbPanelOpen(false)
    if (action?.type === 'new') setServersTreeOpen(true)
    if (session.current?.path.startsWith('@servers/') && session.current.dirty) {
      void flushAll().catch(error => setError(explain(error)))
    }
    selectServerHubTab(tab)
    setServerHubAction(action)
  }

  useEffect(() => {
    if (!desktop) return
    void refreshKnowledgeBases()
  }, [root, kbPanelOpen])

  useEffect(() => {
    if (!desktop) {
      setSidebarServers([])
      setServerIssues([])
      setServerLoadError('')
      setPasswordBookCount(0)
      return
    }
    let active = true
    void Promise.all([
      serverApi.listServersReport(),
      serverApi.listPasswordBook(),
    ]).then(([report, creds]) => {
      if (!active) return
      setSidebarServers(report.servers)
      setServerIssues(report.issues)
      setServerLoadError('')
      setPasswordBookCount(creds.length)
    }).catch(err => {
      if (!active) return
      setServerLoadError(explain(err))
    })
    return () => { active = false }
  }, [serverHubTab])

  useEffect(() => {
    if (!desktop) return
    const onWindowFocus = () => {
      void refreshServerSidebarRef.current()
    }
    window.addEventListener('focus', onWindowFocus)
    return () => window.removeEventListener('focus', onWindowFocus)
  }, [])

  async function toggleKbNode(kb: KnowledgeBaseInfo) {
    const isCurrentlyExpanded = expandedKbs.has(kb.id)
    setExpandedKbs(prev => {
      const next = new Set(prev)
      if (next.has(kb.id)) next.delete(kb.id)
      else next.add(kb.id)
      return next
    })
    if (!isCurrentlyExpanded && !kb.isActive && kb.exists && !kbEntriesMap[kb.path]) {
      const list = await kbApi.listEntries(kb.path).catch(() => [] as Entry[])
      setKbEntriesMap(prev => ({ ...prev, [kb.path]: list }))
    }
  }

  async function openEntryFromKb(kb: KnowledgeBaseInfo, filePath: string) {
    if (kb.path === root) {
      open(filePath)
      return
    }
    await run(async () => {
      await flushAll()
      const switched = await api.switchLibrary(kb.path)
      setModal(null)
      setMenu(null)
      setKbPanelOpen(false)
      setServerHubTab(null)
      showDocument(null)
      setRoot(switched)
      setSelected(null)
      updateSearch('')
      setExpanded(new Set())
      setSideMode('tree')
      setSideVisible(true)
      setTrash([])
      setVersions([])
      const [list, recentsList] = await Promise.all([refresh(), api.recentLibraries().catch(() => [] as string[])])
      setRecentLibraries(recentsList)
      await load(filePath, true)
      reveal(filePath)
      setExpandedKbs(prev => new Set([...prev, kb.id]))
      showToast(`已切换到「${kb.name}」`)
      void list
    }, true)
  }

  function renderExternalKbTree(kb: KnowledgeBaseInfo, list: Entry[], depth = 1) {
    return list.map(entry => {
      const key = `${kb.path}::${entry.path}`
      const isOpenDir = entry.kind === 'folder' && kbExpandedDirs.has(key)
      return (
        <div key={key}>
          <div className="tree-row" style={{ paddingLeft: 18 + depth * 14 }}>
            {entry.kind === 'folder' ? (
              <button
                type="button"
                className="tree-label"
                onClick={() => setKbExpandedDirs(prev => {
                  const next = new Set(prev)
                  if (next.has(key)) next.delete(key)
                  else next.add(key)
                  return next
                })}
              >
                <ChevronRight size={13} className="chevron-icon" data-open={isOpenDir ? 'true' : undefined} />
                <KindIcon kind="folder" size={14} />
                <span>{entry.name}</span>
              </button>
            ) : (
              <button
                type="button"
                className="tree-label"
                title={`${kb.name}/${entry.path}`}
                onClick={() => void openEntryFromKb(kb, entry.path)}
              >
                <KindIcon kind={entry.kind} size={14} />
                <span>{displayName(entry.name)}</span>
              </button>
            )}
          </div>
          {isOpenDir && entry.children.length > 0 && (
            <div className="tree-children">{renderExternalKbTree(kb, entry.children, depth + 1)}</div>
          )}
        </div>
      )
    })
  }

  function open(path: string, revealResult = false, location?: SearchTarget, recordNav = true) {
    if (working.current) return
    function finishOpen() {
      if (location) setTarget(location)
      setModal(null)
      setServerHubTab(null)
      setKbPanelOpen(false)
      if (revealResult) {
        updateSearch('')
        setSideMode('tree')
      }
    }
    if (path === session.current?.path) {
      setSelected({ path, name: nameOf(path), kind: documentKind(path), children: [] })
      reveal(path)
      finishOpen()
      focusEditor()
      return
    }
    void run(async () => {
      await flush()
      await load(path, recordNav)
      finishOpen()
    }, true)
  }

  function navigateHistory(delta: -1 | 1) {
    const targetIndex = navIndex + delta
    if (targetIndex < 0 || targetIndex >= navHistory.length || working.current) return
    const nextPath = navHistory[targetIndex]
    if (!nextPath) return
    navLock.current = true
    setNavIndex(targetIndex)
    void run(async () => {
      try {
        await flush()
        await load(nextPath, false)
      } finally {
        navLock.current = false
      }
    }, true)
  }

  function applyTabClose(remaining: string[], fallbackPath?: string) {
    if (working.current) return
    const activePath = session.current?.path
    if (!activePath || remaining.includes(activePath)) {
      setOpenTabs(remaining)
      return
    }
    void run(async () => {
      await flush()
      setOpenTabs(remaining)
      if (fallbackPath) {
        await load(fallbackPath)
      } else {
        showDocument(null)
        setSelected(null)
        if (!root && desktop) selectServerHubTab(lastServerTabRef.current)
      }
    }, true)
  }

  function closeTab(path: string) {
    const idx = openTabs.indexOf(path)
    if (idx < 0) return
    const remaining = openTabs.filter(item => item !== path)
    applyTabClose(remaining, remaining[Math.min(idx, remaining.length - 1)])
  }

  function closeOtherTabs(path: string) {
    if (!openTabs.includes(path)) return
    applyTabClose([path], path)
  }

  function closeTabsToRight(path: string) {
    const idx = openTabs.indexOf(path)
    if (idx < 0 || idx === openTabs.length - 1) return
    applyTabClose(openTabs.slice(0, idx + 1), path)
  }

  function closeAllTabs() {
    if (openTabs.length === 0) return
    applyTabClose([])
  }

  function togglePin(path: string) {
    const already = pinned.includes(path)
    setPinned(items => togglePinnedFile(items, path))
    showToast(already ? '已取消收藏' : '已添加到收藏夹')
  }

  function toggleWorkspaceMenu() {
    if (!sideVisible) setSideVisible(true)
    setMenu(current => {
      if (current?.type === 'workspace') return null
      return { type: 'workspace', anchor: 'sidebar' }
    })
    void api.recentLibraries().then(setRecentLibraries).catch(error => setError(explain(error)))
  }

  function togglePinnedWorkspacePath(path: string) {
    setPinnedWorkspaces(current => {
      const next = current.includes(path) ? current.filter(item => item !== path) : [path, ...current]
      savePinnedWorkspaces(next)
      return next
    })
  }

  async function removeRecentWorkspace(path: string) {
    try {
      const updated = await api.removeRecentLibrary(path)
      setRecentLibraries(updated)
      setPinnedWorkspaces(current => {
        const next = current.filter(item => item !== path)
        savePinnedWorkspaces(next)
        return next
      })
    } catch (error) {
      setError(explain(error))
    }
  }

  async function revealCurrentWorkspace() {
    setMenu(null)
    try {
      await api.revealLibrary()
    } catch (error) {
      setError(explain(error))
    }
  }

  async function pickLibrary(recent?: string) {
    await run(async () => {
      if (!desktop) throw new Error('请在 ZLoft 桌面窗口中选择本地文件夹。')
      await flushAll()
      const path = recent ? await api.switchLibrary(recent) : await api.select()
      if (!path) return
      setModal(null)
      setMenu(null)
      if (path === root) return
      selectServerHubTab(null)
      setServerHubAction(null)
      showDocument(null)
      setRoot(path)
      setSelected(null)
      updateSearch('')
      setEntries([])
      setExpanded(new Set())
      setSideMode('tree')
      setSideVisible(true)
      setTrash([])
      setVersions([])
      const [list, recentsList] = await Promise.all([refresh(), api.recentLibraries().catch(() => [] as string[])])
      setRecentLibraries(recentsList)
      await restoreLibraryWorkspace(path, list)
      showToast(`已切换到「${nameOf(path) || path}」`)
    }, true)
  }

  const flushRef = useRef(flushAll)
  flushRef.current = flushAll

  useEffect(() => {
    if (!desktop) return
    let disposed = false
    let unlisten: (() => void) | undefined
    const currentWindow = getCurrentWindow()
    void currentWindow.onCloseRequested(async event => {
      event.preventDefault()
      if (working.current || operationPending.current) {
        setError('正在保存或上传附件，请稍后关闭窗口。')
        return
      }
      working.current = true
      const unlock = lockEditor()
      try {
        await flushRef.current()
        await currentWindow.destroy()
      } catch (error) { setError(explain(error)) }
      finally { unlock(); working.current = false }
    }).then(stop => { if (disposed) stop(); else unlisten = stop })
      .catch(error => setError(explain(error)))
    return () => { disposed = true; unlisten?.() }
  }, [])

  function prompt(next: Modal, value = '') {
    setMenu(null)
    setInput(value)
    setTrashConfirmed(false)
    if (next.type === 'create') setNewFormat(next.kind === 'sheet' ? 'xlsx' : 'txt')
    if (next.type !== 'reload' && status !== 'error') setError('')
    setModal(next)
  }

  function changeFocusMode(enabled: boolean) {
    const active = session.current
    if (enabled && (!active || documentKind(active.path) === 'file')) return
    setFocusMode(enabled)
    setMenu(null)
    focusEditor()
  }

  const hotkeys = useRef<(event: KeyboardEvent) => void>(() => {})
  hotkeys.current = event => {
    if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
    if (modal || window.document.querySelector('dialog[open]')) return
    if (event.key === 'Escape' && menu) { setMenu(null); return }
    if (event.key === 'Escape' && focusMode) {
      event.preventDefault()
      changeFocusMode(false)
      return
    }
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return
    const step = zoomKey(event)
    const active = session.current
    if (step !== undefined && active) {
      const kind = documentKind(active.path)
      if (kind !== 'file') {
        event.preventDefault()
        if (kind === 'pdf' || kind === 'image') mediaView.zoomBy(step)
        else setTextZoom(value => stepZoom(value, step, textZoomLimits))
        return
      }
    }
    const key = event.key.toLowerCase()
    if (key === 'n' && !event.shiftKey && root) {
      event.preventDefault()
      prompt({ type: 'create', kind: 'note' })
    } else if (key === 'n' && event.shiftKey && root) {
      event.preventDefault()
      create('note')
    } else if (key === 'j' && event.shiftKey && active && documentKind(active.path) !== 'file') {
      event.preventDefault()
      changeFocusMode(!focusMode)
    } else if (key === 'f' && event.shiftKey && root) {
      event.preventDefault()
      setFocusMode(false)
      setSideVisible(true)
      requestAnimationFrame(() => { searchInput.current?.focus(); searchInput.current?.select() })
    } else if (key === 'o' && !event.shiftKey) {
      event.preventDefault()
      if (root) toggleWorkspaceMenu()
      else if (desktop) void pickLibrary()
    } else if ((key === 'o' && event.shiftKey) || (key === 'p' && !event.shiftKey)) {
      event.preventDefault()
      prompt({ type: 'quick', initialQuery: root ? '' : '>' })
    } else if (key === 'p' && event.shiftKey) {
      event.preventDefault()
      prompt({ type: 'quick', initialQuery: '>' })
    } else if (key === 'w' && !event.shiftKey && active) {
      event.preventDefault()
      closeTab(active.path)
    } else if (event.key === '[' && !event.shiftKey) {
      event.preventDefault()
      navigateHistory(-1)
    } else if (event.key === ']' && !event.shiftKey) {
      event.preventDefault()
      navigateHistory(1)
    } else if (key === 's' && !event.shiftKey && active) {
      event.preventDefault()
      if (commitSheetField()) focusEditor()
      void flushAll().then(() => { setError(''); showToast('已保存') }).catch(error => setError(explain(error)))
    } else if (key === 'l' && event.shiftKey) {
      event.preventDefault()
      if (focusMode) {
        setFocusMode(false)
        setSideVisible(true)
      } else setSideVisible(visible => !visible)
    }
  }
  useEffect(() => {
    const handle = (event: KeyboardEvent) => hotkeys.current(event)
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [])

  function destination() {
    if (!selected) return ''
    return selected.kind === 'folder' ? selected.path : parentOf(selected.path)
  }

  function create(kind: NewEntryKind, name?: string, explicitFormat?: NewFileFormat, parentOverride?: string) {
    if (name !== undefined && !name.trim()) return
    void run(async () => {
      await flush()
      const parent = parentOverride ?? destination()
      const format: NewEntryKind | NewFileFormat = kind === 'folder'
        ? 'folder'
        : (explicitFormat ?? (name === undefined ? 'txt' : newFormat))
      const bytes = format === 'xlsx' ? await (await import('./workbook')).createWorkbook() : undefined
      const path = name === undefined
        ? await api.createUntitled(parent, format === 'folder' ? 'txt' : format, bytes)
        : await api.create(parent, name, format, bytes)
      await refresh()
      reveal(path)
      updateSearch('')
      setSideVisible(true)
      setSideMode('tree')
      if (kind === 'folder') {
        setSelected({ path, kind, name: nameOf(path), children: [] })
        setExpanded(current => new Set([...current, path]))
        showToast(`已新建文件夹「${nameOf(path)}」`)
      } else {
        await load(path)
      }
      setModal(null)
    }, true)
  }

  function renameCurrent() {
    const path = session.current?.path
    if (path) prompt({ type: 'rename', entry: { path, name: nameOf(path), kind: documentKind(path), children: [] } }, displayName(path))
  }

  function rename(event: FormEvent, entry: Entry) {
    event.preventDefault()
    if (!input.trim()) return
    void run(async () => {
      await flushAll()
      const target = await api.rename(entry.path, input)
      const old = session.current
      const oldSplit = splitSession.current
      setOpenTabs(tabs => tabs.map(path => remapPath(path, entry.path, target)))
      setRecents(items => items.map(item => ({ ...item, path: remapPath(item.path, entry.path, target) })))
      setPinned(items => items.map(path => remapPath(path, entry.path, target)))
      setNavHistory(items => items.map(path => remapPath(path, entry.path, target)))
      if (old && isInside(old.path, entry.path)) {
        if (root) await refresh()
        await load(target + old.path.slice(entry.path.length), false)
      } else {
        if (selected && isInside(selected.path, entry.path)) {
          const path = target + selected.path.slice(entry.path.length)
          setSelected({ ...selected, path, name: nameOf(path), kind: selected.kind === 'folder' ? 'folder' : documentKind(path) })
        }
        if (root) await refresh()
      }
      if (entry.path.startsWith('@servers/') || target.startsWith('@servers/')) {
        await refreshServerSidebar()
      }
      if (oldSplit && isInside(oldSplit.path, entry.path)) {
        const { doc } = await readSession(target + oldSplit.path.slice(entry.path.length))
        showSplitDocument(doc)
      }
      setExpanded(paths => new Set([...paths].map(path => isInside(path, entry.path) ? target + path.slice(entry.path.length) : path)))
      setModal(null)
      showToast(`已重命名为「${nameOf(target)}」`)
    }, true)
  }

  function move(event: DragEvent, parent: string) {
    if (!dragged) return
    event.preventDefault()
    event.stopPropagation()
    const source = dragged
    setDragged('')
    setDrop(null)
    if (parentOf(source) === parent) return
    void run(async () => {
      await flushAll()
      const path = await api.move(source, parent)
      setOpenTabs(tabs => tabs.map(item => remapPath(item, source, path)))
      setRecents(items => items.map(item => ({ ...item, path: remapPath(item.path, source, path) })))
      setPinned(items => items.map(item => remapPath(item, source, path)))
      setNavHistory(items => items.map(item => remapPath(item, source, path)))
      await refresh()
      if (session.current?.path === source) await load(path, false)
      if (splitSession.current?.path === source) {
        const { doc } = await readSession(path)
        showSplitDocument(doc)
      }
      reveal(path)
      showToast(`已移动到「${parent || nameOf(root ?? '')}」`)
    }, true)
  }

  function moveToTrash(entry: Entry) {
    void run(async () => {
      await flushAll()
      await api.trash(entry.path)
      const remainingTabs = openTabs.filter(path => !isInside(path, entry.path))
      setOpenTabs(remainingTabs)
      setRecents(items => items.filter(item => !isInside(item.path, entry.path)))
      setPinned(items => items.filter(path => !isInside(path, entry.path)))
      setNavHistory(items => items.filter(path => !isInside(path, entry.path)))
      if (splitSession.current && isInside(splitSession.current.path, entry.path)) clearSplitState()
      if (session.current && isInside(session.current.path, entry.path)) {
        if (remainingTabs.length > 0) await load(remainingTabs[remainingTabs.length - 1], false)
        else {
          showDocument(null)
          if (!root && desktop) selectServerHubTab(lastServerTabRef.current)
        }
      }
      if (selected && isInside(selected.path, entry.path)) setSelected(null)
      if (root) await refresh()
      if (entry.path.startsWith('@servers/')) await refreshServerSidebar()
      setModal(null)
      if (root && !entry.path.startsWith('@servers/')) {
        showToast(`已移到回收站「${entry.name}」`, '撤销', () => {
          void run(async () => {
            const items = await api.listTrash()
            const match = items.find(item => item.path === entry.path) ?? items[0]
            if (!match) return
            const restored = await api.restoreTrash(match.id)
            await refresh()
            reveal(restored)
            if (entry.kind !== 'folder') await load(restored)
            showToast(`已恢复「${nameOf(restored)}」`)
          }, true)
        })
      } else {
        showToast(`已移到回收站「${entry.name}」`)
      }
    }, true)
  }

  function showTrash() {
    void run(async () => {
      setTrash(await api.listTrash())
      prompt({ type: 'recycle' })
    })
  }

  function showHistory() {
    void run(async () => {
      if (!session.current) return
      await flush()
      setVersions(await api.history(session.current.path))
      prompt({ type: 'history' })
    }, true)
  }

  function toggleFolder(entry: Entry) {
    setSelected(entry)
    setExpanded(paths => {
      const next = new Set(paths)
      if (next.has(entry.path)) next.delete(entry.path)
      else next.add(entry.path)
      return next
    })
  }

  function selectBreadcrumbFolder(folderPath: string) {
    setSideVisible(true)
    setSideMode('tree')
    updateSearch('')
    setSelected({ path: folderPath, name: nameOf(folderPath), kind: 'folder', children: [] })
    reveal(folderPath)
    setExpanded(prev => new Set([...prev, folderPath]))
  }

  function revealActiveInTree() {
    if (!document) return
    setSideVisible(true)
    setSideMode('tree')
    updateSearch('')
    reveal(document.path)
    setSelected({ path: document.path, name: nameOf(document.path), kind: documentKind(document.path), children: [] })
  }

  function openEntryContextMenu(event: ReactMouseEvent, entry: Entry) {
    event.preventDefault()
    event.stopPropagation()
    const resolved = findEntry(entries, entry.path) ?? entry
    setSelected(resolved)
    const estimatedHeight = resolved.kind === 'folder' ? 320 : 440
    setMenu({ type: 'entry', entry: resolved, ...contextMenuLayout(event.clientX, event.clientY, 212, estimatedHeight) })
  }

  function openRootContextMenu(event: ReactMouseEvent) {
    event.preventDefault()
    event.stopPropagation()
    setSelected(null)
    setMenu({ type: 'root', ...contextMenuLayout(event.clientX, event.clientY, 216, 290) })
  }

  function copyAbsolutePath(path: string, directoryOnly = false) {
    setMenu(null)
    void run(async () => {
      await api.copyPath(path, directoryOnly)
      showToast(directoryOnly ? '已复制目录绝对路径' : '已复制绝对路径')
    })
  }

  function tree(items: Entry[], level = 0) {
    return items.map(entry => {
      const folder = entry.kind === 'folder'
      const openFolder = expanded.has(entry.path)
      return (
        <div key={entry.path} role="none">
          <div
            className={'tree-row' + (selected?.path === entry.path ? ' is-selected' : '') + (document?.path === entry.path ? ' is-open' : '') + (drop === entry.path ? ' is-drop' : '') + (dragged === entry.path ? ' is-dragging' : '')}
            style={{ paddingLeft: 6 + level * 15 }}
            onContextMenu={event => openEntryContextMenu(event, entry)}
            onDragOver={event => {
              if (!folder || !dragged) return
              event.preventDefault()
              event.stopPropagation()
              setDrop(entry.path)
            }}
            onDragLeave={event => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDrop(null)
            }}
            onDrop={event => { if (folder) move(event, entry.path) }}
          >
            <button
              className="tree-label"
              type="button"
              title={entry.path}
              aria-expanded={folder ? openFolder : undefined}
              draggable={!folder}
              onDragStart={event => {
                setDragged(entry.path)
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', entry.path)
              }}
              onDragEnd={() => { setDragged(''); setDrop(null) }}
              aria-current={!folder && document?.path === entry.path ? 'page' : undefined}
              onClick={() => folder ? toggleFolder(entry) : open(entry.path)}
            >
              <span className="tree-caret">{folder && <ChevronRight size={13} className="chevron-icon" data-open={openFolder ? 'true' : undefined} />}</span>
              <KindIcon kind={entry.kind} size={15} />
              <span>{folder ? entry.name : displayName(entry.name)}</span>
            </button>
            <button
              className="icon-button row-menu"
              aria-label={`${entry.name}的操作`}
              onClick={event => {
                event.stopPropagation()
                setSelected(entry)
                if (menu?.type === 'entry' && menu.entry.path === entry.path) {
                  setMenu(null)
                  return
                }
                const rect = event.currentTarget.getBoundingClientRect()
                const estimatedHeight = folder ? 320 : 440
                setMenu({ type: 'entry', entry, ...contextMenuLayout(rect.right, rect.bottom + 4, 212, estimatedHeight) })
              }}
            ><MoreHorizontal size={15} /></button>
          </div>
          {folder && openFolder && <div className="tree-children">{tree(entry.children, level + 1)}</div>}
        </div>
      )
    })
  }

  const openKind = document && documentKind(document.path)
  const editableOpen = openKind === 'note' || openKind === 'text' || openKind === 'sheet'
  const pathParts = document?.path.split('/') ?? []
  const sameSplitFile = !!splitDocument && splitDocument.path === document?.path
  const effectiveSplitReadOnly = !splitDocument
    ? 'none'
    : sameSplitFile && splitReadOnly === 'none'
    ? 'right'
    : splitReadOnly
  const leftReadOnly = effectiveSplitReadOnly === 'left'
  const rightReadOnly = effectiveSplitReadOnly === 'right'

  function renderDocumentView(
    doc: DocumentSession,
    keyId: number,
    onStage: (write: () => Uint8Array | Promise<Uint8Array>, xlsxDraft?: () => Promise<Uint8Array>) => void,
    options?: {
      readOnly?: boolean
      target?: SearchTarget
      onOutline?: (headings: Heading[]) => void
      onPending?: (pending: boolean) => void
    },
  ) {
    const kind = documentKind(doc.path)
    return (
      <Suspense fallback={<div className="center-state">正在打开文件…</div>}>
        {kind === 'text'
          ? <TextEditor key={keyId} textWrap={textWrap} scale={scale} readOnly={options?.readOnly} target={options?.target} path={doc.path} text={doc.text ?? ''} onError={error => setError(explain(error))} onChange={write => onStage(write)} />
          : kind === 'note'
          ? <NoteEditor key={keyId} textWrap={textWrap} scale={scale} readOnly={options?.readOnly} target={options?.target} path={doc.path} bytes={doc.bytes} onChange={write => onStage(write)} onOutline={options?.onOutline ?? (() => {})}
              workbooks={documents.filter(entry => entry.kind === 'sheet')}
              onError={error => setError(explain(error))} onOpen={open}
              onAttachment={pending => options?.onPending?.(pending)} />
          : kind === 'sheet'
          ? <SheetEditor key={keyId} scale={scale} readOnly={options?.readOnly} target={options?.target} path={doc.path} bytes={doc.bytes} text={doc.text}
              onChange={(write, draft) => onStage(write, draft)}
              onPending={pending => options?.onPending?.(pending)} onError={error => setError(explain(error))} />
          : <FilePreview key={keyId} textWrap={textWrap} mediaView={mediaView} target={options?.target} path={doc.path} bytes={doc.bytes} onError={error => setError(explain(error))} />}
      </Suspense>
    )
  }
  const highlightedSearch = hits[Math.min(searchIndex, hits.length - 1)]
  const focusResult = (id: string) => window.document.getElementById(id)?.scrollIntoView({ block: 'nearest' })
  const closeModal = () => {
    if (working.current) return
    setModal(null)
    if (status !== 'error') setError('')
  }
  const openGitHubRepo = () => {
    if (desktop) {
      void api.openExternal(ZLOFT_GITHUB_URL).catch(err => setError(explain(err)))
    } else {
      window.open(ZLOFT_GITHUB_URL, '_blank', 'noopener,noreferrer')
    }
  }
  const statusText = { saved: '已保存', waiting: '待保存', saving: '保存中…', error: '保存失败' }[status]
  const isCurrentPinned = !!document && pinned.includes(document.path)
  const validPinned = pinned.filter(path => documentSet.has(path))
  const validRecents = recents.filter(item => documentSet.has(item.path))

  const paletteCommands: PaletteCommand[] = useMemo(() => [
    { id: 'quick-note', label: '一键新建未命名笔记 (.txt)', detail: '立即在当前目录创建默认纯文本笔记', shortcut: shortcut('⌘⇧N'), icon: <Sparkles size={15} />, disabled: !root, run: () => create('note', undefined, 'txt') },
    { id: 'quick-md', label: '一键新建 Markdown 笔记 (.md)', detail: '立即在当前目录创建未命名 Markdown', icon: <FileText size={15} />, disabled: !root, run: () => create('note', undefined, 'md') },
    { id: 'new-file', label: '新建笔记（自选格式）', detail: '默认 .txt，可选 Markdown、Excel 与代码', shortcut: shortcut('⌘N'), icon: <FilePlus2 size={15} />, disabled: !root, run: () => prompt({ type: 'create', kind: 'note' }) },
    { id: 'new-sheet', label: '新建 Excel 表格', detail: '创建 .xlsx 电子表格', icon: <FileSpreadsheet size={15} />, disabled: !root, run: () => prompt({ type: 'create', kind: 'sheet' }) },
    { id: 'new-folder', label: '新建文件夹', detail: '在当前目录创建子目录', icon: <FolderPlus size={15} />, disabled: !root, run: () => prompt({ type: 'create', kind: 'folder' }) },
    { id: 'search', label: '全文搜索笔记库', detail: '搜索文件名、正文、表格与 PDF', shortcut: shortcut('⌘⇧F'), icon: <Search size={15} />, disabled: !root, run: () => { setFocusMode(false); setSideVisible(true); requestAnimationFrame(() => { searchInput.current?.focus(); searchInput.current?.select() }) } },
    { id: 'focus', label: focusMode ? '退出专注模式' : '进入专注模式', detail: '隐藏界面干扰，沉浸写作', shortcut: shortcut('⌘⇧J'), icon: focusMode ? <Minimize2 size={15} /> : <Maximize2 size={15} />, disabled: !document || openKind === 'file', run: () => changeFocusMode(!focusMode) },
    { id: 'sidebar', label: sideVisible ? '隐藏侧边栏' : '显示侧边栏', shortcut: shortcut('⌘⇧L'), icon: <PanelLeft size={15} />, run: () => setSideVisible(v => !v) },
    { id: 'pin', label: isCurrentPinned ? '取消收藏当前文件' : '收藏当前文件', icon: <Star size={15} />, disabled: !document || !root || document.path.startsWith('@servers/'), run: () => { if (document) togglePin(document.path) } },
    { id: 'wrap', label: wrap ? '关闭自动换行' : '开启自动换行', icon: <WrapText size={15} />, run: () => setWrap(v => !v) },
    { id: 'zoom-reset', label: '恢复默认显示比例 (100%)', shortcut: shortcut('⌘0'), icon: <Maximize2 size={15} />, run: () => { setTextZoom(100); setMediaZoom(100) } },
    { id: 'theme-toggle', label: theme === 'obsidian' ? '切换为云白主题' : '切换为深空主题', detail: `当前：${themes[theme]}`, icon: theme === 'obsidian' ? <Sun size={15} /> : <Moon size={15} />, run: () => setTheme(current => current === 'obsidian' ? 'cloud' : 'obsidian') },
    { id: 'theme', label: '外观与季节氛围设置', detail: `当前：${themes[theme]} · ${seasons[season]}`, icon: <Palette size={15} />, run: () => prompt({ type: 'theme' }) },
    { id: 'history', label: '查看当前文件历史版本', icon: <History size={15} />, disabled: !editableOpen, run: () => showHistory() },
    { id: 'libraries', label: root ? '切换工作区' : '选择笔记库文件夹', detail: root ?? '打开本地文件夹作为知识库', shortcut: shortcut('⌘O'), icon: <Folders size={15} />, disabled: !desktop, run: () => { if (root) toggleWorkspaceMenu(); else void pickLibrary() } },
    { id: 'knowledge-bases', label: '配置知识库', detail: '管理多个知识库目录、ID 与 Git 状态', icon: <Database size={15} />, disabled: !desktop, run: () => { setFocusMode(false); selectServerHubTab(null); setKbPanelOpen(true) } },
    { id: 'server-hub', label: '打开服务器工作台', detail: `独立管理全局服务器清单（${isWindows ? '%USERPROFILE%\\.zloft\\servers' : '~/.zloft/servers'}）与连接测试`, icon: <Server size={15} />, disabled: !desktop, run: () => { setFocusMode(false); setKbPanelOpen(false); selectServerHubTab('servers') } },
    { id: 'password-book', label: '打开本地密码簿', detail: `独立管理本机服务器账号密码（${isWindows ? '%USERPROFILE%\\.zloft\\password-book.local.json' : '~/.zloft/password-book.local.json'}）`, icon: <KeyRound size={15} />, disabled: !desktop, run: () => { setFocusMode(false); setKbPanelOpen(false); selectServerHubTab('passwords') } },
    { id: 'agent-setup', label: '接入 AI 助手（Codex / Antigravity / WorkBuddy）', detail: '自检 Node.js 与内置 SSH MCP，一键安全写入桌面端配置与通用技能', icon: <Bot size={15} />, disabled: !desktop, run: () => { setFocusMode(false); setAgentSetupOpen(true) } },
    { id: 'uninstall-zloft', label: '卸载 ZLoft…', detail: '预览并干净清理应用本体、缓存与 AI 客户端 MCP / 安检 Hook（不删笔记库）', icon: <Trash2 size={15} />, disabled: !desktop, run: () => { setFocusMode(false); setUninstallOpen(true) } },
    { id: 'trash', label: '打开回收站', icon: <Trash2 size={15} />, disabled: !root, run: () => showTrash() },
    { id: 'shortcuts', label: '查看所有快捷键', icon: <Keyboard size={15} />, run: () => prompt({ type: 'shortcuts' }) },
    { id: 'github', label: '打开 ZLoft GitHub 仓库', detail: ZLOFT_GITHUB_URL, icon: <CircleHelp size={15} />, run: openGitHubRepo },
  ], [focusMode, document, openKind, sideVisible, isCurrentPinned, wrap, theme, season, editableOpen, root])

  const visibleKnowledgeBases = useMemo(() => knowledgeBases.filter(kb => !kb.hidden), [knowledgeBases])
  const sidebarKnowledgeBases = useMemo(() => {
    if (knowledgeBases.length > 0) return visibleKnowledgeBases
    if (!root) return []
    return [{
      id: nameOf(root) || 'kb',
      name: nameOf(root) || '默认知识库',
      path: root,
      hidden: false,
      exists: true,
      hasGit: false,
      githubInitialized: false,
      gitBranch: null,
      githubRepo: null,
      hasRemoteTracking: false,
      statusKind: 'warn' as const,
      statusText: '',
      isActive: true,
    }]
  }, [knowledgeBases, visibleKnowledgeBases, root])

  const knowledgeBaseSidebarSection = (
    <div className={root ? undefined : 'workspace-sibling-group'}>
      <div className={`root-row${kbPanelOpen ? ' is-active-root' : ''}`}>
        <button
          type="button"
          className="root-caret icon-button"
          aria-label={libraryTreeOpen ? '折叠知识库' : '展开知识库'}
          onClick={() => setLibraryTreeOpen(v => !v)}
        >
          <ChevronRight size={13} className="chevron-icon" data-open={libraryTreeOpen ? 'true' : undefined} />
        </button>
        <button
          type="button"
          className={kbPanelOpen || (root && !selected && !serverHubTab) ? 'root-label current' : 'root-label'}
          title="点击打开知识库配置管理"
          onClick={() => { setFocusMode(false); selectServerHubTab(null); setKbPanelOpen(true) }}
        >
          <BookOpen size={14} />
          <span>知识库</span>
          {visibleKnowledgeBases.length > 0 && (
            <span
              className="root-badge"
              title={
                knowledgeBases.some(kb => kb.hidden)
                  ? `显示 ${visibleKnowledgeBases.length} 个，已隐藏 ${knowledgeBases.filter(kb => kb.hidden).length} 个`
                  : undefined
              }
            >
              {visibleKnowledgeBases.length}
            </span>
          )}
        </button>
        <div className="root-actions">
          <button
            type="button"
            className="icon-button"
            title="添加知识库"
            aria-label="添加知识库"
            onClick={() => { setFocusMode(false); selectServerHubTab(null); setKbPanelOpen(true); setKbPanelAction('new') }}
          >
            <Plus size={13} />
          </button>
          <button
            type="button"
            className="icon-button"
            title="知识库配置"
            aria-label="知识库配置"
            onClick={() => { setFocusMode(false); selectServerHubTab(null); setKbPanelOpen(true) }}
          >
            <Settings2 size={13} />
          </button>
          <button
            type="button"
            className="icon-button"
            title="刷新全部知识库"
            aria-label="刷新全部知识库"
            onClick={() => {
              triggerKbRefreshSpin()
              void run(async () => {
                setKbEntriesMap({})
                await Promise.all([root ? refresh() : Promise.resolve([]), refreshKnowledgeBases()])
                showToast('知识库目录已刷新')
              })
            }}
          >
            <RefreshCw size={13} className={kbRefreshSpin ? 'motion-spin-once' : undefined} />
          </button>
        </div>
      </div>
      {libraryTreeOpen && (
        <div className="kb-tree-list">
          {knowledgeBases.length > 0 && knowledgeBases.every(kb => kb.hidden) ? (
            <button
              type="button"
              className="sh-tree-empty-btn"
              onClick={() => { setFocusMode(false); selectServerHubTab(null); setKbPanelOpen(true) }}
            >
              所有知识库已隐藏，点击配置恢复显示…
            </button>
          ) : sidebarKnowledgeBases.length === 0 ? (
            <button
              type="button"
              className="sh-tree-empty-btn"
              disabled={busy}
              onClick={() => void pickLibrary()}
            >
              <FolderOpen size={12} /> 选择知识库文件夹…
            </button>
          ) : sidebarKnowledgeBases.map(kb => {
            const isKbExpanded = expandedKbs.has(kb.id)
            const isCurrent = kb.path === root
            return (
              <div key={kb.id} className="kb-node-group">
                <div
                  className={`kb-node-row${isCurrent && drop === '' ? ' is-drop' : ''}${isCurrent && !selected && !serverHubTab && !kbPanelOpen ? ' is-active-kb' : ''}`}
                  onContextMenu={isCurrent ? openRootContextMenu : event => event.stopPropagation()}
                  onDragOver={event => {
                    if (isCurrent && dragged) { event.preventDefault(); setDrop('') }
                  }}
                  onDragLeave={event => {
                    if (isCurrent && (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))) setDrop(null)
                  }}
                  onDrop={event => { if (isCurrent) move(event, '') }}
                >
                  <button
                    type="button"
                    className="root-caret icon-button"
                    aria-label={isKbExpanded ? `折叠 ${kb.name}` : `展开 ${kb.name}`}
                    onClick={() => void toggleKbNode(kb)}
                  >
                    <ChevronRight size={13} className="chevron-icon" data-open={isKbExpanded ? 'true' : undefined} />
                  </button>
                  <button
                    type="button"
                    className="kb-node-label"
                    title={`${kb.name}[${kb.id}]  ${kb.path}${kb.statusText ? ` · ${kb.statusText}` : ''}`}
                    onClick={() => {
                      if (isCurrent) {
                        setSelected(null)
                        setMenu(null)
                        void toggleKbNode(kb)
                      } else if (kb.exists) {
                        void pickLibrary(kb.path).then(() => {
                          setExpandedKbs(prev => new Set([...prev, kb.id]))
                        })
                      }
                    }}
                  >
                    <Database size={14} className="kb-node-icon" />
                    <span className="kb-node-title">
                      <strong>{kb.name}</strong>
                      <span className="kb-node-id">[{kb.id}]</span>
                    </span>
                    <span className="kb-node-path">{kb.path}</span>
                  </button>
                  {isCurrent && (
                    <div className="root-actions">
                      {document && <button className="icon-button" title="定位当前文件" aria-label="定位当前文件" onClick={() => { setLibraryTreeOpen(true); setExpandedKbs(prev => new Set([...prev, kb.id])); revealActiveInTree() }}><Crosshair size={12} /></button>}
                      {expanded.size > 0 && <button className="icon-button" title="折叠全部文件夹" aria-label="折叠全部文件夹" onClick={() => setExpanded(new Set())}><FolderMinus size={12} /></button>}
                    </div>
                  )}
                </div>
                {isKbExpanded && (
                  <div className="tree kb-node-children">
                    {!kb.exists ? (
                      <p className="kb-node-empty">目录不存在：{kb.path}</p>
                    ) : isCurrent ? (
                      entries.length ? tree(entries) : <p className="kb-node-empty">此知识库暂无笔记，点右上角 + 开始写作</p>
                    ) : kbEntriesMap[kb.path] ? (
                      kbEntriesMap[kb.path].length ? renderExternalKbTree(kb, kbEntriesMap[kb.path]) : <p className="kb-node-empty">此知识库为空</p>
                    ) : (
                      <p className="kb-node-empty">正在读取目录…</p>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )

  const serverHubSidebarSection = desktop ? (
    <div className={`workspace-sibling-group${root ? '' : ' is-first'}`} onContextMenu={event => event.stopPropagation()}>
      <div className={`root-row${serverHubTab === 'servers' ? ' is-active-root' : ''}`}>
        <button
          type="button"
          className="root-caret icon-button"
          aria-label={serversTreeOpen ? '折叠服务器' : '展开服务器'}
          onClick={() => setServersTreeOpen(v => !v)}
        >
          <ChevronRight size={13} className="chevron-icon" data-open={serversTreeOpen ? 'true' : undefined} />
        </button>
        <button
          type="button"
          className={'root-label' + (serverHubTab === 'servers' ? ' current' : '')}
          title="打开服务器配置管理面板"
          onClick={() => openServerHub('servers')}
        >
          <Server size={14} />
          <span>服务器</span>
          {sidebarServers.length > 0 && <span className="root-badge">{sidebarServers.length}</span>}
          {(serverIssues.length > 0 || serverLoadError) && (
            <span
              className="root-badge root-badge-warn"
              title={serverLoadError || `发现 ${serverIssues.length} 个格式异常的服务器清单`}
            >
              !
            </span>
          )}
        </button>
        <div className="root-actions">
          <button
            type="button"
            className="icon-button"
            title="新增服务器"
            aria-label="新增服务器"
            onClick={() => openServerHub('servers', { type: 'new' })}
          >
            <Plus size={13} />
          </button>
          <button
            type="button"
            className="icon-button"
            title="刷新服务器列表"
            aria-label="刷新服务器列表"
            onClick={() => {
              triggerSrvRefreshSpin()
              void refreshServerSidebar().then(ok => {
                showToast(ok ? '服务器列表已刷新' : '刷新服务器列表失败，请检查告警提示')
              })
            }}
          >
            <RefreshCw size={13} className={srvRefreshSpin ? 'motion-spin-once' : undefined} />
          </button>
        </div>
      </div>

      {serversTreeOpen && (
        <div className="tree sh-tree-children">
          {serverLoadError && (
            <button
              type="button"
              className="sh-tree-error-btn"
              title={serverLoadError}
              onClick={() => void refreshServerSidebar()}
            >
              <AlertTriangle size={12} />
              <span>读取服务器失败（点击重试）</span>
            </button>
          )}
          {sidebarServers.length === 0 && serverIssues.length === 0 && !serverLoadError ? (
            <button
              type="button"
              className="sh-tree-empty-btn"
              onClick={() => openServerHub('servers', { type: 'new' })}
            >
              <Plus size={12} /> 添加第一台服务器…
            </button>
          ) : (
            <>
              {sidebarServers.map(item => (
                <div
                  key={item.id}
                  className={'tree-row sh-tree-row' + (!serverHubTab && !kbPanelOpen && document?.path === item.manifestPath ? ' is-open is-selected' : '')}
                  style={{ paddingLeft: 20 }}
                >
                  <button
                    type="button"
                    className="tree-label"
                    title={`${item.name} [${item.id}] · ${formatEnvLabel(item.env)} · ${item.username}@${item.host}:${item.port}${!item.hasCredential ? '（本机未配置密码）' : ''}`}
                    onClick={() => open(item.manifestPath)}
                  >
                    <span className={`sh-env-dot is-${envTone(item.env)}`} title={formatEnvLabel(item.env)} />
                    <span className="sh-tree-name">{item.name}</span>
                    {!item.hasCredential && <span className="sh-tree-warn" title="本机密码簿未配置密码">!</span>}
                  </button>
                  <button
                    type="button"
                    className="icon-button row-menu"
                    title="编辑服务器配置"
                    aria-label={`编辑 ${item.name}`}
                    onClick={() => openServerHub('servers', { type: 'edit', serverId: item.id })}
                  >
                    <Pencil size={12} />
                  </button>
                </div>
              ))}
              {serverIssues.map(issue => (
                <div
                  key={issue.manifestPath}
                  className={'tree-row sh-tree-row sh-tree-issue-row' + (!serverHubTab && !kbPanelOpen && document?.path === issue.manifestPath ? ' is-open is-selected' : '')}
                  style={{ paddingLeft: 20 }}
                >
                  <button
                    type="button"
                    className="tree-label"
                    title={`清单格式异常：${issue.reason}（点击打开修复）`}
                    onClick={() => open(issue.manifestPath)}
                  >
                    <AlertTriangle size={13} className="sh-tree-issue-icon" />
                    <span className="sh-tree-name">{issue.fileName}</span>
                    <span className="sh-tree-warn" title={issue.reason}>异常</span>
                  </button>
                </div>
              ))}
            </>
          )}
        </div>
      )}

      <div className={`root-row sh-pw-root-row${serverHubTab === 'passwords' ? ' is-active-root' : ''}`}>
        <span className="root-caret-spacer" aria-hidden="true" />
        <button
          type="button"
          className={'root-label' + (serverHubTab === 'passwords' ? ' current' : '')}
          title="打开独立本地密码簿（~/.zloft/password-book.local.json，与知识库无关）"
          onClick={() => { setFocusMode(false); setKbPanelOpen(false); selectServerHubTab('passwords') }}
        >
          <KeyRound size={14} />
          <span>密码簿</span>
          {passwordBookCount > 0 && <span className="root-badge">{passwordBookCount}</span>}
        </button>
        <span className="root-local-tag" title="独立存储于 ~/.zloft/，与知识库解耦">独立</span>
      </div>
    </div>
  ) : null

  const renderServerHubPanel = (activeTab: ServerHubTab) => (
    <ServerHubPanel
      initialTab={activeTab}
      initialAction={serverHubAction}
      canClose={Boolean(root || document)}
      onTabChange={nextTab => selectServerHubTab(nextTab)}
      onSelectLibrary={!root ? () => void pickLibrary() : undefined}
      onActionHandled={() => setServerHubAction(null)}
      onClose={() => { selectServerHubTab(null); setServerHubAction(null) }}
      onOpenManifest={manifestPath => open(manifestPath)}
      onOpenAgentSetup={() => setAgentSetupOpen(true)}
      onLibraryMutated={async () => {
        if (root) await refresh()
        await refreshServerSidebar()
        const active = session.current
        if (active && active.path.startsWith('@servers/') && !active.dirty) {
          try {
            const { doc } = await readSession(active.path)
            showDocument(doc)
          } catch {
            if (!root) {
              showDocument(null)
              setSelected(null)
              setOpenTabs(tabs => tabs.filter(t => t !== active.path))
            }
          }
        }
      }}
      onToast={showToast}
    />
  )

  return (
    <div className="app-shell" data-focus-mode={focusMode ? 'on' : undefined} onClick={event => {
      if (menu && !(event.target as HTMLElement).closest('.popover, .menu-trigger, .row-menu')) setMenu(null)
    }}>
      {sideVisible && (
        <aside ref={sidebarRef} className="sidebar" style={{ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties}>
          <SeasonAmbient season={resolvedSeason} variant="sidebar" />
          <div className="brand">
            <div className="brand-mark"><BookOpen size={16} strokeWidth={2.3} /></div>
            <span>ZLoft</span>
            {resolvedSeason !== 'none' && (
              <button
                type="button"
                className="brand-season"
                onClick={() => prompt({ type: 'theme' })}
                title={`${seasonMeta[resolvedSeason].short} · ${seasonMeta[resolvedSeason].label}（${seasonMeta[resolvedSeason].tagline}）`}
                aria-label={`当前季节点缀：${seasonMeta[resolvedSeason].short} ${seasonMeta[resolvedSeason].label}`}
              >
                <SeasonIcon season={resolvedSeason} size={12} />
                <span>{seasonMeta[resolvedSeason].short}</span>
              </button>
            )}
            <button className="icon-button collapse" aria-label="隐藏侧栏" title={shortcut('隐藏侧栏  ⌘⇧L')} onClick={() => setSideVisible(false)}><PanelLeft size={16} /></button>
          </div>
          {root && <>
            <div className="workspace-switcher-host">
              <WorkspaceTrigger
                root={root}
                open={menu?.type === 'workspace' && menu.anchor === 'sidebar'}
                busy={busy}
                onToggle={() => toggleWorkspaceMenu()}
              />
              {menuState.rendered?.type === 'workspace' && menuState.rendered.anchor === 'sidebar' && (
                <WorkspacePopover
                  anchor="sidebar"
                  root={root}
                  recents={recentLibraries}
                  pinned={pinnedWorkspaces}
                  busy={busy}
                  closing={menuState.closing}
                  onSelect={path => {
                    if (path === root) setMenu(null)
                    else void pickLibrary(path)
                  }}
                  onOpenOther={() => { setMenu(null); void pickLibrary() }}
                  onTogglePin={togglePinnedWorkspacePath}
                  onRemove={path => void removeRecentWorkspace(path)}
                  onReveal={() => void revealCurrentWorkspace()}
                  onClose={() => setMenu(null)}
                />
              )}
            </div>
            <div className="search-box">
              <Search size={15} />
              <input {...NO_AUTOCORRECT} autoComplete="off" ref={searchInput} aria-label="搜索笔记库" title={shortcut('搜索笔记库  ⌘⇧F')}
                placeholder="搜索文件名或正文…" value={query} onChange={event => updateSearch(event.target.value)}
                role="combobox" aria-expanded={!!searchQuery} aria-autocomplete="list"
                aria-controls={searchQuery ? 'library-results' : undefined}
                aria-activedescendant={highlightedSearch ? `search-hit-${Math.min(searchIndex, hits.length - 1)}` : undefined}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Escape') {
                    event.preventDefault(); updateSearch(''); focusEditor()
                  } else if (event.key === 'Enter' && searchQuery) {
                    event.preventDefault(); void openSearchResult()
                  } else {
                    const next = nextListIndex(event.key, hits.length, searchIndex)
                    if (next !== null) {
                      event.preventDefault(); setSearchIndex(next); focusResult(`search-hit-${next}`)
                    }
                  }
                }} />
              {query ? <button className="icon-button" aria-label="清空搜索" onClick={() => { updateSearch(''); searchInput.current?.focus() }}><X size={13} /></button>
                : <button className="keycap" title={shortcut('快速打开与命令面板  ⌘P')} onClick={() => prompt({ type: 'quick', initialQuery: '' })}>{shortcut('⌘P')}</button>}
            </div>
            <div className="sidebar-tabs has-sliding-pill" ref={sidebarTabsRef}>
              <span className="sliding-pill" aria-hidden="true" />
              <button className={sideMode === 'tree' ? 'active' : ''} onClick={() => { updateSearch(''); setSideMode('tree') }}><FolderOpen size={14} /> 文件</button>
              <button className={sideMode === 'outline' ? 'active' : ''} onClick={() => { updateSearch(''); setSideMode('outline') }}>
                <ListTree size={14} /> 大纲
                {headings.length > 0 && <span className="outline-badge">{headings.length}</span>}
              </button>
              <div className="sidebar-add">
                <div className="create-split">
                  <button className="icon-button" disabled={busy} aria-label="一键新建笔记" title={shortcut('一键新建未命名笔记 (.txt)  ⌘⇧N')} onClick={() => create('note', undefined, 'txt')}><Plus size={16} /></button>
                  <button className="icon-button menu-trigger" aria-expanded={menu?.type === 'create'} aria-label="更多新建选项" title="更多新建选项" onClick={() => setMenu(menu?.type === 'create' ? null : { type: 'create' })}>
                    <ChevronDown size={13} className="chevron-icon" data-flip={menu?.type === 'create' ? 'true' : undefined} />
                  </button>
                </div>
                {menuState.rendered?.type === 'create' && <div className={`popover new-popover${menuState.closing ? ' is-closing' : ''}`}>
                  <button onClick={() => { setMenu(null); create('note', undefined, 'txt') }}><Sparkles size={14} /> 快速新建文本 (.txt) <kbd>{shortcut('⌘⇧N')}</kbd></button>
                  <button onClick={() => { setMenu(null); create('note', undefined, 'md') }}><FileText size={14} /> 快速新建 Markdown (.md)</button>
                  <button onClick={() => prompt({ type: 'create', kind: 'note' })}><FilePlus2 size={14} /> 新建笔记（选格式）… <kbd>{shortcut('⌘N')}</kbd></button>
                  <button onClick={() => prompt({ type: 'create', kind: 'sheet' })}><FileSpreadsheet size={14} /> 新建表格…</button>
                  <button onClick={() => prompt({ type: 'create', kind: 'folder' })}><FolderPlus size={14} /> 新建文件夹…</button>
                </div>}
              </div>
            </div>
          </>}
          {(root || desktop) && (
            <div className={`sidebar-scroll${root ? '' : ' is-standalone'}`} onContextMenu={event => {
              if (root && !query.trim() && sideMode === 'tree') openRootContextMenu(event)
            }}>
              {root && query.trim() ? (
                <div className="search-results" id="library-results" role="listbox" aria-label="搜索结果" aria-busy={searching}>
                  {hits.map((hit, index) => (
                    <button key={hit.path} id={`search-hit-${index}`} role="option"
                      aria-selected={hit === highlightedSearch} onClick={() => { setSearchIndex(index); openSearchHit(hit) }}>
                      <KindIcon kind={documentKind(hit.path)} size={15} />
                      <span><strong>{displayName(hit.name)}</strong><small>{hit.path}</small>{hit.snippet && <small><SearchExcerpt text={hit.snippet} query={searchQuery} /></small>}</span>
                    </button>
                  ))}
                  {searching ? <p className="side-empty" role="status">正在搜索正文…</p> : !hits.length && <p className="side-empty">没有匹配的结果</p>}
                </div>
              ) : root && sideMode === 'outline' ? (
                <div className="outline motion-view-enter">{headings.length ? headings.map(heading => (
                  <button key={heading.id} className={heading.level === 1 ? 'outline-level-1' : undefined}
                    style={{ paddingLeft: 10 + (heading.level - 1) * 12 }} onClick={() =>
                      window.document.getElementById(heading.id)?.scrollIntoView({ block: 'start', behavior: scrollBehavior() })
                    }>{heading.text}</button>
                )) : <p className="side-empty">当前笔记还没有标题。输入 # 即可自动生成文档大纲。</p>}</div>
              ) : <>
                {root && validPinned.length > 0 && (
                  <div className="pinned-section">
                    <div className="section-heading"><Star size={12} fill="currentColor" /> 已收藏</div>
                    <div className="tree">
                      {validPinned.map(path => (
                        <div key={path} className={'tree-row' + (document?.path === path ? ' is-open is-selected' : '')} style={{ paddingLeft: 8 }}
                          onContextMenu={event => openEntryContextMenu(event, { path, name: nameOf(path), kind: documentKind(path), children: [] })}>
                          <button className="tree-label" type="button" title={path} onClick={() => open(path)}>
                            <KindIcon kind={documentKind(path)} size={15} />
                            <span>{displayName(path)}</span>
                          </button>
                          <button className="icon-button row-menu" title="取消收藏" aria-label={`取消收藏 ${displayName(path)}`} onClick={() => togglePin(path)}>
                            <X size={13} />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {root ? (
                  <>
                    {knowledgeBaseSidebarSection}
                    {serverHubSidebarSection}
                  </>
                ) : (
                  <>
                    {serverHubSidebarSection}
                    {knowledgeBaseSidebarSection}
                  </>
                )}
              </>}
            </div>
          )}
          <div className="sidebar-footer">
            <button className="theme-trigger" type="button" title={`外观：${themes[theme]} · 季节：${seasons[season]}`} aria-haspopup="dialog" aria-label="外观主题"
              onClick={() => prompt({ type: 'theme' })}><Palette size={15} /> {themes[theme]}</button>
            <div className="sidebar-footer-right">
              {(root || desktop) && <button className="icon-button" onClick={() => prompt({ type: 'quick', initialQuery: '>' })} aria-label="命令面板" title={shortcut('命令面板 ⌘⇧P')}><Terminal size={15} /></button>}
              <button className="icon-button" onClick={() => prompt({ type: 'shortcuts' })} aria-label="快捷键速查" title="快捷键速查"><Keyboard size={15} /></button>
              {root && <button className="icon-button" onClick={showTrash} aria-label="回收站" title="回收站"><Trash2 size={15} /></button>}
            </div>
          </div>
          <div className={`sidebar-resizer${sidebarResizing ? ' is-resizing' : ''}`} role="separator" tabIndex={0} aria-label="调整侧栏宽度"
            aria-orientation="vertical" aria-valuemin={minSidebarWidth} aria-valuemax={maxSidebarWidth} aria-valuenow={sidebarWidth}
            title="拖动调整侧栏宽度，双击恢复默认"
            onPointerDown={startSidebarResize}
            onDoubleClick={() => {
              setSidebarWidth(264)
              sidebarRef.current?.style.setProperty('--sidebar-width', '264px')
            }}
            onKeyDown={event => {
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault()
                setSidebarWidth(width => clampSidebarWidth(width + (event.key === 'ArrowRight' ? 10 : -10)))
              }
            }} />
        </aside>
      )}
      <main className="main-pane">
        <header className="topbar" data-focus-toggle={openKind && openKind !== 'file' ? 'available' : undefined}>
          {!sideVisible && <button className="icon-button" title={shortcut('显示侧栏 ⌘⇧L')} aria-label="显示侧栏" onClick={() => setSideVisible(true)}><PanelLeft size={17} /></button>}
          {(root || navHistory.length > 0) && (
            <div className="nav-history" aria-label="浏览历史">
              <button className="icon-button" title={shortcut('后退 ⌘[')} aria-label="后退" disabled={navIndex <= 0 || busy} onClick={() => navigateHistory(-1)}><ArrowLeft size={15} /></button>
              <button className="icon-button" title={shortcut('前进 ⌘]')} aria-label="前进" disabled={navIndex < 0 || navIndex >= navHistory.length - 1 || busy} onClick={() => navigateHistory(1)}><ArrowRight size={15} /></button>
            </div>
          )}
          <nav className="breadcrumbs" aria-label="当前文件路径">
            {pathParts.map((part, index) => {
              const isLast = index === pathParts.length - 1
              const folderPath = pathParts.slice(0, index + 1).join('/')
              const isServerRoot = index === 0 && part === '@servers'
              return (
                <span className={isLast ? 'current-file' : ''} key={index}>
                  <ChevronRight size={13} />
                  {isLast
                    ? <button className="breadcrumb-file" title="点击重命名当前文件" onClick={renameCurrent}>{displayName(part)}<Pencil size={12} /></button>
                    : isServerRoot
                      ? <button className="breadcrumb-folder" title="打开服务器工作台" onClick={() => { setFocusMode(false); setKbPanelOpen(false); selectServerHubTab('servers') }}>服务器</button>
                      : <button className="breadcrumb-folder" title={`在侧栏定位 ${folderPath}`}
                          onClick={() => selectBreadcrumbFolder(folderPath)}
                          onContextMenu={event => openEntryContextMenu(event, { path: folderPath, name: part, kind: 'folder', children: [] })}>{part}</button>}
                </span>
              )
            })}
          </nav>
          <div className="topbar-right">
            {(editableOpen || openKind === 'office') && <button className="content-zoom"
              title={shortcut('显示大小 · ⌘+ 放大 / ⌘− 缩小 / ⌘0 恢复')}
              aria-label={`显示大小 ${textZoom}%，点击恢复默认`} onClick={() => setTextZoom(100)}>{textZoom}%</button>}
            {document && (
              <button
                className={'icon-button' + (splitDocument ? ' is-active' : '')}
                aria-label={splitDocument ? '关闭分屏' : '分屏对照'}
                title={splitDocument ? '关闭分屏' : '分屏对照'}
                onClick={toggleSplit}
              >
                <Columns2 size={16} />
              </button>
            )}
            {document && root && !document.path.startsWith('@servers/') && (
              <button
                className={'icon-button star-btn' + (isCurrentPinned ? ' is-starred' : '')}
                aria-label={isCurrentPinned ? '取消收藏' : '收藏当前文件'}
                title={isCurrentPinned ? '取消收藏' : '收藏到侧栏顶部'}
                onClick={() => togglePin(document.path)}
              >
                <span key={isCurrentPinned ? 'starred' : 'unstarred'} className={isCurrentPinned ? 'motion-pop' : undefined}>
                  <Star size={15} fill={isCurrentPinned ? 'currentColor' : 'none'} />
                </span>
              </button>
            )}
            {editableOpen && <div className="file-actions">
              <span className={`save-status ${status}`}>{status === 'saved' && <CircleCheck size={13} />}{statusText}</span>
              <button className="icon-button" aria-label="历史版本" title="历史版本" onClick={showHistory}><History size={16} /></button>
            </div>}
            <button
              type="button"
              className="icon-button"
              aria-label="打开 ZLoft GitHub 仓库"
              title="打开 ZLoft GitHub 仓库 (github.com/lcdzzz/ZLoft)"
              onClick={openGitHubRepo}
            >
              <CircleHelp size={16} />
            </button>
          </div>
        </header>

        {openTabs.length > 0 && (
          <div className="tab-strip" role="tablist" aria-label="已打开的文件标签页">
            {openTabs.map(tabPath => {
              const isActive = document?.path === tabPath
              const isDirty = isActive && (status === 'waiting' || status === 'saving')
              return (
                <div
                  key={tabPath}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={0}
                  title={tabPath}
                  className={'tab-item' + (isActive ? ' is-active' : '')}
                  onClick={() => open(tabPath)}
                  onContextMenu={event => {
                    event.preventDefault()
                    setMenu({ type: 'tab', path: tabPath, ...contextMenuLayout(event.clientX, event.clientY, 196, 360) })
                  }}
                  onAuxClick={event => { if (event.button === 1) { event.preventDefault(); closeTab(tabPath) } }}
                  onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(tabPath) } }}
                >
                  <KindIcon kind={documentKind(tabPath)} size={13} />
                  <span className="tab-title">{displayName(tabPath)}</span>
                  {isDirty && <span className="tab-dirty" title="尚未保存" />}
                  <button
                    type="button"
                    className="tab-close"
                    aria-label={`关闭 ${displayName(tabPath)}`}
                    title={shortcut('关闭标签页 ⌘W')}
                    onClick={event => { event.stopPropagation(); closeTab(tabPath) }}
                  >
                    <X size={12} />
                  </button>
                </div>
              )
            })}
            {root && (
              <button
                type="button"
                className="icon-button tab-add"
                title={shortcut('一键新建未命名笔记 (.txt) ⌘⇧N')}
                aria-label="新建未命名笔记"
                disabled={busy}
                onClick={() => create('note', undefined, 'txt')}
              >
                <Plus size={14} />
              </button>
            )}
          </div>
        )}

        {openKind && openKind !== 'file' && <button className="focus-toggle icon-button" type="button"
          aria-label={focusMode ? '退出专注模式' : '进入专注模式'}
          title={shortcut(focusMode ? '退出专注模式 Esc / ⌘⇧J' : '进入专注模式 ⌘⇧J')}
          onClick={() => changeFocusMode(!focusMode)}>
          {focusMode ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>}
        {(error || status === 'error') && !modal && <div className="notice" role="alert">
          <span>{error || '未能保存，当前编辑仍在窗口中。'}</span>
          {status === 'error' && <>
            {root && <button disabled={busy} onClick={recoverDraft}>另存草稿</button>}
            <button onClick={() => prompt({ type: 'reload' })}>重新打开</button>
          </>}
          {status !== 'error' && <button className="icon-button" onClick={() => setError('')} aria-label="关闭提示"><X size={15} /></button>}
        </div>}

        {initializing ? <div className="center-state">正在加载工作区…</div> : !desktop && !root ? (
          <div className="center-state">
            <div className="empty-icon"><FolderOpen size={30} strokeWidth={1.7} /></div>
            <h1>欢迎使用 ZLoft</h1>
            <p>选择一个本地文件夹作为笔记库，或直接打开服务器工作台并一键接入 Codex / Antigravity / WorkBuddy 桌面端。</p>
            <small>请在 ZLoft 桌面应用中打开本地笔记库、服务器工作台或接入 AI 助手。</small>
          </div>
        ) : serverHubTab ? (
          renderServerHubPanel(serverHubTab)
        ) : kbPanelOpen ? (
          <KnowledgeBasePanel
            initialAction={kbPanelAction}
            onActionHandled={() => setKbPanelAction(null)}
            onClose={() => {
              setKbPanelOpen(false)
              setKbPanelAction(null)
              if (!root && !document && desktop) selectServerHubTab(lastServerTabRef.current)
            }}
            onChanged={async () => {
              setKbEntriesMap({})
              await refreshKnowledgeBases()
            }}
            onActivateKb={async path => {
              await pickLibrary(path)
              await refreshKnowledgeBases()
            }}
            onToast={showToast}
          />
        ) : document ? (
          <div
            className={splitDocument ? 'split-workspace is-split' : 'split-workspace'}
            data-resetting={splitResetting ? 'true' : undefined}
            ref={splitWorkspace}
            style={{ '--content-scale': scale, '--split-ratio': `${splitRatio}%` } as CSSProperties}
          >
            <div className={`split-pane${splitDocument ? ' is-left-split' : ''}`} ref={editorHost}>
              {splitDocument && (
                <div className="split-header">
                  <div className="split-title" title={document.path}>
                    <KindIcon kind={documentKind(document.path)} size={14} />
                    <span>{displayName(document.path)}</span>
                  </div>
                  <div className="split-actions">
                    <button
                      type="button"
                      className={'split-role-btn' + (leftReadOnly ? ' is-readonly' : '')}
                      title={leftReadOnly ? '点击设为左侧可编辑' : '点击设为左侧只读'}
                      onClick={() => togglePaneReadOnly('left')}
                    >
                      {leftReadOnly ? '左侧只读' : '左侧可编辑'}
                    </button>
                  </div>
                </div>
              )}
              <div className="editor-host">
                {renderDocumentView(document, editorId, (write, xlsxDraft) => stage(document, write, xlsxDraft), {
                  readOnly: leftReadOnly,
                  target,
                  onOutline: setHeadings,
                  onPending: pending => { operationPending.current = pending },
                })}
              </div>
            </div>
            {splitDocument && <>
              <div
                className={`split-resizer${splitResizing ? ' is-resizing' : ''}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="调整分屏宽度"
                title="拖拽调整宽度，双击恢复均分"
                onPointerDown={startSplitResize}
                onDoubleClick={resetSplitRatio}
              />
              <section className="split-pane is-right-split" aria-label="右侧分屏">
                <div className="split-header">
                  <div className="split-title" title={splitDocument.path}>
                    <KindIcon kind={documentKind(splitDocument.path)} size={14} />
                    <span>{displayName(splitDocument.path)}</span>
                  </div>
                  <div className="split-actions">
                    {(splitStatus === 'waiting' || splitStatus === 'saving')
                      ? <span className="split-badge">保存中…</span>
                      : splitStatus === 'error'
                      ? <span className="split-badge is-error">保存失败</span>
                      : null}
                    <button
                      type="button"
                      className={'split-role-btn' + (rightReadOnly ? ' is-readonly' : '')}
                      title={rightReadOnly ? '点击设为右侧可编辑' : '点击设为右侧只读'}
                      onClick={() => togglePaneReadOnly('right')}
                    >
                      {rightReadOnly ? '右侧只读' : '右侧可编辑'}
                    </button>
                    <button className="icon-button" title="交换左右分屏" aria-label="交换左右分屏" onClick={swapSplit}>
                      <ArrowLeftRight size={14} className={swapSpin ? 'motion-swap-turn' : undefined} />
                    </button>
                    <button className="icon-button" title="关闭分屏" aria-label="关闭分屏" onClick={() => closeSplit()}><X size={14} /></button>
                  </div>
                </div>
                <div className="editor-host">
                  {renderDocumentView(splitDocument, splitEditorId, (write, xlsxDraft) => stageSplit(splitDocument, write, xlsxDraft), {
                    readOnly: rightReadOnly,
                  })}
                </div>
              </section>
            </>}
          </div>
        ) : root ? (
          <div className="home-launchpad motion-view-enter">
            <SeasonAmbient season={resolvedSeason} variant="hero" />
            <div className="home-inner">
              <div className="home-hero">
                <div className="home-hero-title">
                  <div className="home-hero-badge"><BookOpen size={22} strokeWidth={2.1} /></div>
                  <div>
                    <h1>{nameOf(root) || 'ZLoft 工作台'}</h1>
                    <p>共 {documents.length} 个文档 · 随时记录想法、整理表格与知识</p>
                  </div>
                </div>
                <button className="secondary" onClick={() => prompt({ type: 'quick', initialQuery: '>' })}>
                  <Terminal size={15} /> 命令面板
                </button>
              </div>

              <div className="home-actions">
                <button className="home-action-card is-primary" disabled={busy} onClick={() => create('note', undefined, 'txt')}>
                  <span className="home-action-icon"><Sparkles size={17} /></span>
                  <strong>一键写笔记</strong>
                  <span>立即创建未命名文本 (.txt)</span>
                </button>
                <button className="home-action-card" disabled={busy} onClick={() => prompt({ type: 'create', kind: 'note' })}>
                  <span className="home-action-icon"><FilePlus2 size={17} /></span>
                  <strong>新建笔记…</strong>
                  <span>默认 .txt，可选 MD / 代码</span>
                </button>
                <button className="home-action-card" disabled={busy} onClick={() => prompt({ type: 'create', kind: 'sheet' })}>
                  <span className="home-action-icon"><FileSpreadsheet size={17} /></span>
                  <strong>新建表格</strong>
                  <span>创建 .xlsx / .csv 计算表</span>
                </button>
                <button className="home-action-card" onClick={() => prompt({ type: 'quick', initialQuery: '' })}>
                  <span className="home-action-icon"><Search size={17} /></span>
                  <strong>快速打开</strong>
                  <span>按文件名或命令秒级跳转</span>
                </button>
                <button className="home-action-card" onClick={() => selectServerHubTab('servers')}>
                  <span className="home-action-icon"><Server size={17} /></span>
                  <strong>服务器工作台</strong>
                  <span>管理 SSH 连接、清单与密码簿</span>
                </button>
                {desktop && (
                  <button className="home-action-card" onClick={() => setAgentSetupOpen(true)}>
                    <span className="home-action-icon"><Bot size={17} /></span>
                    <strong>接入 AI 助手</strong>
                    <span>一键配置 Codex / Antigravity / WorkBuddy</span>
                  </button>
                )}
              </div>

              {validPinned.length > 0 && (
                <section className="home-section">
                  <div className="home-section-header">
                    <span><Star size={13} style={{ color: 'var(--star)' }} fill="currentColor" /> 已收藏</span>
                  </div>
                  <div className="home-file-grid">
                    {validPinned.slice(0, 6).map(path => (
                      <button key={path} className="home-file-card" onClick={() => open(path)}>
                        <KindIcon kind={documentKind(path)} size={16} />
                        <span className="home-file-meta">
                          <strong>{displayName(path)}</strong>
                          <small>{parentOf(path) || '根目录'}</small>
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {validRecents.length > 0 && (
                <section className="home-section">
                  <div className="home-section-header">
                    <span><Clock size={13} /> 最近打开</span>
                  </div>
                  <div className="home-file-grid">
                    {validRecents.slice(0, 6).map(item => (
                      <button key={item.path} className="home-file-card" onClick={() => open(item.path)}>
                        <KindIcon kind={documentKind(item.path)} size={16} />
                        <span className="home-file-meta">
                          <strong>{displayName(item.path)}</strong>
                          <small>{parentOf(item.path) || '根目录'}</small>
                        </span>
                        <span className="home-file-time">{formatRelativeTime(item.openedAt)}</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              <div className="home-shortcuts">
                <span><kbd>{shortcut('⌘⇧N')}</kbd> 一键新建</span>
                <span><kbd>{shortcut('⌘P')}</kbd> 快速打开</span>
                <span><kbd>{shortcut('⌘⇧P')}</kbd> 命令面板</span>
                <span><kbd>{shortcut('⌘⇧F')}</kbd> 全文搜索</span>
                <span><kbd>{shortcut('⌘⇧J')}</kbd> 专注模式</span>
              </div>
            </div>
          </div>
        ) : (
          renderServerHubPanel(lastServerTabRef.current)
        )}
      </main>

      {modal?.type === 'theme' && (
        <ThemePicker
          value={theme}
          onChange={setTheme}
          season={season}
          resolvedSeason={resolvedSeason}
          onSeasonChange={setSeason}
          onClose={closeModal}
        />
      )}
      {modal?.type === 'shortcuts' && <ShortcutsDialog onClose={closeModal} />}
      {modal?.type === 'create' && <Dialog title={`新建${names[modal.kind]}`} onClose={closeModal} error={error} onSubmit={event => {
        event.preventDefault()
        if (modal.kind === 'folder') create('folder', input)
        else if (input.trim()) create(modal.kind, input, newFormat)
        else create(modal.kind, undefined, newFormat)
      }}>
        <label className="field">名称<input {...NO_AUTOCORRECT} autoComplete="off" autoFocus value={input} onChange={event => { setInput(event.target.value); if (status !== 'error') setError('') }} placeholder={modal.kind === 'folder' ? '输入文件夹名称' : `输入${names[modal.kind]}名称（留空则自动命名）`} /></label>
        {modal.kind !== 'folder' && <>
          <div className="format-chips" role="group" aria-label="常用格式快捷选择">
            {quickFormats.map(item => (
              <button
                type="button"
                key={item.format}
                className={'format-chip' + (newFormat === item.format ? ' is-active' : '')}
                onClick={() => setNewFormat(item.format)}
              >
                {item.kind === 'note' ? <FileText size={15} className="kind-note" /> : item.kind === 'sheet' ? <FileSpreadsheet size={15} className="kind-sheet" /> : <FileCode2 size={15} />}
                <span>{item.label}<small>{item.desc}</small></span>
              </button>
            ))}
          </div>
          <label className="field">更多文件格式<select value={newFormat} onChange={event => setNewFormat(event.target.value as NewFileFormat)}>
            <optgroup label="常用"><option value="txt">文本 (.txt，默认)</option><option value="md">Markdown (.md)</option><option value="xlsx">Excel 表格 (.xlsx，推荐)</option></optgroup>
            <optgroup label="数据交换"><option value="csv">逗号分隔表格 (.csv)</option><option value="tsv">制表符分隔表格 (.tsv)</option></optgroup>
            <optgroup label="开发文本">{developerFormats.map(format => <option key={format} value={format}>{format.toUpperCase()} (.{format})</option>)}</optgroup>
          </select></label>
        </>}
        {modal.kind !== 'folder' && <p className="dialog-detail">{newFormat === 'csv' || newFormat === 'tsv' ? '此格式仅保存单张表格数据，不保存格式和公式。' : newFormat === 'xlsx' ? '适合日常表格，可与 Excel 和其他表格软件交换。' : '将按所选格式自动添加文件后缀。'}</p>}
        <p className="dialog-detail">保存到：{destination() || nameOf(root ?? '')}</p>
        <div className="dialog-actions"><button type="button" className="secondary" onClick={closeModal}>取消</button><button disabled={busy || (modal.kind === 'folder' && !input.trim())} className="primary">创建</button></div>
      </Dialog>}
      {modal?.type === 'rename' && <Dialog title="重命名" onClose={closeModal} error={error} onSubmit={event => rename(event, modal.entry)}>
        <label className="field">名称<input {...NO_AUTOCORRECT} autoComplete="off" autoFocus value={input} onChange={event => { setInput(event.target.value); if (status !== 'error') setError('') }} /></label>
        {modal.entry.kind !== 'folder' && <p className="dialog-detail">修改文件后缀可直接转换格式，省略后缀则保留原格式。</p>}
        <div className="dialog-actions"><button type="button" className="secondary" onClick={closeModal}>取消</button><button disabled={busy || !input.trim()} className="primary">保存</button></div>
      </Dialog>}
      {modal?.type === 'trash' && (() => {
        const targetEntry = findEntry(entries, modal.entry.path) ?? modal.entry
        const isFolder = targetEntry.kind === 'folder'
        const { fileCount, folderCount, sampleFiles } = summarizeFolder(targetEntry)
        const hasNotes = isFolder && fileCount > 0
        return (
          <Dialog title={hasNotes ? '删除非空文件夹' : '移到回收站'} onClose={closeModal} error={error}>
            {hasNotes ? (
              <>
                <div className="dialog-warning" role="alert">
                  <AlertTriangle size={18} />
                  <div>
                    <strong>文件夹「{targetEntry.name}」内包含 {fileCount} 个文件{folderCount > 0 ? `和 ${folderCount} 个子文件夹` : ''}</strong>
                    <p>删除后，文件夹及其中所有笔记和文件将一并移到回收站（可在回收站恢复）。</p>
                    {sampleFiles.length > 0 && (
                      <p className="dialog-warning-samples">包含：{sampleFiles.join('、')}{fileCount > sampleFiles.length ? ` 等共 ${fileCount} 项` : ''}</p>
                    )}
                  </div>
                </div>
                <label className="dialog-confirm">
                  <input type="checkbox" checked={trashConfirmed} onChange={event => setTrashConfirmed(event.target.checked)} />
                  <span>我已确认，将此文件夹及其中 {fileCount} 个文件一并移到回收站</span>
                </label>
              </>
            ) : isFolder && folderCount > 0 ? (
              <p className="dialog-detail">文件夹「{targetEntry.name}」内包含 {folderCount} 个子文件夹，将一并移到回收站，可以随时恢复。</p>
            ) : (
              <p className="dialog-detail">将「{targetEntry.name}」移到回收站，可以随时恢复。</p>
            )}
            <div className="dialog-actions">
              <button className="secondary" onClick={closeModal}>取消</button>
              <button className="danger" disabled={busy || (hasNotes && !trashConfirmed)} onClick={() => moveToTrash(targetEntry)}>
                {hasNotes ? '确认移到回收站' : '移到回收站'}
              </button>
            </div>
          </Dialog>
        )
      })()}
      {modal?.type === 'quick' && (
        <CommandPalette
          initialQuery={modal.initialQuery}
          documents={documents}
          recents={validRecents}
          pinned={validPinned}
          commands={paletteCommands}
          onOpenFile={path => open(path, true)}
          onClose={closeModal}
        />
      )}
      {modal?.type === 'recycle' && <Dialog title="回收站" onClose={closeModal} error={error}>
        <div className="dialog-list">{trash.length ? trash.map(item => <div className="version-row" key={item.id}>
          <span>{item.path}<small>{dateTime.format(item.timestamp)}</small></span>
          <button className="secondary" disabled={busy} onClick={() => void run(async () => {
            const path = await api.restoreTrash(item.id)
            await refresh()
            reveal(path)
            setTrash(await api.listTrash())
            showToast(`已恢复「${nameOf(path)}」`)
          })}>恢复</button>
          <button className="danger-text" disabled={busy} onClick={() => prompt({ type: 'delete-trash', item })}>永久删除</button>
        </div>) : <p className="dialog-detail">回收站为空</p>}</div>
        {trash.length > 0 && <div className="dialog-actions"><button className="danger" disabled={busy} onClick={() => prompt({ type: 'delete-trash', item: null })}>清空回收站</button></div>}
      </Dialog>}
      {modal?.type === 'delete-trash' && <Dialog title={modal.item ? '永久删除' : '清空回收站'} onClose={() => setModal({ type: 'recycle' })} error={error}>
        <p className="dialog-detail">{modal.item ? `永久删除「${modal.item.path}」及其历史版本？` : '永久删除回收站中的所有文件及其历史版本？'}此操作无法撤销。</p>
        <div className="dialog-actions"><button className="secondary" onClick={() => setModal({ type: 'recycle' })}>取消</button><button className="danger" disabled={busy} onClick={() => void run(async () => {
          try { if (modal.item) await api.deleteTrash(modal.item.id); else await api.clearTrash() }
          finally { setTrash(await api.listTrash()) }
          setModal({ type: 'recycle' })
          showToast(modal.item ? '已永久删除' : '已清空回收站')
        })}>确认删除</button></div>
      </Dialog>}
      {modal?.type === 'history' && <Dialog title="历史版本" onClose={closeModal} error={error}>
        <div className="dialog-list">{versions.length ? versions.map(item => <div className="version-row" key={item.id}>
          <span>{dateTime.format(item.timestamp)}</span>
          <button className="secondary" disabled={busy} onClick={() => void run(async () => {
            if (!session.current) return
            await flush()
            const { path, version } = session.current
            await api.restoreHistory(path, item.id, version)
            await load(path, false)
            if (path.startsWith('@servers/')) await refreshServerSidebar()
            setModal(null)
            showToast('已恢复选定历史版本')
          }, true)}>恢复版本</button>
        </div>) : <p className="dialog-detail">暂无历史版本</p>}</div>
      </Dialog>}
      {modal?.type === 'reload' && <Dialog title="重新打开文件" onClose={closeModal}>
        <p className="dialog-detail">重新打开会读取磁盘上的版本，当前未保存的编辑会丢失。</p>
        <div className="dialog-actions"><button className="secondary" onClick={closeModal}>继续编辑</button><button className="danger" disabled={busy} onClick={() => void run(async () => {
          if (!session.current) return
          await load(session.current.path, false)
          setModal(null)
        }, true)}>重新打开</button></div>
      </Dialog>}

      {menuState.rendered?.type === 'entry' && (() => {
        const activeMenu = menuState.rendered
        const entry = findEntry(entries, activeMenu.entry.path) ?? activeMenu.entry
        const folder = entry.kind === 'folder'
        const isPinned = !folder && pinned.includes(entry.path)
        const targetParent = folder ? entry.path : parentOf(entry.path)
        return (
          <div
            className={`popover context-popover${menuState.closing ? ' is-closing' : ''}`}
            role="menu"
            aria-label={`${entry.name}的操作`}
            style={{ left: activeMenu.x, top: activeMenu.y, '--popover-origin': activeMenu.origin } as CSSProperties}
          >
            {!folder && <>
              <button role="menuitem" onClick={() => { setMenu(null); open(entry.path) }}><FileText size={14} /> 在左侧打开</button>
              <button role="menuitem" onClick={() => { setMenu(null); openSplit(entry.path) }}><Columns2 size={14} /> 在右侧分屏打开</button>
              <button role="menuitem" onClick={() => { setMenu(null); togglePin(entry.path) }}>
                <Star size={14} fill={isPinned ? 'currentColor' : 'none'} style={isPinned ? { color: 'var(--star)' } : undefined} />
                {isPinned ? '取消收藏' : '收藏置顶'}
              </button>
              <hr />
            </>}
            <button role="menuitem" onClick={() => { setMenu(null); create('note', undefined, 'txt', targetParent) }}><Sparkles size={14} /> {folder ? '在此快速新建文本' : '同级快速新建文本'}</button>
            <button role="menuitem" onClick={() => prompt({ type: 'create', kind: 'note' })}><FilePlus2 size={14} /> {folder ? '在此新建笔记…' : '同级新建笔记…'}</button>
            <button role="menuitem" onClick={() => prompt({ type: 'create', kind: 'sheet' })}><FileSpreadsheet size={14} /> {folder ? '在此新建表格…' : '同级新建表格…'}</button>
            <button role="menuitem" onClick={() => prompt({ type: 'create', kind: 'folder' })}><FolderPlus size={14} /> {folder ? '在此新建文件夹…' : '同级新建文件夹…'}</button>
            <hr />
            <button role="menuitem" onClick={() => prompt({ type: 'rename', entry }, entry.name)}><Pencil size={14} /> 重命名</button>
            {folder
              ? <button role="menuitem" onClick={() => copyAbsolutePath(entry.path, true)}><Copy size={14} /> 复制目录绝对路径</button>
              : <>
                <button role="menuitem" onClick={() => copyAbsolutePath(entry.path, false)}><Copy size={14} /> 复制绝对路径</button>
                <button role="menuitem" onClick={() => copyAbsolutePath(entry.path, true)}><Copy size={14} /> 复制所在目录路径</button>
              </>}
            <button role="menuitem" onClick={() => { setMenu(null); void run(async () => { await flush(); await api.openSystemEntry(entry.path, true) }, true) }}><FolderOpen size={14} /> 在 {fileManager} 中显示</button>
            {!folder && <button role="menuitem" onClick={() => { setMenu(null); void run(async () => { await flush(); await api.openSystemEntry(entry.path, false) }, true) }}><BookOpen size={14} /> 系统默认应用打开</button>}
            {isMac && entry.kind === 'office' && <button role="menuitem" onClick={() => { setMenu(null); void run(() => api.quickLook(entry.path)) }}><Maximize2 size={14} /> 快速查看</button>}
            <hr />
            <button role="menuitem" className="danger-text" onClick={() => prompt({ type: 'trash', entry })}><Trash2 size={14} /> 移到回收站</button>
          </div>
        )
      })()}

      {menuState.rendered?.type === 'root' && (
        <div
          className={`popover context-popover${menuState.closing ? ' is-closing' : ''}`}
          role="menu"
          aria-label="目录操作"
          style={{ left: menuState.rendered.x, top: menuState.rendered.y, '--popover-origin': menuState.rendered.origin } as CSSProperties}
        >
          <button role="menuitem" onClick={() => { setMenu(null); create('note', undefined, 'txt', '') }}><Sparkles size={14} /> 快速新建文本 (.txt)</button>
          <button role="menuitem" onClick={() => { setMenu(null); create('note', undefined, 'md', '') }}><FileText size={14} /> 快速新建 Markdown (.md)</button>
          <button role="menuitem" onClick={() => prompt({ type: 'create', kind: 'note' })}><FilePlus2 size={14} /> 新建笔记（选格式）…</button>
          <button role="menuitem" onClick={() => prompt({ type: 'create', kind: 'sheet' })}><FileSpreadsheet size={14} /> 新建表格…</button>
          <button role="menuitem" onClick={() => prompt({ type: 'create', kind: 'folder' })}><FolderPlus size={14} /> 新建文件夹…</button>
          <hr />
          <button role="menuitem" onClick={() => { setMenu(null); void run(async () => { await refresh(); showToast('目录已刷新') }) }}><RefreshCw size={14} /> 刷新文件目录</button>
          <button role="menuitem" onClick={() => copyAbsolutePath('', true)}><Copy size={14} /> 复制目录绝对路径</button>
          <button role="menuitem" onClick={() => { void revealCurrentWorkspace() }}><FolderOpen size={14} /> 在 {fileManager} 中显示</button>
        </div>
      )}

      {menuState.rendered?.type === 'tab' && (() => {
        const activeMenu = menuState.rendered
        const idx = openTabs.indexOf(activeMenu.path)
        const hasOthers = openTabs.length > 1
        const hasRight = idx >= 0 && idx < openTabs.length - 1
        const tabEntry = findEntry(entries, activeMenu.path) ?? { path: activeMenu.path, name: nameOf(activeMenu.path), kind: documentKind(activeMenu.path), children: [] }
        return (
          <div
            className={`popover tab-popover${menuState.closing ? ' is-closing' : ''}`}
            role="menu"
            aria-label="标签页操作"
            style={{ left: activeMenu.x, top: activeMenu.y, '--popover-origin': activeMenu.origin } as CSSProperties}
          >
            <button role="menuitem" onClick={() => { setMenu(null); open(activeMenu.path) }}><FileText size={14} /> 在左侧打开</button>
            <button role="menuitem" onClick={() => { setMenu(null); openSplit(activeMenu.path) }}><Columns2 size={14} /> 在右侧分屏打开</button>
            <hr />
            <button role="menuitem" onClick={() => prompt({ type: 'rename', entry: tabEntry }, tabEntry.name)}><Pencil size={14} /> 重命名</button>
            <button role="menuitem" onClick={() => copyAbsolutePath(activeMenu.path, false)}><Copy size={14} /> 复制绝对路径</button>
            <button role="menuitem" onClick={() => copyAbsolutePath(activeMenu.path, true)}><Copy size={14} /> 复制所在目录路径</button>
            <button role="menuitem" className="danger-text" onClick={() => prompt({ type: 'trash', entry: tabEntry })}><Trash2 size={14} /> 移到回收站</button>
            <hr />
            <button role="menuitem" onClick={() => { setMenu(null); closeTab(activeMenu.path) }}>关闭本标签页</button>
            <button role="menuitem" disabled={!hasOthers} onClick={() => { setMenu(null); closeOtherTabs(activeMenu.path) }}>关闭其他标签页</button>
            <button role="menuitem" disabled={!hasRight} onClick={() => { setMenu(null); closeTabsToRight(activeMenu.path) }}>关闭右侧标签页</button>
            <hr />
            <button role="menuitem" onClick={() => { setMenu(null); closeAllTabs() }}>关闭全部标签页</button>
          </div>
        )
      })()}

      {agentSetupOpen && (
        <AgentSetupDialog
          onClose={() => setAgentSetupOpen(false)}
          onToast={showToast}
          onOpenUninstall={() => setUninstallOpen(true)}
        />
      )}

      {uninstallOpen && (
        <UninstallDialog
          onClose={() => setUninstallOpen(false)}
          onToast={showToast}
        />
      )}

      {toasts.length > 0 && (
        <div className="toast-container" role="status" aria-live="polite">
          {toasts.map(item => (
            <div className={`toast${item.closing ? ' is-closing' : ''}`} key={item.id}>
              <span>{item.message}</span>
              {item.actionLabel && item.onAction && (
                <button type="button" className="toast-action" onClick={() => { dismissToast(item.id); item.onAction?.() }}>
                  {item.actionLabel}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
