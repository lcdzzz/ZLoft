import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react'
import { File, FileCode2, FileSpreadsheet, FileText, Folder, Image, Presentation, X } from 'lucide-react'
import type { Kind } from './api'
import { prefersReducedMotion } from './motion'

export const NO_AUTOCORRECT = {
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
} as const

export function KindIcon({ kind, size = 16 }: { kind: Kind; size?: number }) {
  if (kind === 'folder') return <Folder size={size} className="kind-folder" />
  if (kind === 'sheet') return <FileSpreadsheet size={size} className="kind-sheet" />
  if (kind === 'image') return <Image size={size} />
  if (kind === 'office') return <Presentation size={size} />
  if (kind === 'text') return <FileCode2 size={size} />
  if (kind === 'file') return <File size={size} />
  return <FileText size={size} className={kind === 'note' ? 'kind-note' : undefined} />
}

export function Dialog({ title, children, onClose, onSubmit, error, wide = false, variant = 'default' }: {
  title: string
  children: ReactNode
  onClose: () => void
  onSubmit?: (event: FormEvent) => void
  error?: string
  wide?: boolean
  variant?: 'default' | 'palette'
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const [closing, setClosing] = useState(false)
  const closingTimer = useRef<number | undefined>(undefined)

  const exitMs = variant === 'palette' ? 80 : 100

  const requestClose = useCallback(() => {
    if (closing) return
    if (prefersReducedMotion()) {
      closeRef.current()
      return
    }
    setClosing(true)
    if (ref.current) ref.current.inert = true
    closingTimer.current = window.setTimeout(() => {
      closeRef.current()
    }, exitMs)
  }, [closing, exitMs])

  useEffect(() => {
    const dialog = ref.current!
    if (!dialog.open) dialog.showModal()
    const field = dialog.querySelector<HTMLElement>('input:checked') ?? dialog.querySelector<HTMLElement>('input, textarea, select')
    field?.focus()
    return () => {
      window.clearTimeout(closingTimer.current)
      if (dialog.open) dialog.close()
    }
  }, [])

  const classes = [
    'dialog',
    wide ? 'dialog--wide' : '',
    variant === 'palette' ? 'dialog--palette' : '',
    closing ? 'is-closing' : '',
  ].filter(Boolean).join(' ')

  return (
    <dialog
      ref={ref}
      className={classes}
      aria-labelledby={titleId}
      onClick={event => { if (event.target === event.currentTarget) requestClose() }}
      onCancel={event => { event.preventDefault(); requestClose() }}
    >
      <div className="dialog-inner">
        <header className="dialog-header">
          <h2 id={titleId}>{title}</h2>
          <button aria-label="关闭" className="icon-button" type="button" onClick={requestClose}><X size={17} /></button>
        </header>
        {error && <div className="dialog-error" key={error} role="alert">{error}</div>}
        {onSubmit ? <form onSubmit={onSubmit}>{children}</form> : children}
      </div>
    </dialog>
  )
}
