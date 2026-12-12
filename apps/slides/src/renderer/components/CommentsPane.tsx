/**
 * Comments pane (right side) — current page's comment list + create/delete.
 * The source of truth lives in the main process (the pptx comments part); this only displays and
 * sends back intents. The list is owned by App (refreshed after page switch/add/delete), keeping
 * the ribbon badge in sync.
 */
import React, { useEffect, useMemo, useReducer, useRef } from 'react'
import type { SlideComment } from '../../shared/ipc'
import { useImeEnterGuard } from '@genoffice/ui'
import { useI18n } from '../i18n/locale'
import { IconComment, IconSidebarCollapse } from './icons'

/** The editor owns drafts so switching slides or closing the pane preserves unfinished text. */
export function useSlideCommentDraft(documentEpoch: number, slideKey: string | number, onAdd: (text: string) => Promise<boolean>) {
  const entries = useMemo(() => new Map<string | number, { text: string; posting: boolean }>(), [documentEpoch])
  const [, refresh] = useReducer((version: number) => version + 1, 0)
  const entry = entries.get(slideKey)
  function setText(text: string) {
    const posting = entries.get(slideKey)?.posting ?? false
    if (text || posting) entries.set(slideKey, { text, posting })
    else entries.delete(slideKey)
    refresh()
  }
  async function submit() {
    const draft = entries.get(slideKey)
    if (!draft || draft.posting || !draft.text.trim()) return
    draft.posting = true
    refresh()
    try {
      if (await onAdd(draft.text.trim()) && entries.get(slideKey) === draft) entries.delete(slideKey)
    } finally {
      const latest = entries.get(slideKey)
      if (latest) {
        latest.posting = false
        if (!latest.text) entries.delete(slideKey)
      }
      refresh()
    }
  }
  return { text: entry?.text ?? '', posting: entry?.posting ?? false, setText, submit }
}

interface Props {
  slideIndex: number
  comments: SlideComment[]
  /** Focus the input when it changes (the "new comment" entry increments it per click) */
  focusNonce?: number
  draft: ReturnType<typeof useSlideCommentDraft>
  onDelete: (c: SlideComment) => void
  onCollapse: () => void
}

/** dt (ISO) → local short time; returned as-is on parse failure. */
function fmtDt(dt: string, locale: string): string {
  const d = new Date(dt)
  if (Number.isNaN(d.getTime())) return dt
  return d.toLocaleString(locale, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function CommentsPane({
  slideIndex,
  comments,
  focusNonce,
  draft,
  onDelete,
  onCollapse,
}: Props) {
  const { t, dateLocale } = useI18n()
  const ime = useImeEnterGuard()
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (focusNonce) inputRef.current?.focus()
  }, [focusNonce])

  return (
    <aside className="comments-pane">
      <div className="ai-panel-header">
        <span className="ai-panel-title">{t('paneCommentsTitle', { n: slideIndex + 1 })}</span>
        <div className="ai-panel-header-actions">
          <button
            className="ai-header-btn"
            onClick={onCollapse}
            data-tip={t('paneCommentsCollapse')}
            aria-label={t('paneCommentsCollapse')}
          >
            <IconSidebarCollapse size={15} />
          </button>
        </div>
      </div>

      <div className="comments-list">
        {comments.length === 0 && (
          <div className="comments-empty">
            <IconComment size={22} />
            <p>{t('paneCommentsEmpty')}</p>
            <p className="comments-empty-sub">{t('paneCommentsEmptySub')}</p>
          </div>
        )}
        {comments.map((c) => (
          <div key={`${c.authorId}-${c.idx}`} className="comment-card">
            <div className="comment-head">
              <span className="comment-avatar">{(c.initials || c.author).slice(0, 2)}</span>
              <span className="comment-meta">
                <span className="comment-author">{c.author}</span>
                {c.dt && <span className="comment-time">{fmtDt(c.dt, dateLocale)}</span>}
              </span>
              <button
                className="comment-del"
                data-tip={t('paneCommentsDelete')}
                aria-label={t('paneCommentsDelete')}
                onClick={() => onDelete(c)}
              >
                ✕
              </button>
            </div>
            <div className="comment-text">{c.text}</div>
          </div>
        ))}
      </div>

      <div className="comment-new">
        <textarea
          ref={inputRef}
          rows={3}
          value={draft.text}
          placeholder={t('paneCommentsPlaceholder')}
          onChange={(e) => draft.setText(e.target.value)}
          onCompositionStart={ime.handleCompositionStart}
          onCompositionEnd={ime.handleCompositionEnd}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === 'Escape') && ime.isImeConfirm(e.nativeEvent)) {
              e.stopPropagation()
              return
            }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void draft.submit()
            }
          }}
        />
        <button className="btn-primary" disabled={draft.posting || !draft.text.trim()} onClick={draft.submit}>
          {t('paneCommentsPost')}
        </button>
      </div>
    </aside>
  )
}
