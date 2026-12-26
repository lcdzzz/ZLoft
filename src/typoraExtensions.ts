import { Extension, Mark, markInputRule, markPasteRule, mergeAttributes, type Editor } from '@tiptap/core'
import { Plugin, TextSelection } from '@tiptap/pm/state'
import { TableMap } from '@tiptap/pm/tables'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    highlight: {
      setHighlight: () => ReturnType
      toggleHighlight: () => ReturnType
      unsetHighlight: () => ReturnType
    }
  }
}

export type CalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'
export type TableAlign = 'left' | 'center' | 'right'

export const CALLOUT_META: Record<CalloutKind, { label: string; tag: string; iconSvg: string }> = {
  note: {
    label: '提示',
    tag: 'NOTE',
    iconSvg: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.5"/><path d="M8 7.2v3.6"/><circle cx="8" cy="4.8" r=".7" fill="currentColor" stroke="none"/></svg>',
  },
  tip: {
    label: '技巧',
    tag: 'TIP',
    iconSvg: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 12.2h4M6.6 14h2.8M5.2 10.2c-.8-.8-1.4-1.9-1.4-3.2a4.2 4.2 0 1 1 8.4 0c0 1.3-.6 2.4-1.4 3.2-.5.5-.8 1.1-.9 1.8H6.1c-.1-.7-.4-1.3-.9-1.8z"/></svg>',
  },
  important: {
    label: '重要',
    tag: 'IMPORTANT',
    iconSvg: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2 13.8 8 8 13.8 2.2 8 8 2.2z"/><path d="M8 5.4v3.2"/><circle cx="8" cy="10.8" r=".7" fill="currentColor" stroke="none"/></svg>',
  },
  warning: {
    label: '注意',
    tag: 'WARNING',
    iconSvg: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 2.9 1.8 12.2a.9.9 0 0 0 .8 1.3h10.8a.9.9 0 0 0 .8-1.3L8.8 2.9a.9.9 0 0 0-1.6 0z"/><path d="M8 6.1v3.2"/><circle cx="8" cy="11.3" r=".7" fill="currentColor" stroke="none"/></svg>',
  },
  caution: {
    label: '警告',
    tag: 'CAUTION',
    iconSvg: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><polygon points="5.2 1.8 10.8 1.8 14.2 5.2 14.2 10.8 10.8 14.2 5.2 14.2 1.8 10.8 1.8 5.2"/><path d="M8 5.2v3.6"/><circle cx="8" cy="11.1" r=".7" fill="currentColor" stroke="none"/></svg>',
  },
}

const CALLOUT_PATTERN = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=\s|$)/i

export function parseCalloutHeader(text: string): { kind: CalloutKind; markerLength: number } | null {
  const match = CALLOUT_PATTERN.exec(text)
  if (!match) return null
  return {
    kind: match[1].toLowerCase() as CalloutKind,
    markerLength: match[0].length,
  }
}

export const TyporaHighlight = Mark.create({
  name: 'highlight',
  addOptions() {
    return { HTMLAttributes: { class: 'md-highlight' } }
  },
  parseHTML() {
    return [{ tag: 'mark' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['mark', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), 0]
  },
  parseMarkdown(token, helpers) {
    return helpers.applyMark(this.name || 'highlight', helpers.parseInline(token.tokens || []))
  },
  renderMarkdown(node, helpers) {
    return `==${helpers.renderChildren(node)}==`
  },
  markdownTokenizer: {
    name: 'highlight',
    level: 'inline',
    start(src) {
      return src.indexOf('==')
    },
    tokenize(src, _tokens, lexer) {
      if (!src.startsWith('==') || src.startsWith('===')) return
      const delimiters = /\\[\s\S]|`+|==/g
      delimiters.lastIndex = 2
      let match = delimiters.exec(src)
      while (match) {
        if (match[0].startsWith('`')) {
          const codeSpan = /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/.exec(src.slice(match.index))
          if (codeSpan) delimiters.lastIndex = match.index + codeSpan[0].length
        } else if (!match[0].startsWith('\\')) {
          const text = src.slice(2, match.index)
          if (!text || text.includes('\n')) return
          return {
            type: 'highlight',
            raw: src.slice(0, delimiters.lastIndex),
            text,
            tokens: lexer.inlineTokens(text),
          }
        }
        match = delimiters.exec(src)
      }
    },
  },
  addCommands() {
    return {
      setHighlight: () => ({ commands }) => commands.setMark(this.name),
      toggleHighlight: () => ({ commands }) => commands.toggleMark(this.name),
      unsetHighlight: () => ({ commands }) => commands.unsetMark(this.name),
    }
  },
  addKeyboardShortcuts() {
    return {
      'Mod-Shift-h': () => this.editor.commands.toggleHighlight(),
      'Mod-Shift-H': () => this.editor.commands.toggleHighlight(),
    }
  },
  addInputRules() {
    return [
      markInputRule({
        find: /(?<!=)==([^=\n]+)==$/,
        type: this.type,
      }),
    ]
  },
  addPasteRules() {
    return [
      markPasteRule({
        find: /(?<!=)==([^=\n]+)==(?!=)/g,
        type: this.type,
      }),
    ]
  },
})

