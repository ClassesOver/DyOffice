import { useEffect, useMemo, useReducer } from 'react'
import type { RenderSlide } from '@genoffice/pptx-render'
import { loadShowData } from './load-show-data'

/** Start the current slide first. Page turns reuse both completed and in-flight reads. */
export function useShowPageData<T>(
  slides: readonly RenderSlide[],
  index: number | undefined,
  read: (index: number) => Promise<T>,
): ReadonlyMap<number, T> {
  const cache = useMemo(() => {
    const pages = new Map<number, T>()
    const pending = new Map<number, Promise<void>>()
    const load = (i: number) => {
      const cached = pending.get(i)
      if (cached) return cached
      const request = read(i).then(data => { pages.set(i, data) })
      pending.set(i, request)
      return request
    }
    return { pages, load }
  }, [slides, read])
  const [, refresh] = useReducer((version: number) => version + 1, 0)
  const page = index === undefined ? undefined : cache.pages.get(index)
  useEffect(() => {
    if (index === undefined || page !== undefined) return
    let current = true
    void cache.load(index).then(() => { if (current) refresh() })
    return () => { current = false }
  }, [index, page, cache])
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
