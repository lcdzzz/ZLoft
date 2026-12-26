import { AlertCircle, Check, Copy, Maximize2, Minus, Plus, RotateCcw, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { api } from './api'
import { prefersReducedMotion } from './motion'
import { formatMermaidError, renderMermaid, useDocumentThemeName, type MermaidRenderOutput } from './mermaidRender'

export interface MermaidDiagramState {
  status: 'empty' | 'loading' | 'ready' | 'error'
  diagramType?: string
  error?: string
  output?: MermaidRenderOutput
}

type Props = {
  source: string
  debounceMs?: number
  emptyHint?: string
  className?: string
  onDoubleClick?: () => void
  onStateChange?: (state: MermaidDiagramState) => void
}

function handleSvgLinkClick(event: ReactMouseEvent<HTMLDivElement>) {
  const anchor = (event.target as HTMLElement | null)?.closest('a')
  if (!anchor) return
  const href = anchor.getAttribute('href') || anchor.getAttribute('xlink:href') || ''
  if (!href) return
  event.preventDefault()
  if (/^(https?:\/\/|mailto:)/i.test(href)) {
    void api.openExternal(href).catch(() => {})
  }
}

export function MermaidDiagram({
  source,
  debounceMs = 200,
  emptyHint = '输入 Mermaid 语法以实时预览图表',
  className = '',
  onDoubleClick,
  onStateChange,
}: Props) {
  const themeName = useDocumentThemeName()
  const trimmed = source.trim()
  const [output, setOutput] = useState<MermaidRenderOutput | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(Boolean(trimmed))
  const firstRender = useRef(true)
  const onStateChangeRef = useRef(onStateChange)
  onStateChangeRef.current = onStateChange

  useEffect(() => {
    if (!trimmed) {
      setOutput(null)
      setError('')
      setLoading(false)
      onStateChangeRef.current?.({ status: 'empty' })
      firstRender.current = false
      return
    }

    let cancelled = false
    const delay = firstRender.current ? 0 : debounceMs
    firstRender.current = false
    setLoading(true)

    const timer = window.setTimeout(() => {
      void renderMermaid(trimmed, themeName).then(rendered => {
        if (cancelled) return
        setOutput(rendered)
        setError('')
        setLoading(false)
        onStateChangeRef.current?.({
          status: 'ready',
          diagramType: rendered.diagramType,
          output: rendered,
        })
      }).catch(err => {
        if (cancelled) return
        const message = formatMermaidError(err)
        setError(message)
        setLoading(false)
        onStateChangeRef.current?.({
          status: 'error',
          error: message,
        })
      })
    }, delay)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [trimmed, themeName, debounceMs])

  if (!trimmed) {
    return (
      <div className={`mermaid-canvas is-empty ${className}`.trim()} onDoubleClick={onDoubleClick}>
        <span className="mermaid-empty">{emptyHint}</span>
      </div>
    )
  }

  return (
    <div
      className={`mermaid-canvas ${error ? 'has-error' : ''} ${loading ? 'is-loading' : ''} ${className}`.trim()}
      onClick={handleSvgLinkClick}
      onDoubleClick={onDoubleClick}
    >
      {error && (
        <div className="mermaid-error" role="alert">
          <AlertCircle size={15} />
          <div className="mermaid-error-body">
            <strong>Mermaid 语法解析失败</strong>
            <pre>{error}</pre>
          </div>
        </div>
      )}
      {output ? (
        <div
          className={`mermaid-svg ${error ? 'is-stale' : ''}`}
          dangerouslySetInnerHTML={{ __html: output.svg }}
        />
      ) : loading ? (
        <div className="mermaid-loading">正在渲染 Mermaid 图表…</div>
      ) : null}
    </div>
  )
}

export function MermaidLightbox({
  output,
  source,
  onClose,
}: {
  output: MermaidRenderOutput
  source: string
  onClose: () => void
}) {
  const [zoom, setZoom] = useState(100)
  const [copied, setCopied] = useState<'none' | 'svg' | 'source'>('none')
  const [closing, setClosing] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<number | undefined>(undefined)

  const requestClose = useCallback(() => {
    if (closing) return
    if (prefersReducedMotion()) {
      onClose()
      return
    }
    setClosing(true)
    if (dialogRef.current) dialogRef.current.inert = true
    closeTimer.current = window.setTimeout(onClose, 110)
  }, [closing, onClose])

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => {
      window.clearTimeout(closeTimer.current)
      if (dialog?.open) dialog.close()
    }
  }, [])

  function adjustZoom(nextZoom: number) {
    const clamped = Math.min(300, Math.max(40, nextZoom))
    if (clamped === zoom) return
    const stage = stageRef.current
    if (stage && !prefersReducedMotion()) {
      const ratio = zoom / clamped
      stage.animate(
        [{ transform: `scale(${ratio})` }, { transform: 'scale(1)' }],
        { duration: 160, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      )
    }
    setZoom(clamped)
  }

  function copyText(text: string, kind: 'svg' | 'source') {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(kind)
      window.setTimeout(() => setCopied('none'), 1600)
    }).catch(() => {})
  }

  const displayWidth = Math.max(160, Math.round((output.width || 600) * (zoom / 100)))

  return createPortal(
    <dialog
      ref={dialogRef}
      className={`dialog mermaid-lightbox${closing ? ' is-closing' : ''}`}
      onCancel={event => {
        event.preventDefault()
        requestClose()
      }}
      onClick={event => {
        if (event.target === dialogRef.current) requestClose()
      }}
    >
      <div className="mermaid-lightbox-bar">
        <div className="mermaid-lightbox-title">
          <Maximize2 size={14} />
          <span>Mermaid 图表预览</span>
          {output.diagramType && <span className="mermaid-type-pill">{output.diagramType}</span>}
        </div>
        <div className="mermaid-lightbox-actions">
          <button type="button" title="缩小" aria-label="缩小" onClick={() => adjustZoom(zoom - 20)}>
            <Minus size={14} />
          </button>
          <span className="mermaid-zoom-label">{zoom}%</span>
          <button type="button" title="放大" aria-label="放大" onClick={() => adjustZoom(zoom + 20)}>
            <Plus size={14} />
          </button>
          <button type="button" title="重置缩放" aria-label="重置缩放" onClick={() => adjustZoom(100)}>
            <RotateCcw size={13} />
          </button>
          <i />
          <button type="button" className={copied === 'svg' ? 'is-copied-ok' : undefined} title="复制 SVG" onClick={() => copyText(output.svg, 'svg')}>
            {copied === 'svg' ? <span className="motion-pop"><Check size={13} /></span> : <Copy size={13} />}
            <span>{copied === 'svg' ? '已复制' : '复制 SVG'}</span>
          </button>
          <button type="button" className={copied === 'source' ? 'is-copied-ok' : undefined} title="复制源码" onClick={() => copyText(source, 'source')}>
            {copied === 'source' ? <span className="motion-pop"><Check size={13} /></span> : <Copy size={13} />}
            <span>{copied === 'source' ? '已复制' : '复制源码'}</span>
          </button>
          <button type="button" className="icon-close" title="关闭  Esc" aria-label="关闭" onClick={requestClose}>
            <X size={15} />
          </button>
        </div>
      </div>
      <div className="mermaid-lightbox-body" onClick={handleSvgLinkClick}>
        <div
          ref={stageRef}
          className="mermaid-lightbox-stage"
          style={{ width: `${displayWidth}px` }}
          dangerouslySetInnerHTML={{ __html: output.svg }}
        />
      </div>
    </dialog>,
    document.body,
  )
}
