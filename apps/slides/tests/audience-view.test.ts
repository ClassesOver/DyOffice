import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { RenderSlide } from '@genoffice/pptx-render'
import type { AnimationItem, ShowInkEvent, ShowSyncState } from '../src/shared/ipc'
import type { ShowInkState } from '../src/renderer/components/ShowInk'
import { useAnimPlayer, type AnimPlayer } from '../src/renderer/components/AnimatedSlide'

vi.mock('react-konva', () => {
  const stub = () => null
  return { Stage: stub, Layer: stub, Rect: stub, Group: stub, Image: stub, Path: stub }
})
vi.mock('../src/renderer/components/AnimatedSlide', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/renderer/components/AnimatedSlide')>()),
  AnimatedSlideStage: ({ states }: Pick<AnimPlayer, 'states'>) =>
    createElement('output', null, states.get('title')?.hidden ? 'hidden' : 'visible'),
}))
vi.mock('../src/renderer/components/ShowInk', () => ({
  InkLayer: ({ strokes, laser }: ShowInkState) => createElement('samp', null, JSON.stringify({ strokes, laser })),
}))

vi.mock('../src/renderer/components/MorphStage', () => ({
  MorphStage: ({ from, to }: { from: RenderSlide; to: RenderSlide }) =>
    createElement('output', null, JSON.stringify([from, to].map(slide => slide.nodes.map(node => node.sourceId)))),
}))

import { readShowPlayback } from '../src/renderer/use-show-page-data'
import { AudienceView } from '../src/renderer/components/AudienceView'

afterEach(() => { vi.unstubAllGlobals() })

it('restores an active animation at its elapsed time without firing earlier media cues again', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fade: AnimationItem = { sourceId: 'title', targetName: 'Title', effect: 'fade', trigger: 'onClick', durationMs: 1000, delayMs: 0 }
  const audio: AnimationItem = { ...fade, sourceId: 'audio', effect: 'mediaPlay', trigger: 'withPrev', delayMs: 200 }
  let player!: AnimPlayer
  function Player() {
    player = useAnimPlayer(540, 960)
    return null
  }
  const root = createRoot(document.createElement('div'))
  try {
    act(() => root.render(createElement(Player)))
    act(() => player.seek([fade, audio], 0, true, 'all', 500))
    expect(player.playing).toBe(true)
    // The fade uses quadratic ease-out, reaching 75% opacity halfway through.
    expect(player.states.get('title')?.opacity).toBeCloseTo(0.75)
    expect(player.mediaCmds).toEqual([{ sourceId: 'audio', effect: 'mediaPlay' }])
    expect(player.mediaBase).toBe(1)
  } finally {
    act(() => root.unmount())
  }
})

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
    getShowTiming: async () => ({ advanceMs: null, narrationIds: [] }),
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

it('mirrors desktop pen and laser events until the presenter clears ink or turns the page', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const slide = { widthPx: 960, heightPx: 540, nodes: [] } as unknown as RenderSlide
  const initial: ShowSyncState = { idx: 0, fresh: true, played: 0, playing: false, black: false, ended: false }
  let ink!: (event: ShowInkEvent) => void
  let sync!: (state: ShowSyncState) => void
  vi.stubGlobal('slidesApi', {
    getRenderSlides: async () => [slide, slide], getAnimations: async () => [],
    getTransition: async () => 'none', getShapeKeys: async () => [],
    getShowTiming: async () => ({ advanceMs: null, narrationIds: [] }), audienceReady: async () => initial,
    onShowInk: (listener: typeof ink) => { ink = listener; return () => {} },
    onShowSync: (listener: typeof sync) => { sync = listener; return () => {} },
  })
  const container = document.createElement('div')
  const root = createRoot(container)
  const shownInk = () => JSON.parse(container.querySelector('samp')!.textContent!)
  try {
    await act(async () => { root.render(createElement(AudienceView)) })
    act(() => {
      ink({ type: 'stroke-start', color: 'red', x: 0.1, y: 0.2 })
      ink({ type: 'stroke-move', x: 0.3, y: 0.4 })
      ink({ type: 'laser', x: 0.7, y: 0.8 })
    })
    expect(shownInk()).toEqual({ strokes: [{ color: 'red', points: [0.1, 0.2, 0.3, 0.4] }], laser: { x: 0.7, y: 0.8 } })
    act(() => { ink({ type: 'clear' }) })
    expect(shownInk()).toEqual({ strokes: [], laser: null })
    act(() => { ink({ type: 'stroke-start', color: 'red', x: 0.5, y: 0.6 }) })
    expect(shownInk().strokes).toHaveLength(1)
    await act(async () => { sync({ ...initial, idx: 1 }) })
    expect(shownInk()).toEqual({ strokes: [], laser: null })
  } finally {
    act(() => root.unmount())
  }
})

