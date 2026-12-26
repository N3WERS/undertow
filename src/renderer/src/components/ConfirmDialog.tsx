import { useEffect, useRef } from 'react'
import type { JSX } from 'react'
import { useFocusTrap } from '../useFocusTrap'
import { IconClose, IconX } from './Icons'

interface Props {
  title: string
  text?: string
  confirmLabel: string
  cancelLabel?: string
  /** красная кнопка подтверждения для удаления */
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}

/**
 * Диалог подтверждения в стиле окна закрытия приложения.
 * Заменяет `window.confirm`, который выбивался из интерфейса и блокировал рендер.
 */
export default function ConfirmDialog({
  title,
  text,
  confirmLabel,
  cancelLabel = 'Отмена',
  danger = false,
  onConfirm,
  onCancel
}: Props): JSX.Element {
  const card = useRef<HTMLDivElement | null>(null)
  const primary = useRef<HTMLButtonElement | null>(null)
  useFocusTrap(card)

  useEffect(() => {
    primary.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onCancel()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onCancel])

  return (
    <div
      className="close-layer ui-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div className="close-card ui-surface ui-surface--raised" ref={card} role="dialog" aria-modal="true" aria-labelledby="confirm-title">
        <div className="close-halo" aria-hidden="true" />
        <div className="close-top">
          <span className="close-brand">
            <span className="close-dot" />
            Undertow
          </span>
          <button className="close-x ui-action ui-action--icon ui-action--compact" onClick={onCancel} title={cancelLabel} aria-label={cancelLabel}>
            <IconClose width={14} height={14} />
          </button>
        </div>

        <h2 className="close-title" id="confirm-title">
          {title}
        </h2>
        {text ? <p className="close-copy">{text}</p> : null}

        <div className="close-actions ui-action-row">
          <button className={danger ? 'close-danger ui-action ui-action--secondary ui-action--danger' : 'close-primary ui-action ui-action--primary'} onClick={onConfirm}>
            <IconX width={14} height={14} />
            {confirmLabel}
          </button>
        </div>
        <button ref={primary} className="close-cancel ui-action ui-action--secondary" onClick={onCancel}>
          {cancelLabel}
        </button>
        <div className="close-hint">
          <span>Esc</span> — {cancelLabel.toLowerCase()}
        </div>
      </div>
    </div>
  )
}
