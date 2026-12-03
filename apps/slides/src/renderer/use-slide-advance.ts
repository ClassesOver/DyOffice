import { useCallback, useEffect } from 'react'

/** A saved duration covers all of a slide's animation steps. Only manual advances step the player. */
export function useSlideAdvance(
  position: number,
  count: number,
  delayMs: number | null,
  goTo: (position: number, fresh: boolean) => void,
  setEnded: (ended: boolean) => void,
) {
  const turnPage = useCallback(() => {
    if (position >= count - 1) setEnded(true)
    else goTo(position + 1, true)
  }, [position, count, goTo, setEnded])

  useEffect(() => {
    if (delayMs === null) return
    const timer = window.setTimeout(turnPage, delayMs)
    return () => window.clearTimeout(timer)
  }, [delayMs, turnPage])
  return turnPage
}