function createCalloutLabel(kind: CalloutKind) {
  const meta = CALLOUT_META[kind]
  const badge = document.createElement('span')
  badge.className = `callout-title callout-title-${kind}`
  badge.contentEditable = 'false'
  badge.innerHTML = `${meta.iconSvg}<span>${meta.label}</span>`
  return badge
}

export const TyporaCallouts = Extension.create({
  name: 'typoraCallouts',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          decorations(state) {
            const decorations: Decoration[] = []
            const { from: selFrom, to: selTo } = state.selection

            state.doc.descendants((node, pos) => {
              if (node.type.name !== 'blockquote') return
              const firstChild = node.firstChild
              if (!firstChild || firstChild.type.name !== 'paragraph') return
              const parsed = parseCalloutHeader(firstChild.textContent)
              if (!parsed) return

              decorations.push(
                Decoration.node(pos, pos + node.nodeSize, {
                  class: `callout callout-${parsed.kind}`,
                  'data-callout': parsed.kind,
                }),
              )

              const firstTextNode = firstChild.firstChild
              if (!firstTextNode?.isText) return
              const markerFrom = pos + 2
              const markerTo = markerFrom + parsed.markerLength
              if (markerTo > pos + 1 + firstChild.nodeSize - 1) return

              const cursorTouchingMarker = selFrom <= markerTo && selTo >= markerFrom
              if (cursorTouchingMarker) {
                decorations.push(
                  Decoration.inline(markerFrom, markerTo, {
                    class: 'callout-marker-editing',
                  }),
                )
              } else {
                decorations.push(
                  Decoration.inline(markerFrom, markerTo, {
                    class: 'callout-marker-hidden',
                  }),
                )
                decorations.push(
                  Decoration.widget(markerFrom, () => createCalloutLabel(parsed.kind), {
                    side: -1,
                    key: `callout-${pos}-${parsed.kind}`,
                  }),
                )
              }
            })

            return DecorationSet.create(state.doc, decorations)
          },
        },
      }),
    ]
  },
})

export function insertCallout(editor: Editor, kind: CalloutKind = 'note') {
  const tag = CALLOUT_META[kind].tag
  return editor.chain().focus().insertContent({
    type: 'blockquote',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: `[!${tag}]` }],
      },
      {
        type: 'paragraph',
      },
    ],
  }).run()
}

