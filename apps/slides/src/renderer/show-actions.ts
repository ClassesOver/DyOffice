import { mergeSlideUpdate } from '../shared/slide-update'
/**
 * Slide-show tab actions extracted from App.tsx: starting shows,
 * presenter view, custom shows, rehearsal timings, and hiding slides.
 * Functions take the ActionCtx built fresh per call.
 */
import type { ActionCtx } from './action-context'
import { recordedSlides } from './narration/encode'
import type { NarrationTake } from './narration/use-recording'
import type { CustomShow, PresenterPlayback } from './slideshow-utils'
import { t } from './i18n/locale'

/** Instant black curtain under the upcoming show (body::after overlay): painted on the
 *  very next frame after the click, it hides the React mount + window-snap latency.
 *  SlideShowView lifts it once the show is revealed (and on unmount, for early exits). */
export function dropShowCurtain(): void {
  document.body.classList.add('show-curtain')
  window.slidesApi?.requestShowFullScreen?.()
}
export function liftShowCurtain(): void {
  document.body.classList.remove('show-curtain')
}

type ShowMode = 'normal' | 'rehearse' | 'record' | 'presenter' | CustomShow

async function launchShow(ctx: ActionCtx, fromStart: boolean, mode: ShowMode): Promise<void> {
  if (ctx.slides.length === 0 || ctx.slideShow || ctx.presenter) return
  if (ctx.editing || ctx.editingCell) {
    const ready = await ctx.prepareEditedShow()
    if (!ready || ready.slides.length === 0 || ready.slideShow || ready.presenter) return
    ctx = ready
  }
  const order = typeof mode === 'object'
    ? mode.slideIndices.filter(index => index >= 0 && index < ctx.slides.length)
    : undefined
  if (order?.length === 0) {
    ctx.setStatus(t('appStatusCustomShowEmpty'))
    return
  }
  const first = ctx.slides.findIndex(slide => !slide.hidden)
  const startAt = order?.[0] ?? (fromStart ? Math.max(0, first) : ctx.current)
  dropShowCurtain()
  ctx.setCtxMenu(null)
  if (mode === 'presenter') ctx.setPresenter({ startAt })
  else if (mode === 'record') ctx.setSlideShow({ startAt, record: true })
  else if (mode === 'rehearse') ctx.setSlideShow({ startAt, rehearse: true })
  else ctx.setSlideShow(order ? { startAt, customOrder: order } : { startAt })
}

export function startSlideShow(ctx: ActionCtx, fromStart: boolean): Promise<void> {
  return launchShow(ctx, fromStart, 'normal')
}

export function exitSlideShow(ctx: ActionCtx, lastIndex: number): void {
  ctx.setSlideShow(null)
  ctx.setCurrent(lastIndex)
}

/** Play a custom show: only its included slides (filtering out-of-range indexes stale after deletions) */
export function playCustomShow(ctx: ActionCtx, show: CustomShow): Promise<void> {
  return launchShow(ctx, true, show)
}

/** Rehearsal timing: show from the start and record each slide's dwell time */
export function startRehearseShow(ctx: ActionCtx): Promise<void> {
  return launchShow(ctx, true, 'rehearse')
}

/** Rehearsal ended: stash per-slide seconds; after exiting the show, prompt "save?" */
export function onRehearseDone(ctx: ActionCtx, perPageSec: number[]): void {
  if (perPageSec.some((s) => s > 0)) ctx.setPendingRehearse(perPageSec)
}

/** Save rehearsal timings: write each slide's dwell seconds as auto-advance times (<p:transition advTm>, milliseconds) */
export async function saveRehearseTimings(ctx: ActionCtx): Promise<void> {
  if (!ctx.pendingRehearse) return
  const times = ctx.pendingRehearse
    .map((sec, i) => ({ slideIndex: i, ms: sec * 1000 }))
    .filter((t) => t.ms > 0)
  let ok = false
  try {
    ok = await window.slidesApi.setAdvanceTimes({ times })
  } catch {
    ok = false
  }
  if (!ok) {
    ctx.setStatus(t('appStatusSaveFailed', { error: 'Rehearsal timings. Please retry.' }))
    return
  }
  ctx.setPendingRehearse(null)
  ctx.setDirty(true)
  ctx.setStatus(t('appStatusRehearseSaved', { count: times.length }))
}

export function startRecordShow(ctx: ActionCtx, fromStart: boolean): Promise<void> {
  return launchShow(ctx, fromStart, 'record')
}

/** Recording ended: once the microphone stops, prompt "keep the recording?" */
export function onRecordDone(ctx: ActionCtx, take: Promise<NarrationTake | null>): void {
  void take.then((recorded) => {
    if (recorded && recorded.endMs > 0) ctx.setPendingRecording(recorded)
  })
}

/** Keep the recording: each recorded slide gets its narration and its time as advance time */
export async function saveRecording(ctx: ActionCtx): Promise<boolean> {
  const take = ctx.pendingRecording
  if (!take) return false
  try {
    const slides = await recordedSlides(take.audio, take.marks, take.endMs)
    const all = slides.length > 0 ? await window.slidesApi.saveRecording({ slides }) : null
    if (!all) throw new Error('the recording was not saved')
    ctx.setSlides(all)
    ctx.setDirty(true)
    ctx.setPendingRecording(null)
    ctx.setStatus(t('appStatusRecordSaved', { count: slides.length }))
    return true
  } catch {
    return false
  }
}

export async function clearNarration(ctx: ActionCtx, all: boolean): Promise<void> {
  const indexes = all ? ctx.slides.map((_, i) => i) : [ctx.current]
  try {
    const updated = await window.slidesApi.clearNarration(indexes)
    if (!updated) return
    ctx.setSlides(updated)
    ctx.setDirty(true)
    ctx.setStatus(t('appStatusNarrationCleared'))
  } catch {
    ctx.setStatus(t('appStatusSaveFailed', { error: t('appStatusRecordFailed') }))
  }
}

/** Presenter view (single-window version, entry aligned with the show) */
export function startPresenterView(ctx: ActionCtx, fromStart: boolean): Promise<void> {
  return launchShow(ctx, fromStart, 'presenter')
}

export function exitPresenterView(ctx: ActionCtx, lastIndex: number): void {
  ctx.setPresenter(null)
  ctx.setCurrent(lastIndex)
}

/** "Switch to normal show" inside presenter view: seamlessly turns into a full-screen show in this window */
export function switchPresenterToShow(ctx: ActionCtx, lastIndex: number, playback: PresenterPlayback): void {
  ctx.setPresenter(null)
  ctx.setCurrent(lastIndex)
  ctx.setSlideShow({ startAt: lastIndex, playback })
}

/** Hide/unhide a thumbnail selection as one undo step; the selection stays put */
export async function setSlidesHidden(
  ctx: ActionCtx,
  indexes: number[],
  hidden: boolean,
): Promise<void> {
  const sel = [...new Set(indexes)].filter((i) => ctx.slides[i])
  if (!sel.length) return
  const r = await window.slidesApi.setSlidesHidden({ slideIndexes: sel, hidden })
  if (!r) return
  ctx.setSlides((current) => mergeSlideUpdate(current, r))
  ctx.setDirty(true)
  if (sel.length === 1) {
    const page = sel[0]! + 1
    ctx.setStatus(
      hidden ? t('appStatusSlideHidden', { page }) : t('appStatusSlideUnhidden', { page }),
    )
  } else {
    const count = sel.length
    ctx.setStatus(
      hidden ? t('appStatusSlidesHidden', { count }) : t('appStatusSlidesUnhidden', { count }),
    )
  }
}
