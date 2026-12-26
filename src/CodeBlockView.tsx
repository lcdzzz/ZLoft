import type { DecorationSet } from '@tiptap/pm/view'
import { NodeViewContent, NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react'
import { Check, Code2, Copy, EyeOff, Maximize2 } from 'lucide-react'
import { useCallback, useState } from 'react'
import { codeLanguages } from './codeHighlight'
import { MermaidDiagram, MermaidLightbox, type MermaidDiagramState } from './MermaidDiagram'
import { isMermaidLanguage } from './mermaidRender'

function hasFindDecoration(decorations: ReactNodeViewProps['innerDecorations']): boolean {
  const set = decorations as DecorationSet | undefined
  if (!set || typeof set.find !== 'function') return false
  for (const decoration of set.find()) {
    const attrs = (decoration as { type?: { attrs?: { class?: string } } }).type?.attrs
    if (typeof attrs?.class === 'string' && attrs.class.includes('find-match')) return true
  }
  return false
}

export default function CodeBlockView({
  editor,
  node,
  getPos,
  updateAttributes,
  selectionInside,
  innerDecorations,
}: ReactNodeViewProps) {
  const language = typeof node.attrs.language === 'string' ? node.attrs.language : ''
  const isMermaid = isMermaidLanguage(language)
  const source = node.textContent
  const isEmpty = !source.trim()
  const editable = editor.isEditable
  const hasMatch = isMermaid && hasFindDecoration(innerDecorations)

  const [codeOpen, setCodeOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [diagramState, setDiagramState] = useState<MermaidDiagramState>({ status: isEmpty ? 'empty' : 'loading' })

  const showSource = !isMermaid
    || codeOpen
    || hasMatch
    || (editable && (Boolean(selectionInside) || isEmpty))

  const handleStateChange = useCallback((state: MermaidDiagramState) => {
    setDiagramState(state)
  }, [])

  function openSourceForEdit() {
    setCodeOpen(true)
    if (!editable) return
    const pos = typeof getPos === 'function' ? getPos() : undefined
    if (typeof pos === 'number') {
      requestAnimationFrame(() => {
        if (!editor.isDestroyed) editor.commands.focus(pos + 1)
      })
    }
  }

  function toggleSource() {
    if (showSource) {
      setCodeOpen(false)
      if (selectionInside && !editor.isDestroyed) {
        editor.commands.blur()
      }
      return
    }
    openSourceForEdit()
  }

  function copySource() {
    void navigator.clipboard?.writeText(source).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    }).catch(() => {})
  }

  return (
    <NodeViewWrapper
      className={isMermaid
        ? `mermaid-block ${showSource ? 'is-editing' : ''}`
        : `code-block-node ${selectionInside ? 'is-focused' : ''}`}
    >
      {isMermaid ? (
        <div
          key="floating-tools"
          className="mermaid-floating-tools"
          contentEditable={false}
          onMouseDown={event => event.stopPropagation()}
        >
          {diagramState.diagramType && <span className="mermaid-type-pill">{diagramState.diagramType}</span>}
          <button
            type="button"
            title={showSource ? '收起 Mermaid 源码' : editable ? '编辑 Mermaid 源码' : '查看 Mermaid 源码'}
            onClick={toggleSource}
          >
            {showSource ? <EyeOff size={13} /> : <Code2 size={13} />}
            <span>{showSource ? '收起' : editable ? '源码' : '查看'}</span>
          </button>
          <button type="button" className={copied ? 'is-copied-ok' : undefined} title="复制 Mermaid 源码" onClick={copySource}>
            {copied ? <span className="motion-pop"><Check size={13} /></span> : <Copy size={13} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
          {diagramState.output && (
            <button type="button" title="放大查看图表" onClick={() => setLightboxOpen(true)}>
              <Maximize2 size={13} />
            </button>
          )}
        </div>
      ) : (
        <div
          key="floating-tools"
          className={`code-floating-tools ${language ? 'has-lang' : ''}`}
          contentEditable={false}
          onMouseDown={event => event.stopPropagation()}
        >
          {editable ? (
            <select
              className="code-lang-pill"
              aria-label="代码块语言"
              value={language}
              onChange={event => updateAttributes({ language: event.target.value || null })}
            >
              <option value="">纯文本</option>
              {language && !codeLanguages.includes(language) && <option value={language}>{language}</option>}
              {codeLanguages.map(lang => <option key={lang} value={lang}>{lang}</option>)}
            </select>
          ) : language ? (
            <span className="code-lang-static">{language}</span>
          ) : null}
          <button type="button" className={`code-copy-btn${copied ? ' is-copied-ok' : ''}`} title="复制代码" onClick={copySource}>
            {copied ? <span className="motion-pop"><Check size={12.5} /></span> : <Copy size={12.5} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      )}

      <NodeViewContent<'pre'>
        key="code-content"
        as="pre"
        className={isMermaid
          ? (showSource ? 'mermaid-source' : 'mermaid-source is-collapsed')
          : (language ? `language-${language}` : undefined)}
        style={{ whiteSpace: undefined }}
      />

      {isMermaid ? (
        <div
          key="mermaid-preview"
          className="mermaid-preview"
          contentEditable={false}
          onMouseDown={event => event.stopPropagation()}
        >
          <MermaidDiagram
            source={source}
            emptyHint={editable ? '输入 Mermaid 语法，图表将实时渲染' : '空 Mermaid 代码块'}
            onDoubleClick={editable ? openSourceForEdit : undefined}
            onStateChange={handleStateChange}
          />
        </div>
      ) : null}

      {isMermaid && lightboxOpen && diagramState.output && (
        <MermaidLightbox
          output={diagramState.output}
          source={source}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </NodeViewWrapper>
  )
}
