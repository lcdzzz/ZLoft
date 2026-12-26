import { shortcut } from './platform'
import { preference } from './preferences'
import { Extension } from '@tiptap/core'
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight'
import { codeHighlight } from './codeHighlight'
import Image from '@tiptap/extension-image'
import { TableKit } from '@tiptap/extension-table'
import TaskItem from '@tiptap/extension-task-item'
import TaskList from '@tiptap/extension-task-list'
import { Markdown } from '@tiptap/markdown'
import { closeHistory } from '@tiptap/pm/history'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import {
  EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type Editor, type NodeViewProps,
} from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Underline from '@tiptap/extension-underline'
import {
  AlignCenter, AlignLeft, AlignRight, Bold, Braces, ChevronDown, ChevronUp, Code, Code2, Eraser,
  Heading1, Heading2, Heading3, Highlighter, Info, Italic, Link2, List, ListChecks, ListOrdered,
  Minus, Paperclip, Pilcrow, Plus, Quote, Redo2, Search, Strikethrough, Table2, Trash2,
  Underline as UnderlineIcon, Undo2, Workflow,
} from 'lucide-react'
import { lazy, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import { api, displayName, toRelativeLink, type Entry, type SearchTarget } from './api'
import { Dialog, NO_AUTOCORRECT } from './ui'
import { contextMenuLayout, scrollBehavior, useClosingValue, usePresence, useSlidingIndicator } from './motion'
import { useFindShortcut } from './documentFind'
import FindBar from './FindBar'
import WordCount from './WordCount'
import { WrapButton, type TextWrap } from './viewControls'
import { noteViewMemory, type ScrollPosition } from './scrollMemory'
import {
  countMarkdownWords,
  createMarkdownParser,
  joinProtectedFrontmatter,
  literalMatches,
  markdownPreview,
  requiresSource,
  splitProtectedFrontmatter,
} from './markdownTools'
import { countWordChunks, countWords } from './textMetrics'
import type { SourceEditorHandle } from './SourceEditor'
import CodeBlockView from './CodeBlockView'
import ImageLightbox from './ImageLightbox'
import { MERMAID_TEMPLATE } from './mermaidRender'
import {
  CALLOUT_META, getTableColumnAlign, insertCallout, isPasteableUrl, setTableColumnAlign,
  TyporaCallouts, TyporaHighlight, TyporaKeyboard, type CalloutKind, type TableAlign,
} from './typoraExtensions'

type Heading = { id: string; level: number; text: string }
type Props = {
  textWrap: TextWrap
  scale: number
  readOnly?: boolean
  target?: SearchTarget
  path: string
  bytes: Uint8Array
  workbooks: Entry[]
  onChange: (write: () => Uint8Array) => void
  onOutline: (headings: Heading[]) => void
  onError: (error: unknown) => void
  onAttachment: (pending: boolean) => void
  onOpen: (path: string) => void
}
type Match = { from: number; to: number }
const encoder = new TextEncoder()
const finderKey = new PluginKey<DecorationSet>('zloftFind')
const SourceEditor = lazy(() => import('./SourceEditor'))
const formatBarKey = 'zloft.noteFormatBar'
const calloutKinds: CalloutKind[] = ['note', 'tip', 'important', 'warning', 'caution']

function readFormatBarOpen(): boolean {
  try {
    return preference(formatBarKey) !== 'collapsed'
  } catch {
    return true
  }
}

function saveFormatBarOpen(open: boolean) {
  try {
    window.localStorage.setItem(formatBarKey, open ? 'open' : 'collapsed')
  } catch { /* Ignore storage restrictions. */ }
}

// Heading IDs and active Typora # gutter hints are decorations so ProseMirror owns the DOM throughout IME input.
const HeadingAnchors = Extension.create({
  name: 'zloftHeadingAnchors',
  addProseMirrorPlugins() {
    return [new Plugin({
      props: {
        decorations(state) {
          const anchors: Decoration[] = []
          const cursorPos = state.selection.$from.pos
          let index = 0
          state.doc.descendants((node, pos) => {
            if (node.type.name === 'heading') {
              const level = Math.max(1, Math.min(6, Number(node.attrs.level) || 1))
              const active = cursorPos >= pos && cursorPos <= pos + node.nodeSize
              anchors.push(Decoration.node(pos, pos + node.nodeSize, active
                ? { id: `note-heading-${index++}`, class: 'is-active-heading', 'data-heading-marker': '#'.repeat(level) }
                : { id: `note-heading-${index++}` }))
            }
          })
          return DecorationSet.create(state.doc, anchors)
        },
      },
    })]
  },
})

const Finder = Extension.create({
  name: 'zloftFind',
  addProseMirrorPlugins() {
    return [new Plugin<DecorationSet>({
      key: finderKey,
      state: {
        init: () => DecorationSet.empty,
        apply(transaction, previous) {
          return transaction.getMeta(finderKey) ?? previous.map(transaction.mapping, transaction.doc)
        },
      },
      props: { decorations: state => finderKey.getState(state) },
    })]
  },
})

function localImage(path: string) {
  return Image.extend({
    addNodeView() {
      return ReactNodeViewRenderer(function LocalImage({ node }: NodeViewProps) {
        const { src, alt } = node.attrs as { src: string; alt: string | null }
        const [url, setUrl] = useState('')
        const [failed, setFailed] = useState(false)
        const [zoomed, setZoomed] = useState(false)
        useEffect(() => {
          let active = true
          setUrl('')
          setFailed(false)
          Promise.resolve().then(() => {
            if (!src || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) throw new Error('外部图片')
            return api.image(path, decodeURIComponent(src))
          }).then(data => { if (active) setUrl(data) })
            .catch(() => { if (active) setFailed(true) })
          return () => { active = false }
        }, [src])
        return (
          <NodeViewWrapper className="note-image">
            {url
              ? <>
                <img
                  src={url}
                  alt={alt ?? ''}
                  title="点击放大查看"
                  onClick={() => setZoomed(true)}
                  onError={() => { setUrl(''); setFailed(true) }}
                />
                {zoomed && <ImageLightbox src={url} alt={alt ?? ''} onClose={() => setZoomed(false)} />}
              </>
              : <span>{failed ? (alt || '图片无法预览') : '正在加载图片…'}</span>}
          </NodeViewWrapper>
        )
      })
    },
  })
}

const HeadingKeys = Extension.create({
  name: 'typoraHeadings',
  addKeyboardShortcuts() {
    return {
      'Mod-0': () => this.editor.commands.setParagraph(),
      'Mod-1': () => this.editor.commands.setHeading({ level: 1 }),
      'Mod-2': () => this.editor.commands.setHeading({ level: 2 }),
      'Mod-3': () => this.editor.commands.setHeading({ level: 3 }),
      'Mod-4': () => this.editor.commands.setHeading({ level: 4 }),
      'Mod-5': () => this.editor.commands.setHeading({ level: 5 }),
      'Mod-6': () => this.editor.commands.setHeading({ level: 6 }),
    }
  },
})

function updateHeadings(editor: Editor): Heading[] {
  const headings: Heading[] = []
  let index = 0
  editor.state.doc.descendants(node => {
    if (node.type.name !== 'heading') return
    const heading = { id: 'note-heading-' + index++, text: node.textContent, level: Number(node.attrs.level) }
    if (heading.text.trim()) headings.push(heading)
  })
  return headings
}

function markMatches(editor: Editor, matches: Match[], current: number) {
  const decorations = matches.map((match, index) => Decoration.inline(
    match.from,
    match.to,
    { class: index === current ? 'find-match current-match' : 'find-match' },
  ))
  editor.view.dispatch(editor.state.tr.setMeta(finderKey, DecorationSet.create(editor.state.doc, decorations)))
}

function getMatches(editor: Editor, query: string) {
  const matches: Match[] = []
  if (!query) return matches
  editor.state.doc.descendants((node, position) => {
    if (!node.isTextblock) return
    const text = node.textBetween(0, node.content.size, undefined, '\ufffc')
    for (const match of literalMatches(text, query)) {
      matches.push({ from: position + 1 + match.from, to: position + 1 + match.to })
    }
    return false
  })
  return matches
}

function decodeLocalLink(link: string) {
  return decodeURIComponent(link.split('#')[0].split('?')[0])
}

function getEditorSelectedChunks(editor: Editor) {
  const { doc, selection } = editor.state
  const ranges = selection.ranges.filter(range => range.$from.pos < range.$to.pos)
  return ranges.length ? ranges.map(range => doc.textBetween(range.$from.pos, range.$to.pos, ' ', ' ')) : undefined
}

export default function NoteEditor(props: Props) {
  const { path } = props
  const original = useMemo(() => new TextDecoder().decode(props.bytes), [props.bytes])
  const isServerManifest = path.startsWith('@servers/')
  const protectedSplit = useMemo(
    () => (isServerManifest ? splitProtectedFrontmatter(original) : null),
    [isServerManifest, original],
  )
  const protectedPrefix = protectedSplit?.prefix ?? ''
  const editableOriginal = protectedSplit ? protectedSplit.body : original
  const serverFrontmatterBroken = isServerManifest && !protectedSplit
  const originalRequiresSource = useMemo(
    () => serverFrontmatterBroken || requiresSource(editableOriginal),
    [serverFrontmatterBroken, editableOriginal],
  )
  const savedView = useMemo(() => noteViewMemory.get(path), [path])
  const [source, setSource] = useState(originalRequiresSource || !!savedView?.source)
  const [previewOnly, setPreviewOnly] = useState(originalRequiresSource)
  const visualParser = useMemo(createMarkdownParser, [path])
  const [markdown, setMarkdown] = useState(editableOriginal)
  const [find, setFind] = useState(false)
  const [query, setQuery] = useState('')
  const [currentMatch, setCurrentMatch] = useState(0)
  const [replacing, setReplacing] = useState(false)
  const [replacement, setReplacement] = useState('')
  const [linkDialog, setLinkDialog] = useState(false)
  const [link, setLink] = useState('')
  const [linkError, setLinkError] = useState('')
  const [workbook, setWorkbook] = useState('')
  const [calloutMenu, setCalloutMenu] = useState(false)
  const calloutPresence = usePresence(calloutMenu, 90)
  const [formatBarOpen, setFormatBarOpen] = useState(readFormatBarOpen)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; origin: string } | null>(null)
  const contextMenuState = useClosingValue(contextMenu, 90)
  const [tableBarPos, setTableBarPos] = useState<{ top: number; left: number } | null>(null)
  const tableBarState = useClosingValue(tableBarPos, 90)
  const findPresence = usePresence(find, 100)
  const modeRef = useRef<HTMLDivElement>(null)
  useSlidingIndicator(modeRef, source ? 'source' : 'visual')
  const input = useRef<HTMLInputElement>(null)
  const filePicker = useRef<HTMLInputElement>(null)
  const sourceEditor = useRef<SourceEditorHandle>(null)
  const noteScrollRef = useRef<HTMLDivElement>(null)
  const notePageRef = useRef<HTMLDivElement>(null)
  const restoringVisualScroll = useRef(false)
  const currentText = useRef(editableOriginal)
  const sourceEdited = useRef(originalRequiresSource)
  const initialSourceCaret = useMemo(() => {
    if (savedView?.sourceCaret !== undefined) return savedView.sourceCaret
    if (protectedSplit) return 0
    const fm = splitProtectedFrontmatter(editableOriginal)
    return fm ? fm.prefix.length : 0
  }, [savedView, protectedSplit, editableOriginal])
  const sourceCaret = useRef(initialSourceCaret)
  const callbacks = useRef(props)
  callbacks.current = props
  const addingFiles = useRef(false)
  const receiveFiles = useRef<(files: File[]) => void>(() => {})
  const [revision, redraw] = useState(0)
  const [visualSelection, setVisualSelection] = useState<string[]>()
  const [sourceSelection, setSourceSelection] = useState<string[]>()
  const textForCount = useDeferredValue(currentText.current)
  const selectedForCount = useDeferredValue(source ? sourceSelection : visualSelection)
  const wordCount = useMemo(() => countMarkdownWords(textForCount), [textForCount])
  const selectedWordCount = useMemo(
    () => countWordChunks(selectedForCount, source ? countMarkdownWords : countWords),
    [selectedForCount, source],
  )
  const sourceMatches = useMemo(() => source && find && query
    ? literalMatches(markdown.replace(/\r\n?/g, '\n'), query)
    : [], [source, find, query, markdown])
  const activeSourceMatch = sourceMatches[currentMatch] ?? sourceMatches[0]

  function saveText(text: string) {
    if (text === currentText.current) return
    currentText.current = text
    const fullText = protectedPrefix ? joinProtectedFrontmatter(protectedPrefix, text) : text
    callbacks.current.onChange(() => encoder.encode(fullText))
  }

  function updateSource(text: string) {
    setMarkdown(text)
    sourceEdited.current = true
    saveText(text)
  }

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        underline: false,
        codeBlock: false,
        link: { openOnClick: false, autolink: true },
      }),
      CodeBlockLowlight.extend({
        addNodeView() {
          return ReactNodeViewRenderer(CodeBlockView, {
            contentDOMElementTag: 'code',
            stopEvent({ event }) {
              const target = event.target as HTMLElement | null
              return Boolean(target?.closest('.code-floating-tools, .mermaid-floating-tools, .mermaid-preview'))
            },
          })
        },
        renderMarkdown(node, helpers) {
          const content = helpers.renderChildren(node.content ?? [])
          let longest = 2
          for (const match of content.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
          const fence = '`'.repeat(longest + 1)
          return `${fence}${node.attrs?.language ?? ''}\n${content}\n${fence}`
        },
      }).configure({ lowlight: codeHighlight }),
      Underline,
      TyporaHighlight,
      Markdown.configure({ marked: visualParser, markedOptions: { gfm: true } }),
      TableKit.configure({ table: { resizable: false } }),
      TaskList,
      TaskItem.configure({ nested: true, HTMLAttributes: { 'data-type': 'taskItem' } }),
      localImage(path),
      Finder,
      HeadingAnchors,
      HeadingKeys,
      TyporaCallouts,
      TyporaKeyboard,
    ],
    editable: !originalRequiresSource && !props.readOnly,
    content: originalRequiresSource ? '' : editableOriginal,
    contentType: 'markdown',
    editorProps: {
      attributes: {
        'aria-label': 'Markdown 正文',
        spellcheck: 'false',
        autocorrect: 'off',
        autocapitalize: 'off',
        class: 'markdown-body',
        'data-editor-focus': '',
      },
      handlePaste(view, event) {
        const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'))
        if (files.length) {
          event.preventDefault()
          receiveFiles.current(files)
          return true
        }
        const text = event.clipboardData?.getData('text/plain')?.trim() ?? ''
        const { from, to, empty } = view.state.selection
        if (!empty && text && isPasteableUrl(text)) {
          const linkMark = view.state.schema.marks.link
          if (linkMark) {
            event.preventDefault()
            view.dispatch(view.state.tr.addMark(from, to, linkMark.create({ href: text })))
            return true
          }
        }
        return false
      },
    },
    onCreate: ({ editor }) => { callbacks.current.onOutline(updateHeadings(editor)) },
    onUpdate: ({ editor, transaction }) => {
      if (!editor.isEditable || !transaction.docChanged) return
      saveText(editor.getMarkdown())
      callbacks.current.onOutline(updateHeadings(editor))
      setVisualSelection(getEditorSelectedChunks(editor))
      redraw(value => value + 1)
    },
    onSelectionUpdate: ({ editor }) => {
      setVisualSelection(getEditorSelectedChunks(editor))
      redraw(value => value + 1)
    },
  }, [path])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    editor.setEditable(!props.readOnly && !previewOnly && !source, false)
    if (props.readOnly) {
      setCalloutMenu(false)
      setContextMenu(null)
    }
  }, [editor, props.readOnly, previewOnly, source])

  useEffect(() => {
    saveFormatBarOpen(formatBarOpen)
  }, [formatBarOpen])

  useEffect(() => {
    if (!calloutMenu && !contextMenu) return
    const dismiss = () => {
      setCalloutMenu(false)
      setContextMenu(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss()
    }
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', onKey)
    }
  }, [calloutMenu, contextMenu])

  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed || source || previewOnly || props.readOnly || !editor.isActive('table')) {
      setTableBarPos(null)
      return
    }
    const updatePosition = () => {
      const page = notePageRef.current
      if (!page || editor.isDestroyed) return
      try {
        const dom = editor.view.domAtPos(editor.state.selection.from).node
        const element = dom instanceof HTMLElement ? dom : dom.parentElement
        const wrapper = element?.closest<HTMLElement>('.tableWrapper')
        if (!wrapper) {
          setTableBarPos(null)
          return
        }
        const pageRect = page.getBoundingClientRect()
        const tableRect = wrapper.getBoundingClientRect()
        setTableBarPos({
          top: Math.max(8, tableRect.top - pageRect.top - 34),
          left: Math.max(0, tableRect.left - pageRect.left),
        })
      } catch {
        setTableBarPos(null)
      }
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    return () => window.removeEventListener('resize', updatePosition)
  }, [editor, source, previewOnly, props.readOnly, revision, props.scale])

  useEffect(() => {
    if (!editor || originalRequiresSource) return
    const frame = requestAnimationFrame(() => editor.commands.focus('start', { scrollIntoView: false }))
    return () => cancelAnimationFrame(frame)
  }, [editor, originalRequiresSource])

  receiveFiles.current = (files: File[]) => {
    if (!editor || callbacks.current.readOnly || (!source && previewOnly) || !files.length || addingFiles.current) return
    addingFiles.current = true
    callbacks.current.onAttachment(true)
    void (async () => {
      for (const file of files) {
        if (file.size > 30 * 1024 * 1024) throw new Error('单个附件暂时支持 30 MB 以内的文件。')
        const url = await api.attachment(path, file)
        const isImage = /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(url)
        const label = (file.name || '截图').replace(/[\[\]\n]/g, '')
        if (source) {
          sourceEditor.current?.insertLine(`${isImage ? '!' : ''}[${label}](${url})`)
        } else if (!editor.isDestroyed) {
          if (isImage) editor.chain().focus().setImage({ src: url, alt: label }).run()
          else editor.chain().focus().insertContent({
            type: 'text',
            text: label,
            marks: [{ type: 'link', attrs: { href: url } }],
          }).run()
        }
      }
    })().catch(callbacks.current.onError).finally(() => {
      addingFiles.current = false
      callbacks.current.onAttachment(false)
    })
  }

  useEffect(() => {
    if (!editor || source || props.target) return
    const saved = noteViewMemory.get(path)?.visual
    const container = noteScrollRef.current
    if (!saved || !container) return
    restoringVisualScroll.current = true
    container.scrollTop = saved.top
    container.scrollLeft = saved.left
    let frame2 = 0
    const frame1 = requestAnimationFrame(() => {
      if (restoringVisualScroll.current) {
        container.scrollTop = saved.top
        container.scrollLeft = saved.left
      }
      frame2 = requestAnimationFrame(() => {
        if (restoringVisualScroll.current) {
          container.scrollTop = saved.top
          container.scrollLeft = saved.left
        }
        restoringVisualScroll.current = false
      })
    })
    return () => {
      cancelAnimationFrame(frame1)
      cancelAnimationFrame(frame2)
      restoringVisualScroll.current = false
    }
  }, [editor, source, path, props.target])

  function rememberNoteView(patch: Partial<{ source: boolean; visual: ScrollPosition; sourceScroll: ScrollPosition; sourceCaret: number }>) {
    noteViewMemory.set(path, { ...noteViewMemory.get(path), ...patch })
  }

  function switchSource(next = !source) {
    if (!editor || source === next || addingFiles.current) return
    setCurrentMatch(0)
    setCalloutMenu(false)
    setContextMenu(null)
    setSource(next)
    rememberNoteView({ source: next })
    if (next) {
      editor.setEditable(false, false)
      setMarkdown(currentText.current)
      setSourceSelection(undefined)
      callbacks.current.onOutline([])
      return
    }

    sourceCaret.current = sourceEditor.current?.caret() ?? sourceCaret.current
    rememberNoteView({ sourceCaret: sourceCaret.current })
    const text = currentText.current
    let readOnly = requiresSource(text)
    if (sourceEdited.current) {
      try {
        editor.commands.setContent(readOnly ? markdownPreview(text) : text, { contentType: 'markdown', emitUpdate: false })
        sourceEdited.current = false
      } catch {
        readOnly = true
        editor.commands.setContent({
          type: 'doc',
          content: [{ type: 'codeBlock', ...(text ? { content: [{ type: 'text', text }] } : {}) }],
        }, { emitUpdate: false })
      }
    }
    setPreviewOnly(readOnly)
    if (readOnly) setReplacing(false)
    editor.setEditable(!readOnly && !props.readOnly, false)
    setSourceSelection(undefined)
    setVisualSelection(getEditorSelectedChunks(editor))
    requestAnimationFrame(() => {
      callbacks.current.onOutline(updateHeadings(editor))
      if (!readOnly) editor.commands.focus(undefined, { scrollIntoView: false })
    })
  }

  const matches = find && query && editor ? (source ? sourceMatches : getMatches(editor, query)) : []
  const index = Math.min(currentMatch, Math.max(0, matches.length - 1))
  const { from, to } = matches[index] ?? {}

  useEffect(() => {
    if (!editor) return
    const refresh = () => {
      const visible = find && !source ? getMatches(editor, query) : []
      markMatches(editor, visible, Math.min(currentMatch, visible.length - 1))
    }
    refresh()
  }, [editor, find, query, currentMatch, source, markdown, editor?.state.doc])

  useEffect(() => {
    if (!editor || from === undefined || to === undefined) return
    const frame = requestAnimationFrame(() => {
      if (source) sourceEditor.current?.reveal(from, to)
      else editor.view.dom.querySelector('.current-match')?.scrollIntoView({ block: 'center' })
    })
    return () => cancelAnimationFrame(frame)
  }, [editor, from, to, source, props.target])

  useEffect(() => {
    if (!editor || props.target?.location.kind !== 'text') return
    const keyword = props.target.query
    if (!source && !getMatches(editor, keyword).length && literalMatches(currentText.current, keyword).length) {
      switchSource(true)
    }
    setFind(true)
    setReplacing(false)
    setQuery(keyword)
    setCurrentMatch(0)
  }, [editor, props.target])

  function closeFind() {
    setFind(false)
    if (source) sourceEditor.current?.focus()
    else if (editor) {
      const match = matches[index]
      if (match) editor.commands.setTextSelection(match)
      editor.commands.focus(undefined, { scrollIntoView: false })
    }
  }

  function nextMatch(step: number) {
    if (matches.length) setCurrentMatch((index + step + matches.length) % matches.length)
  }

  function replaceMatches(all: boolean) {
    if (!editor || (!source && previewOnly) || !matches.length) return
    const selection = all ? matches : [matches[index]]
    if (source) sourceEditor.current?.replace(selection, replacement)
    else {
      const transaction = editor.state.tr
      for (const { from, to } of [...selection].reverse()) transaction.insertText(replacement, from, to)
      editor.view.dispatch(closeHistory(transaction))
    }
    const repeated = literalMatches(replacement, query).length
    setCurrentMatch(all || index === matches.length - 1 ? 0 : index + repeated)
  }

  function startFind(replace = false) {
    if (replace && !source && previewOnly) switchSource(true)
    setFind(true)
    setReplacing(replace)
    requestAnimationFrame(() => {
      const field = replace && query ? input.current?.closest('.document-find')?.querySelector<HTMLInputElement>('[aria-label="替换为"]') : input.current
      field?.focus()
      field?.select()
    })
  }

  useFindShortcut(startFind)

  function openLinkDialog() {
    if (source || previewOnly || !editor) return
    setLink(editor.getAttributes('link').href ?? '')
    setWorkbook('')
    setLinkError('')
    setLinkDialog(true)
  }

  const listen = useRef<(event: KeyboardEvent) => void>(() => {})
  listen.current = event => {
    if (!(event.metaKey || event.ctrlKey) || event.shiftKey || linkDialog || event.isComposing || document.querySelector('dialog[open]')) return
    if (event.altKey) {
      if (!editor || source || previewOnly) return
      const commands: Record<string, () => boolean> = {
        KeyC: () => editor.chain().focus().toggleCodeBlock().run(),
        KeyT: () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
        KeyQ: () => editor.chain().focus().toggleBlockquote().run(),
        KeyO: () => editor.chain().focus().toggleOrderedList().run(),
        KeyU: () => editor.chain().focus().toggleBulletList().run(),
      }
      const command = commands[event.code]
      if (command) {
        event.preventDefault()
        command()
      }
      return
    }
    if (event.code === 'Slash' || event.key === '/') {
      // CodeMirror also binds Cmd+/ to toggle comments.
      event.preventDefault()
      event.stopPropagation()
      switchSource()
      return
    }
    if (event.key.toLowerCase() === 'k' && !source) { event.preventDefault(); openLinkDialog() }
  }
  useEffect(() => {
    const handler = (event: KeyboardEvent) => listen.current(event)
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [])

  function applyLink(event: FormEvent) {
    event.preventDefault()
    if (!editor) return
    const href = workbook ? toRelativeLink(path, workbook) : link.trim()
    if (/^(?!https?:|mailto:)[a-z][a-z0-9+.-]*:/i.test(href)) {
      setLinkError('链接须使用 HTTPS、电子邮件地址或笔记库内的相对路径。')
      return
    }
    if (!href) editor.chain().focus().extendMarkRange('link').unsetLink().run()
    else if (editor.state.selection.empty && !editor.isActive('link')) {
      editor.chain().focus().insertContent({
        type: 'text',
        text: workbook ? displayName(workbook) : href,
        marks: [{ type: 'link', attrs: { href } }],
      }).run()
    } else {
      editor.chain().focus().extendMarkRange('link').setLink({ href }).run()
    }
    setLinkDialog(false)
  }

  if (!editor) return <div className="center-state">正在加载编辑器…</div>
  const chain = () => editor.chain().focus()
  const canFormat = !source && !previewOnly && !props.readOnly
  const activeTableAlign = canFormat && editor.isActive('table') ? getTableColumnAlign(editor) : null
  const toggleAlign = (align: TableAlign) => {
    setTableColumnAlign(editor, activeTableAlign === align ? null : align)
    redraw(value => value + 1)
  }
  const insertMermaid = () => {
    chain().insertContent({
      type: 'codeBlock',
      attrs: { language: 'mermaid' },
      content: [{ type: 'text', text: MERMAID_TEMPLATE }],
    }).run()
  }

  return (
    <section className="editor-pane">
      <div className={`editor-toolbar typora-toolbar ${canFormat && !formatBarOpen ? 'is-compact' : ''}`} role="toolbar" aria-label="Markdown 工具栏">
        {canFormat && formatBarOpen && <span className="typora-format-group">
          <button title={shortcut('撤销  ⌘Z')} aria-label="撤销" onClick={() => chain().undo().run()}><Undo2 size={14} /></button>
          <button title={shortcut('重做  ⌘⇧Z')} aria-label="重做" onClick={() => chain().redo().run()}><Redo2 size={14} /></button>
          <i />
          <button title={shortcut('一级标题  ⌘1')} aria-label="一级标题" aria-pressed={editor.isActive('heading', { level: 1 })} onClick={() => chain().toggleHeading({ level: 1 }).run()}><Heading1 size={15} /></button>
          <button title={shortcut('二级标题  ⌘2')} aria-label="二级标题" aria-pressed={editor.isActive('heading', { level: 2 })} onClick={() => chain().toggleHeading({ level: 2 }).run()}><Heading2 size={15} /></button>
          <button title={shortcut('三级标题  ⌘3')} aria-label="三级标题" aria-pressed={editor.isActive('heading', { level: 3 })} onClick={() => chain().toggleHeading({ level: 3 }).run()}><Heading3 size={15} /></button>
          <i />
          <button title={shortcut('加粗  ⌘B')} aria-label="加粗" aria-pressed={editor.isActive('bold')} onClick={() => chain().toggleBold().run()}><Bold size={14} /></button>
          <button title={shortcut('斜体  ⌘I')} aria-label="斜体" aria-pressed={editor.isActive('italic')} onClick={() => chain().toggleItalic().run()}><Italic size={14} /></button>
          <button title={shortcut('下划线  ⌘U')} aria-label="下划线" aria-pressed={editor.isActive('underline')} onClick={() => chain().toggleUnderline().run()}><UnderlineIcon size={14} /></button>
          <button title="删除线" aria-label="删除线" aria-pressed={editor.isActive('strike')} onClick={() => chain().toggleStrike().run()}><Strikethrough size={14} /></button>
          <button title={shortcut('高亮 ==文字==  ⌘⇧H')} aria-label="高亮" aria-pressed={editor.isActive('highlight')} onClick={() => chain().toggleHighlight().run()}><Highlighter size={14} /></button>
          <button title="行内代码" aria-label="行内代码" aria-pressed={editor.isActive('code')} onClick={() => chain().toggleCode().run()}><Code size={14} /></button>
          <i />
          <button title={shortcut('无序列表  ⌘⌥U')} aria-label="无序列表" aria-pressed={editor.isActive('bulletList')} onClick={() => chain().toggleBulletList().run()}><List size={15} /></button>
          <button title={shortcut('有序列表  ⌘⌥O')} aria-label="有序列表" aria-pressed={editor.isActive('orderedList')} onClick={() => chain().toggleOrderedList().run()}><ListOrdered size={15} /></button>
          <button title="待办列表" aria-label="待办列表" aria-pressed={editor.isActive('taskList')} onClick={() => chain().toggleTaskList().run()}><ListChecks size={15} /></button>
          <button title={shortcut('引用  ⌘⌥Q')} aria-label="引用" aria-pressed={editor.isActive('blockquote')} onClick={() => chain().toggleBlockquote().run()}><Quote size={14} /></button>
          <div className="tool-menu" onPointerDown={event => event.stopPropagation()}>
            <button title="插入提示块 (> [!NOTE])" aria-label="插入提示块" aria-expanded={calloutMenu} onClick={() => setCalloutMenu(open => !open)}><Info size={14} /></button>
            {calloutPresence.present && <div className={`popover callout-menu${calloutPresence.closing ? ' is-closing' : ''}`}>
              {calloutKinds.map(kind => (
                <button key={kind} type="button" onClick={() => { insertCallout(editor, kind); setCalloutMenu(false) }}>
                  <span className={`callout-dot callout-dot-${kind}`} />
                  <span>{CALLOUT_META[kind].label}</span>
                  <kbd>[!{CALLOUT_META[kind].tag}]</kbd>
                </button>
              ))}
            </div>}
          </div>
          <button title={shortcut('代码块  ⌘⌥C')} aria-label="代码块" aria-pressed={editor.isActive('codeBlock')} onClick={() => chain().toggleCodeBlock().run()}><Code2 size={15} /></button>
          <button title="插入 Mermaid 图表" aria-label="插入 Mermaid 图表" onClick={insertMermaid}><Workflow size={15} /></button>
          <button title={shortcut('表格  ⌘⌥T')} aria-label="表格" aria-pressed={editor.isActive('table')} onClick={() => {
            if (!editor.isActive('table')) chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
          }}><Table2 size={15} /></button>
          <button title="分隔线" aria-label="分隔线" onClick={() => chain().setHorizontalRule().run()}><Minus size={14} /></button>
          <button title={shortcut('插入链接  ⌘K')} aria-label="插入链接" onClick={openLinkDialog}><Link2 size={15} /></button>
        </span>}
        {((source && !props.readOnly) || (canFormat && formatBarOpen)) && (
          <button title="插入附件" aria-label="插入附件" onClick={() => filePicker.current?.click()}><Paperclip size={15} /></button>
        )}
        <input ref={filePicker} type="file" hidden multiple onChange={event => {
          receiveFiles.current(Array.from(event.currentTarget.files ?? []))
          event.currentTarget.value = ''
        }} />
        {props.readOnly && <span className="toolbar-readonly-hint" title="只读模式 · 点击顶部「只读」标签可切换回可编辑">只读模式 · 点击顶部标签可切换</span>}
        <div className="toolbar-space" />
        {canFormat && (
          <button
            className="toolbar-toggle-btn"
            title={formatBarOpen ? '收起格式栏（纯纸面模式）' : '展开格式栏'}
            aria-label={formatBarOpen ? '收起格式栏' : '展开格式栏'}
            onClick={() => { setFormatBarOpen(open => !open); setCalloutMenu(false) }}
          >
            <ChevronUp size={14} className="chevron-icon" data-flip={!formatBarOpen ? 'true' : undefined} />
            {!formatBarOpen && <span>格式栏</span>}
          </button>
        )}
        <WrapButton {...props.textWrap} />
        <button title={shortcut('查找当前笔记  ⌘F')} aria-label="查找当前笔记" onClick={() => startFind()}><Search size={15} /></button>
        <div className="markdown-mode has-sliding-pill" ref={modeRef} role="group" aria-label="Markdown 编辑模式">
          <span className="sliding-pill" aria-hidden="true" />
          <button title={shortcut('切换到可视模式  ⌘/')} aria-label="可视模式" aria-pressed={!source} onClick={() => switchSource(false)}>可视</button>
          <button title={shortcut('切换到源码模式  ⌘/')} aria-label="源码模式" aria-pressed={source} onClick={() => switchSource(true)}><Braces size={14} />源码</button>
        </div>
      </div>
      {findPresence.present && <FindBar input={input} query={query} index={index} count={matches.length}
        closing={findPresence.closing}
        onChange={value => { setQuery(value); setCurrentMatch(0) }}
        onNext={nextMatch} onClose={closeFind}
        replacement={replacing && !props.readOnly && (source || !previewOnly) ? {
          value: replacement, canReplace: matches.length > 0, canReplaceAll: matches.length > 0,
          onChange: setReplacement, onReplace: replaceMatches,
        } : undefined} />}
      <div ref={noteScrollRef} className={source ? 'note-scroll source-workspace' : 'note-scroll'} data-wrap={props.textWrap.wrap}
        onScroll={event => {
          setContextMenu(null)
          if (source || restoringVisualScroll.current) return
          const el = event.currentTarget
          if (el.clientHeight > 0) rememberNoteView({ visual: { top: el.scrollTop, left: el.scrollLeft } })
        }}
        onWheel={() => { restoringVisualScroll.current = false }}
        onDragOver={event => {
        if (!props.readOnly && (source || !previewOnly) && event.dataTransfer.types.includes('Files')) event.preventDefault()
      }} onDrop={event => {
        if (props.readOnly) return
        const files = Array.from(event.dataTransfer.files)
        if (files.length) { event.preventDefault(); receiveFiles.current(files) }
      }}>
        <div ref={notePageRef} className={source ? 'note-page source-page' : 'note-page'}>
          {protectedPrefix && (
            <p className="source-hint server-manifest-notice">
              服务器连接元数据（YAML 头部）已受保护，编辑正文时会自动保留；如需修改 IP、端口或密码，请点击左侧服务器条目旁的编辑图标。
            </p>
          )}
          {serverFrontmatterBroken && (
            <p className="source-hint server-manifest-warning" role="alert">
              此服务器清单的 YAML 头部格式异常，暂无法在侧边栏识别。请确保第 1 行为 <code>---</code> 并包含结束 <code>---</code> 与 <code>host</code> 字段，或点击右上角「历史版本」恢复。
            </p>
          )}
          {!source && !props.readOnly && previewOnly && <p className="source-hint">可视预览 · 切换到「源码」可编辑并保留原有格式。</p>}
          {source && <SourceEditor matches={sourceMatches} matchIndex={index} text={markdown} wrap={props.textWrap.wrap} readOnly={props.readOnly} scale={props.scale} editorRef={sourceEditor}
            selection={activeSourceMatch ? { anchor: activeSourceMatch.from, head: activeSourceMatch.to } : { anchor: sourceCaret.current }}
            initialScroll={activeSourceMatch || props.target ? undefined : noteViewMemory.get(path)?.sourceScroll}
            onScrollChange={pos => rememberNoteView({ sourceScroll: pos, sourceCaret: sourceEditor.current?.caret() ?? sourceCaret.current })}
            onChange={updateSource} onSelectionChange={setSourceSelection} onPasteFiles={receiveFiles.current} />}
          {canFormat && tableBarState.rendered && (
            <div
              className={`table-floating-bar${tableBarState.closing ? ' is-closing' : ''}`}
              role="toolbar"
              aria-label="表格操作"
              style={{ transform: `translate3d(${tableBarState.rendered.left}px, ${tableBarState.rendered.top}px, 0)` }}
              onMouseDown={event => event.preventDefault()}
            >
              <button type="button" title="下方插入行" onClick={() => chain().addRowAfter().run()}><Plus size={12.5} />行</button>
              <button type="button" title="右侧插入列" onClick={() => chain().addColumnAfter().run()}><Plus size={12.5} />列</button>
              <i />
              <button type="button" title="当前列左对齐" aria-pressed={activeTableAlign === 'left'} onClick={() => toggleAlign('left')}><AlignLeft size={13} /></button>
              <button type="button" title="当前列居中对齐" aria-pressed={activeTableAlign === 'center'} onClick={() => toggleAlign('center')}><AlignCenter size={13} /></button>
              <button type="button" title="当前列右对齐" aria-pressed={activeTableAlign === 'right'} onClick={() => toggleAlign('right')}><AlignRight size={13} /></button>
              <i />
              <button type="button" title="删除当前行" onClick={() => chain().deleteRow().run()}>删行</button>
              <button type="button" title="删除当前列" onClick={() => chain().deleteColumn().run()}>删列</button>
              <button type="button" className="danger-text" title="删除整个表格" onClick={() => chain().deleteTable().run()}><Trash2 size={12.5} /></button>
            </div>
          )}
          <div hidden={source}
            onContextMenu={event => {
              if (!canFormat) return
              const target = event.target as HTMLElement | null
              if (target?.closest('.code-floating-tools, .mermaid-floating-tools')) return
              event.preventDefault()
              setCalloutMenu(false)
              setContextMenu(contextMenuLayout(event.clientX, event.clientY, 212, 380))
            }}
            onClick={event => {
            const anchor = (event.target as HTMLElement).closest('a')
            if (!anchor) return
            event.preventDefault()
            const href = anchor.getAttribute('href') ?? ''
            if (!href || /^\w+:/.test(href) || href.startsWith('//')) {
              if (/^(https?:\/\/|mailto:)/i.test(href)) void api.openExternal(href).catch(callbacks.current.onError)
              return
            }
            if (href.startsWith('#')) {
              const title = decodeURIComponent(href.slice(1))
              const heading = updateHeadings(editor).find(heading => heading.text === title || heading.text.toLowerCase().replace(/\s+/g, '-') === title)
              if (heading) document.getElementById(heading.id)?.scrollIntoView({ behavior: scrollBehavior() })
              return
            }
            Promise.resolve().then(() => api.openLink(path, decodeLocalLink(href)))
              .then(file => { if (file) callbacks.current.onOpen(file) })
              .catch(callbacks.current.onError)
          }}>
            <EditorContent editor={editor} />
          </div>
        </div>
      </div>
      {contextMenuState.rendered && canFormat && (
        <div
          className={`popover context-popover note-context-menu${contextMenuState.closing ? ' is-closing' : ''}`}
          style={{
            left: contextMenuState.rendered.x,
            top: contextMenuState.rendered.y,
            '--popover-origin': contextMenuState.rendered.origin,
          } as CSSProperties}
          onPointerDown={event => event.stopPropagation()}
        >
          {!editor.state.selection.empty && <>
            <button type="button" onClick={() => { chain().toggleBold().run(); setContextMenu(null) }}><Bold size={13} />加粗<kbd>{shortcut('⌘B')}</kbd></button>
            <button type="button" onClick={() => { chain().toggleItalic().run(); setContextMenu(null) }}><Italic size={13} />斜体<kbd>{shortcut('⌘I')}</kbd></button>
            <button type="button" onClick={() => { chain().toggleHighlight().run(); setContextMenu(null) }}><Highlighter size={13} />高亮<kbd>{shortcut('⌘⇧H')}</kbd></button>
            <button type="button" onClick={() => { chain().toggleCode().run(); setContextMenu(null) }}><Code size={13} />行内代码</button>
            <button type="button" onClick={() => { setContextMenu(null); openLinkDialog() }}><Link2 size={13} />设置链接<kbd>{shortcut('⌘K')}</kbd></button>
            <button type="button" onClick={() => { chain().unsetAllMarks().run(); setContextMenu(null) }}><Eraser size={13} />清除格式</button>
            <hr />
          </>}
          {editor.isActive('table') && <>
            <button type="button" onClick={() => { chain().addRowBefore().run(); setContextMenu(null) }}><Plus size={13} />上方插入行</button>
            <button type="button" onClick={() => { chain().addRowAfter().run(); setContextMenu(null) }}><Plus size={13} />下方插入行</button>
            <button type="button" onClick={() => { chain().addColumnBefore().run(); setContextMenu(null) }}><Plus size={13} />左侧插入列</button>
            <button type="button" onClick={() => { chain().addColumnAfter().run(); setContextMenu(null) }}><Plus size={13} />右侧插入列</button>
            <button type="button" onClick={() => { toggleAlign('left'); setContextMenu(null) }}><AlignLeft size={13} />当前列左对齐</button>
            <button type="button" onClick={() => { toggleAlign('center'); setContextMenu(null) }}><AlignCenter size={13} />当前列居中</button>
            <button type="button" onClick={() => { toggleAlign('right'); setContextMenu(null) }}><AlignRight size={13} />当前列右对齐</button>
            <button type="button" onClick={() => { chain().deleteRow().run(); setContextMenu(null) }}>删除当前行</button>
            <button type="button" onClick={() => { chain().deleteColumn().run(); setContextMenu(null) }}>删除当前列</button>
            <button type="button" className="danger-text" onClick={() => { chain().deleteTable().run(); setContextMenu(null) }}><Trash2 size={13} />删除表格</button>
            <hr />
          </>}
          <button type="button" onClick={() => { chain().setParagraph().run(); setContextMenu(null) }}><Pilcrow size={13} />正文段落<kbd>{shortcut('⌘0')}</kbd></button>
          <button type="button" onClick={() => { chain().toggleHeading({ level: 1 }).run(); setContextMenu(null) }}><Heading1 size={13} />一级标题<kbd>{shortcut('⌘1')}</kbd></button>
          <button type="button" onClick={() => { chain().toggleHeading({ level: 2 }).run(); setContextMenu(null) }}><Heading2 size={13} />二级标题<kbd>{shortcut('⌘2')}</kbd></button>
          <button type="button" onClick={() => { chain().toggleHeading({ level: 3 }).run(); setContextMenu(null) }}><Heading3 size={13} />三级标题<kbd>{shortcut('⌘3')}</kbd></button>
          <hr />
          <button type="button" onClick={() => { chain().toggleTaskList().run(); setContextMenu(null) }}><ListChecks size={13} />待办列表</button>
          <button type="button" onClick={() => { chain().toggleBlockquote().run(); setContextMenu(null) }}><Quote size={13} />引用<kbd>{shortcut('⌘⌥Q')}</kbd></button>
          <button type="button" onClick={() => { insertCallout(editor, 'note'); setContextMenu(null) }}><Info size={13} />提示块 (Note)</button>
          <button type="button" onClick={() => { chain().toggleCodeBlock().run(); setContextMenu(null) }}><Code2 size={13} />代码块<kbd>{shortcut('⌘⌥C')}</kbd></button>
          <button type="button" onClick={() => { insertMermaid(); setContextMenu(null) }}><Workflow size={13} />Mermaid 图表</button>
          {!editor.isActive('table') && (
            <button type="button" onClick={() => { chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(); setContextMenu(null) }}><Table2 size={13} />插入表格<kbd>{shortcut('⌘⌥T')}</kbd></button>
          )}
          <button type="button" onClick={() => { chain().setHorizontalRule().run(); setContextMenu(null) }}><Minus size={13} />分隔线</button>
        </div>
      )}
      <WordCount count={wordCount} selected={selectedWordCount} />
      {linkDialog && <Dialog title="插入链接" error={linkError} onClose={() => setLinkDialog(false)} onSubmit={applyLink}>
        <label className="field">链接<input {...NO_AUTOCORRECT} autoComplete="off" autoFocus value={link} onChange={event => { setLink(event.target.value); setWorkbook(''); setLinkError('') }} placeholder="输入地址或相对路径" /></label>
        {props.workbooks.length > 0 && <label className="field">或选择笔记库里的表格
          <select value={workbook} onChange={event => { setWorkbook(event.target.value); setLinkError('') }}>
            <option value="">选择表格</option>
            {props.workbooks.map(entry => <option value={entry.path} key={entry.path}>{entry.path}</option>)}
          </select>
        </label>}
        <div className="dialog-actions"><button type="button" className="secondary" onClick={() => setLinkDialog(false)}>取消</button><button className="primary">应用</button></div>
      </Dialog>}
    </section>
  )
}
