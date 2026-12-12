import { useCallback, useEffect } from 'react'

/** A saved duration covers all of a slide's animation steps. Only manual advances step the player. */
export function useSlideAdvance(
  position: number,
  count: number,
  delayMs: number | null,
  loop: boolean,
  entry: number,
  goTo: (position: number, fresh: boolean, reason?: 'loop') => void,
  setEnded: (ended: boolean) => void,
) {
  const turnPage = useCallback(() => {
    if (position < count - 1) goTo(position + 1, true)
    else if (loop) goTo(0, true, 'loop')
    else setEnded(true)
  }, [position, count, loop, goTo, setEnded])

  useEffect(() => {
    if (delayMs === null) return
    const timer = window.setTimeout(turnPage, delayMs)
    return () => window.clearTimeout(timer)
  }, [delayMs, turnPage, entry])
  return turnPage
}
