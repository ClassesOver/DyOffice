import { LifecycleService, LifecycleStages, LogLevel, Univer } from '@univerjs/core'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { reportWorkbookOpened } from '../src/renderer/workbook-ready'

let univer: Univer
let lifecycle: LifecycleService
const reports: Array<LifecycleStages | 'failed'> = []
const host = {
  onWorkbookOpened() { reports.push(lifecycle.stage) },
  onOpenFailed() { reports.push('failed') },
}

beforeEach(() => {
  univer = new Univer({ logLevel: LogLevel.SILENT })
  lifecycle = univer.__getInjector().get(LifecycleService)
  lifecycle.stage = LifecycleStages.Ready
})

afterEach(() => {
  univer.dispose()
  reports.length = 0
})

it('holds the Web ready signal until the first render has installed UI commands', async () => {
  const opening = reportWorkbookOpened(univer, () => host)
  await Promise.resolve()
  expect(reports).toEqual([])
  lifecycle.stage = LifecycleStages.Rendered
  await opening
  expect(reports).toEqual([LifecycleStages.Rendered])
  lifecycle.stage = LifecycleStages.Steady
  expect(reports).toHaveLength(1)
})

it('reports immediately if rendering finished before the first range loaded', async () => {
  lifecycle.stage = LifecycleStages.Steady
  await reportWorkbookOpened(univer, () => host)
  expect(reports).toEqual([LifecycleStages.Steady])
})

it('ignores a range belonging to a replaced workbook', async () => {
  let current = true
  const opening = reportWorkbookOpened(univer, () => current ? host : null)
  current = false
  lifecycle.stage = LifecycleStages.Rendered
  await opening
  expect(reports).toEqual([])
})

it('reports an unreachable render only for a host still waiting for it', async () => {
  let current = true
  const closed = reportWorkbookOpened(univer, () => current ? host : null)
  const active = reportWorkbookOpened(univer, () => host)
  current = false
  lifecycle.dispose()
  await Promise.all([closed, active])
  expect(reports).toEqual(['failed'])
})
