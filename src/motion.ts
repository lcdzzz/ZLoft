import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth'
}

/**
 * Pause ambient decorative animations whenever the document is hidden/occluded.
 */
export function initVisibilityMotionPause() {
  if (typeof document === 'undefined') return () => {}
  const sync = () => {
    document.documentElement.dataset.windowHidden = document.hidden ? 'true' : 'false'
  }
  sync()
  document.addEventListener('visibilitychange', sync)
  return () => document.removeEventListener('visibilitychange', sync)
}

/**
 * Interruptible boolean presence hook for enter/exit transitions.
 * Immediately cancels exit if re-opened mid-flight; skips exit under reduced-motion.
 */
export function usePresence(open: boolean, exitMs = 100) {
  const [present, setPresent] = useState(open)
  const [closing, setClosing] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    window.clearTimeout(timerRef.current)
    if (open) {
      setPresent(true)
      setClosing(false)
      return
    }
    if (!present) return
    if (exitMs <= 0 || prefersReducedMotion()) {
      setPresent(false)
      setClosing(false)
      return
    }
    setClosing(true)
    timerRef.current = window.setTimeout(() => {
      setPresent(false)
      setClosing(false)
    }, exitMs)
    return () => window.clearTimeout(timerRef.current)
  }, [open, exitMs, present])

  return { present, closing }
}

/**
 * Retains the last non-null value during an interruptible exit transition.
 * Switching directly from value A to value B skips exit and swaps immediately.
 */
export function useClosingValue<T>(value: T | null, exitMs = 100): { rendered: T | null; closing: boolean } {
  const [rendered, setRendered] = useState<T | null>(value)
  const [closing, setClosing] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    window.clearTimeout(timerRef.current)
    if (value !== null) {
      setRendered(value)
      setClosing(false)
      return
    }
    if (rendered === null) return
    if (exitMs <= 0 || prefersReducedMotion()) {
      setRendered(null)
      setClosing(false)
      return
    }
    setClosing(true)
    timerRef.current = window.setTimeout(() => {
      setRendered(null)
      setClosing(false)
    }, exitMs)
    return () => window.clearTimeout(timerRef.current)
  }, [value, exitMs, rendered])

  return { rendered: value ?? rendered, closing: value === null && closing }
}

/**
 * Delays showing transient loading indicators so fast (<150ms) loads do not flash.
 */
export function useDelayedFlag(active: boolean, delayMs = 150): boolean {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (!active) {
      setShown(false)
      return
    }
    const timer = window.setTimeout(() => setShown(true), delayMs)
    return () => window.clearTimeout(timer)
  }, [active, delayMs])
  return active && shown
}

/**
 * Drives a shared macOS-style sliding pill indicator inside a fixed single-row segmented control.
 * Pure GPU transform + width driven via CSS variables; first paint snaps without flying in.
 */
export function useSlidingIndicator(
  containerRef: RefObject<HTMLElement | null>,
  activeKey: string | number | boolean,
  activeSelector = '.is-active, .active, [aria-pressed="true"], [aria-selected="true"]',
) {
  const readyRef = useRef(false)

  const sync = useCallback((animate: boolean) => {
    const container = containerRef.current
    if (!container) return
    const active = container.querySelector<HTMLElement>(activeSelector)
    if (!active) {
      container.dataset.pillVisible = 'false'
      return
    }
    const left = active.offsetLeft
    const top = active.offsetTop
    const width = active.offsetWidth
    const height = active.offsetHeight
    if (width <= 0 || height <= 0) return

    if (!animate) {
      container.dataset.pillAnimate = 'false'
    } else {
      container.dataset.pillAnimate = 'true'
    }
    container.style.setProperty('--pill-x', `${left}px`)
    container.style.setProperty('--pill-y', `${top}px`)
    container.style.setProperty('--pill-w', `${width}px`)
    container.style.setProperty('--pill-h', `${height}px`)
    container.dataset.pillVisible = 'true'
  }, [containerRef, activeSelector])

  useLayoutEffect(() => {
    const animate = readyRef.current && !prefersReducedMotion()
    sync(animate)
    if (!readyRef.current) {
      readyRef.current = true
      const frame = requestAnimationFrame(() => {
        const container = containerRef.current
        if (container) container.dataset.pillAnimate = 'true'
      })
      return () => cancelAnimationFrame(frame)
    }
  }, [activeKey, sync, containerRef])

  useEffect(() => {
    const container = containerRef.current
    if (!container || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => sync(false))
    observer.observe(container)
    return () => observer.disconnect()
  }, [containerRef, sync])
}

/**
 * Computes a truthful transform-origin for context menus so they open away from the pointer.
 */
export function contextMenuLayout(clientX: number, clientY: number, width = 204, height = 320) {
  const margin = 8
  const fitsRight = clientX + width + margin <= window.innerWidth
  const fitsBottom = clientY + height + margin <= window.innerHeight
  const x = fitsRight
    ? Math.max(margin, clientX)
    : Math.max(margin, Math.min(clientX - width, window.innerWidth - width - margin))
  const y = fitsBottom
    ? Math.max(margin, clientY)
    : Math.max(margin, Math.min(clientY - height, window.innerHeight - height - margin))
  const originX = clientX - x > width * 0.5 ? 'right' : 'left'
  const originY = clientY - y > height * 0.5 ? 'bottom' : 'top'
  return { x, y, origin: `${originY} ${originX}` }
}

/**
 * Triggers a transient CSS feedback animation class on click (e.g. refresh spin, swap turn).
 */
export function useTransientTrigger(durationMs = 460) {
  const [active, setActive] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  const trigger = useCallback(() => {
    if (prefersReducedMotion()) return
    window.clearTimeout(timerRef.current)
    setActive(false)
    requestAnimationFrame(() => {
      setActive(true)
      timerRef.current = window.setTimeout(() => setActive(false), durationMs)
    })
  }, [durationMs])

  useEffect(() => () => window.clearTimeout(timerRef.current), [])

  return [active, trigger] as const
}
