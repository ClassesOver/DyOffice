import { useEffect, useMemo, useReducer } from 'react'
import type { RenderSlide } from '@genoffice/pptx-render'
import { animClassOf } from './animation-play'
import { loadShowData } from './load-show-data'

/** Narration uses an audio picture in the editor, but only its sound belongs in the show. */
export async function readShowPlayback(index: number, slide: RenderSlide) {
  const [animations, timing] = await Promise.all([
    window.slidesApi.getAnimations(index).catch(() => []),
    window.slidesApi.getShowTiming(index).catch(() => null),
  ])
  const narrationIds = new Set(timing?.narrationIds)
  const shownSlide = narrationIds.size
    ? { ...slide, nodes: slide.nodes.filter(node => !narrationIds.has(node.sourceId)) }
    : slide
  const playNarration = timing?.showNarration === true
  const steps = animations.filter(item =>
    (playNarration || !narrationIds.has(item.sourceId)) &&
    (timing?.showAnimation !== false || animClassOf(item.effect) === 'media'),
  )
  const mediaSlide = playNarration ? slide : shownSlide
  return { animations: steps, narrationIds, shownSlide, mediaSlide, loop: timing?.loop === true, advanceMs: timing?.useTimings === false ? null : timing?.advanceMs ?? null }
}

export type ShowPlayback = Awaited<ReturnType<typeof readShowPlayback>>

/** Start the current slide first. Page turns reuse both completed and in-flight reads. */
export function useShowPageData<T>(
  slides: readonly RenderSlide[],
  index: number | undefined,
  read: (index: number, slide: RenderSlide) => Promise<T>,
): ReadonlyMap<number, T> {
  const cache = useMemo(() => {
    const pages = new Map<number, T>()
    const pending = new Map<number, Promise<void>>()
    const load = (i: number) => {
      const cached = pending.get(i)
      if (cached) return cached
      const request = read(i, slides[i]!).then(data => { pages.set(i, data) })
      pending.set(i, request)
      return request
    }
    return { pages, load }
  }, [slides, read])
  const [, refresh] = useReducer((version: number) => version + 1, 0)
  const page = index === undefined ? undefined : cache.pages.get(index)
  useEffect(() => {
    if (index === undefined || !slides[index] || page !== undefined) return
    let current = true
    void cache.load(index).then(() => { if (current) refresh() })
    return () => { current = false }
  }, [index, page, cache, slides])
  useEffect(() => {
    let current = true
    // Let the view enqueue its timing and transition reads before speculative page reads.
    const timer = window.setTimeout(() => {
      void loadShowData(slides.length, cache.load, () => current)
    }, 0)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [slides, cache])
  return cache.pages
}