export const TyporaKeyboard = Extension.create({
  name: 'typoraKeyboard',
  addKeyboardShortcuts() {
    return {
      Tab: () => {
        const { state, view } = this.editor
        const { $from, from, to } = state.selection
        if ($from.parent.type.name !== 'codeBlock') return false
        const tr = state.tr
        if (from === to) {
          tr.insertText('  ', from, to)
          view.dispatch(tr)
          return true
        }
        const blockStart = $from.start()
        const text = $from.parent.textContent
        const relFrom = from - blockStart
        const relTo = to - blockStart
        const lineStart = text.lastIndexOf('\n', Math.max(0, relFrom - 1)) + 1
        const selectedSegment = text.slice(lineStart, relTo)
        const indented = selectedSegment.replace(/^/gm, '  ')
        tr.insertText(indented, blockStart + lineStart, to)
        const addedLines = indented.length - selectedSegment.length
        tr.setSelection(TextSelection.create(tr.doc, from + 2, to + addedLines))
        view.dispatch(tr)
        return true
      },
      'Shift-Tab': () => {
        const { state, view } = this.editor
        const { $from, from, to } = state.selection
        if ($from.parent.type.name !== 'codeBlock') return false
        const blockStart = $from.start()
        const text = $from.parent.textContent
        const relFrom = from - blockStart
        const relTo = to - blockStart
        const lineStart = text.lastIndexOf('\n', Math.max(0, relFrom - 1)) + 1
        const segmentEnd = from === to
          ? (() => {
              const nextNewline = text.indexOf('\n', relFrom)
              return nextNewline < 0 ? text.length : nextNewline
            })()
          : relTo
        const segment = text.slice(lineStart, segmentEnd)
        let firstLineRemoved = 0
        let totalRemoved = 0
        const outdented = segment.replace(/^( {1,2}|\t)/gm, (match, _group, offset) => {
          if (offset === 0) firstLineRemoved = match.length
          totalRemoved += match.length
          return ''
        })
        if (totalRemoved === 0) return true
        const tr = state.tr.insertText(outdented, blockStart + lineStart, blockStart + segmentEnd)
        const nextFrom = Math.max(blockStart + lineStart, from - firstLineRemoved)
        const nextTo = from === to ? nextFrom : Math.max(nextFrom, to - totalRemoved)
        tr.setSelection(TextSelection.create(tr.doc, nextFrom, nextTo))
        view.dispatch(tr)
        return true
      },
      'Mod-a': () => {
        const { state, view } = this.editor
        const { $from, from, to } = state.selection
        if ($from.parent.type.name !== 'codeBlock') return false
        const start = $from.start()
        const end = $from.end()
        if (from === start && to === end) return false
        view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, start, end)))
        return true
      },
      'Mod-Enter': () => {
        const { state, view } = this.editor
        const { $from } = state.selection
        let exitDepth = -1
        for (let depth = $from.depth; depth >= 1; depth -= 1) {
          const name = $from.node(depth).type.name
          if (name === 'codeBlock' || name === 'blockquote' || name === 'table') {
            exitDepth = depth
            if (name === 'table' || name === 'blockquote') break
          }
        }
        if (exitDepth < 0) return false
        const afterPos = $from.after(exitDepth)
        const paragraph = state.schema.nodes.paragraph.create()
        const tr = state.tr.insert(afterPos, paragraph)
        tr.setSelection(TextSelection.near(tr.doc.resolve(afterPos + 1)))
        view.dispatch(tr.scrollIntoView())
        return true
      },
    }
  },
})

export function isPasteableUrl(text: string): boolean {
  const trimmed = text.trim()
  return /^https?:\/\/[^\s<>"']+$/i.test(trimmed)
}

function findEnclosingTable(editor: Editor) {
  const { $from } = editor.state.selection
  let tableDepth = -1
  let cellDepth = -1
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const name = $from.node(depth).type.name
    if (cellDepth < 0 && (name === 'tableCell' || name === 'tableHeader')) cellDepth = depth
    if (name === 'table') {
      tableDepth = depth
      break
    }
  }
  if (tableDepth < 0 || cellDepth < 0) return null
  return {
    table: $from.node(tableDepth),
    tablePos: $from.before(tableDepth),
    cellPos: $from.before(cellDepth),
  }
}

export function getTableColumnAlign(editor: Editor): TableAlign | null {
  const info = findEnclosingTable(editor)
  if (!info) return null
  const cell = editor.state.doc.nodeAt(info.cellPos)
  const align = cell?.attrs?.align
  return align === 'left' || align === 'center' || align === 'right' ? align : null
}

export function setTableColumnAlign(editor: Editor, align: TableAlign | null): boolean {
  const info = findEnclosingTable(editor)
  if (!info) return false
  const map = TableMap.get(info.table)
  const relCellPos = info.cellPos - (info.tablePos + 1)
  const cellRect = map.findCell(relCellPos)
  const tr = editor.state.tr
  const seen = new Set<number>()
  for (let row = 0; row < map.height; row += 1) {
    const pos = map.map[row * map.width + cellRect.left]
    if (seen.has(pos)) continue
    seen.add(pos)
    const absPos = info.tablePos + 1 + pos
    const cell = tr.doc.nodeAt(absPos)
    if (!cell) continue
    tr.setNodeMarkup(absPos, undefined, { ...cell.attrs, align })
  }
  editor.view.dispatch(tr)
  return true
}
