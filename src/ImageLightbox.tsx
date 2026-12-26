import { Image as ImageIcon, Minus, Plus, RotateCcw, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { prefersReducedMotion } from './motion'

export default function ImageLightbox({
  src,
  alt,
  onClose,
}: {
  src: string
  alt: string
  onClose: () => void
}) {
  const [zoom, setZoom] = useState(100)
  const [baseWidth, setBaseWidth] = useState(0)
  const [closing, setClosing] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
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
    const img = imgRef.current
    if (img && !prefersReducedMotion() && baseWidth > 0) {
      const ratio = zoom / clamped
      img.animate(
        [{ transform: `scale(${ratio})` }, { transform: 'scale(1)' }],
        { duration: 160, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      )
    }
    setZoom(clamped)
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className={`dialog mermaid-lightbox image-lightbox${closing ? ' is-closing' : ''}`}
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
          <ImageIcon size={14} />
          <span>{alt || '图片预览'}</span>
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
          <button type="button" className="icon-close" title="关闭  Esc" aria-label="关闭" onClick={requestClose}>
            <X size={15} />
          </button>
        </div>
      </div>
      <div className="mermaid-lightbox-body" ref={bodyRef}>
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          className="image-lightbox-img"
          onLoad={event => {
            const available = (bodyRef.current?.clientWidth ?? window.innerWidth * 0.85) - 56
            setBaseWidth(Math.min(event.currentTarget.naturalWidth, Math.max(240, available)))
          }}
          style={baseWidth
            ? { width: `${Math.round(baseWidth * (zoom / 100))}px`, maxWidth: 'none' }
            : { maxWidth: '100%' }}
        />
      </div>
    </dialog>,
    document.body,
  )
}
