import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/cn'
import { useOverlayLock } from '@/lib/overlay'

interface InlineEditProps {
  value: string
  onCommit: (value: string) => void
  /** Called after saving or cancelling. */
  onDone: () => void
  label: string
  maxLength?: number
  className?: string
}

/** Text field that replaces a label in place: Enter or blur saves, Esc cancels. */
export function InlineEdit({ value, onCommit, onDone, label, maxLength = 40, className }: InlineEditProps) {
  const [draft, setDraft] = useState(value)
  const ref = useRef<HTMLInputElement>(null)
  const draftRef = useRef(value)
  const settled = useRef(false)
  const composing = useRef(false)

  // Keep native WebContentsViews detached while editing, matching other
  // overlays, so a view re-attaching can't steal focus from the field.
  useOverlayLock(true)

  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])

  const finish = (save: boolean) => {
    if (settled.current) return
    settled.current = true
    const next = draftRef.current
    if (save && next.trim() && next.trim() !== value) onCommit(next)
    onDone()
  }

  return (
    <input
      ref={ref}
      value={draft}
      maxLength={maxLength}
      aria-label={label}
      onChange={(event) => {
        draftRef.current = event.target.value
        setDraft(event.target.value)
      }}
      onCompositionStart={() => {
        composing.current = true
      }}
      onCompositionEnd={(event) => {
        composing.current = false
        draftRef.current = event.currentTarget.value
        setDraft(event.currentTarget.value)
      }}
      onBlur={() => finish(true)}
      onKeyDown={(event) => {
        if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Enter') {
          event.preventDefault()
          finish(true)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          finish(false)
        }
      }}
      className={cn(
        'h-7 w-full min-w-0 rounded-md border border-accent-600 bg-surface px-1.5 text-ink ring-3 ring-accent-100 outline-none',
        className
      )}
    />
  )
}
