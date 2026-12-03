import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { RenderSlide } from '@genoffice/pptx-render'
import type { AnimationItem, ShowSyncState } from '../src/shared/ipc'
import type { AnimPlayer } from '../src/renderer/components/AnimatedSlide'

vi.mock('react-konva', () => {
  const stub = () => null
  return { Stage: stub, Layer: stub, Rect: stub, Group: stub, Image: stub, Path: stub }
})
vi.mock('../src/renderer/components/AnimatedSlide', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/renderer/components/AnimatedSlide')>()),
  AnimatedSlideStage: ({ states }: Pick<AnimPlayer, 'states'>) =>
    createElement('output', null, states.get('title')?.hidden ? 'hidden' : 'visible'),
}))
vi.mock('../src/renderer/components/ShowInk', () => ({ InkLayer: () => null }))

import { AudienceView } from '../src/renderer/components/AudienceView'

afterEach(() => { vi.unstubAllGlobals() })

it('loads the synced desktop audience slide first and reapplies edits at the same playback position', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const slides = [0, 1].map(i => ({
    partPath: `ppt/slides/slide${i + 1}.xml`, widthPx: 960, heightPx: 540, nodes: [],
  }) as unknown as RenderSlide)
  const snapshot: ShowSyncState = { idx: 1, fresh: true, played: 0, playing: false, black: false, white: false, ended: false }
  const entrance: AnimationItem = { sourceId: 'title', targetName: 'Title', effect: 'appear', trigger: 'onClick', durationMs: 0, delayMs: 0 }
  let animations = [entrance]
  let finishBackground: (value: AnimationItem[]) => void = () => {}
  const background = new Promise<AnimationItem[]>(resolve => { finishBackground = resolve })
  const getAnimations = vi.fn((index: number) => index === 1 ? Promise.resolve(animations) : background)
  let onDeckChanged: ((update: { slides: RenderSlide[] }) => void) | undefined
  vi.stubGlobal('slidesApi', {
    getRenderSlides: async () => slides, getAnimations,
    getTransition: async () => 'none', getShapeKeys: async () => [],
    audienceReady: async () => snapshot, onShowSync: () => () => {}, onShowInk: () => () => {},
    onDeckChanged: (handler: typeof onDeckChanged) => { onDeckChanged = handler; return () => {} },
  })
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(async () => { root.render(createElement(AudienceView)) })
    expect(getAnimations.mock.calls[0]).toEqual([1])
    expect(container.querySelector('output')?.textContent).toBe('hidden')
    animations = []
    await act(async () => { onDeckChanged?.({ slides: [...slides] }) })
    expect(container.querySelector('output')?.textContent).toBe('visible')
  } finally {
    await act(async () => { finishBackground([]); root.unmount() })
  }
})