it('keeps ordinary audio pictures and hides both narration posters during a morph', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const slides = [0, 1].map(i => ({
    widthPx: 960, heightPx: 540,
    nodes: ['ordinary', 'recorded'].map(kind => ({ type: 'picture', sourceId: kind + i, name: 'Narration' })),
  }) as unknown as RenderSlide)
  const initial: ShowSyncState = { idx: 0, fresh: true, played: 0, playing: false, black: false, ended: false }
  let sync!: (state: ShowSyncState) => void
  vi.stubGlobal('slidesApi', {
    getRenderSlides: async () => slides, getAnimations: async () => [], getShapeKeys: async () => [],
    getShowTiming: async (i: number) => ({ advanceMs: null, narrationIds: ['recorded' + i] }),
    getTransition: async () => 'morph', audienceReady: async () => initial,
    onShowSync: (listener: typeof sync) => { sync = listener; return () => {} }, onShowInk: () => () => {},
  })
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(async () => { root.render(createElement(AudienceView)) })
    await act(async () => { sync({ ...initial, idx: 1 }) })
    expect(JSON.parse(container.querySelector('output')!.textContent!)).toEqual([['ordinary0'], ['ordinary1']])
    expect(slides.map(slide => slide.nodes.length)).toEqual([2, 2])
  } finally {
    act(() => root.unmount())
  }
})

it('preserves media commands when the deck suppresses visual animation steps', async () => {
  const effects = ['appear', 'mediaPlay', 'spin', 'mediaPause', 'motionPath', 'mediaStop', 'disappear']
  vi.stubGlobal('slidesApi', {
    getAnimations: async () => effects.map(effect => ({ effect })),
    getShowTiming: async () => ({ showAnimation: false, advanceMs: 500, narrationIds: [] }),
  })
  const slide = { nodes: [] } as unknown as RenderSlide
  const playback = await readShowPlayback(0, slide)
  expect(playback.animations.map(item => item.effect)).toEqual(['mediaPlay', 'mediaPause', 'mediaStop'])
  expect(playback.advanceMs).toBe(500)
})

it('omits disabled narration from playback while keeping ordinary audio and its click step', async () => {
  const slide = { nodes: [{ sourceId: 'voice' }, { sourceId: 'sound' }] } as unknown as RenderSlide
  vi.stubGlobal('slidesApi', {
    getAnimations: async () => ['voice', 'sound'].map(sourceId => ({ sourceId, effect: 'mediaPlay' })),
    getShowTiming: async () => ({ narrationIds: ['voice'], advanceMs: 500 }),
  })
  const playback = await readShowPlayback(0, slide)
  expect(playback.mediaSlide.nodes.map(node => node.sourceId)).toEqual(['sound'])
  expect(playback.animations.map(item => item.sourceId)).toEqual(['sound'])
  expect(playback.advanceMs).toBe(500)
  expect(slide.nodes).toHaveLength(2)
})
