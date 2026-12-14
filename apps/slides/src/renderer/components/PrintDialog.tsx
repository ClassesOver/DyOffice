/**
 * Print dialog modeled on PowerPoint's print sheet: live page preview on the left
 * (the exact pages that will print, built by the shared print-html assembly),
 * range / layout / orientation / framing options on the right. "Print" hands the
 * assembled pages to the system print dialog.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useEscOverlay } from '../esc-overlay'
import type { ActionCtx } from '../action-context'
import type { RenderSlide } from '@genoffice/pptx-render'
import { useI18n } from '../i18n/locale'
import {
  buildPrintDocumentHtml,
  currentRangeIndices,
  parsePrintRange,
  printPageCount,
  type PrintLayout,
  type PrintOrder,
  type PrintOrientation,
} from '../../shared/print-html'
import { renderSlidesToImageBase64 } from '../export-render'
import type { PrintDuplex, PrinterInfo, PrinterOption } from '../../shared/ipc'

type PrintImage = { png: string; previewUrl: string }
type PreviewError = { range: number[]; error: string }

type RangeMode = 'all' | 'current' | 'custom'

const IS_MAC = navigator.platform.toLowerCase().includes('mac')
/** the escape hatch: hand the job to the OS print dialog instead of printing here */
const PRINT_SYSTEM_DIALOG = '\u0000system-dialog'
const PRINT_DUPLEX_MODES: PrintDuplex[] = ['simplex', 'longEdge', 'shortEdge']

export function PrintDialog({
  slides,
  images,
  loadExportImages,
  readNotes,
  current,
  documentName,
  onClose,
  setStatus,
}: {
  /** The whole deck, hidden pages included (the hidden toggle filters at print time) */
  slides: RenderSlide[]
  images: Map<string, HTMLImageElement>
  loadExportImages?: ActionCtx['loadExportImages']
  readNotes: (index: number, slide: RenderSlide) => Promise<string>
  /** Current page index, for the "current slide" range */
  current: number
  documentName: string
  onClose: () => void
  setStatus: (s: string) => void
}) {
  useEscOverlay(true)
  const { lang, t } = useI18n()
  const [pageCache, setPageCache] = useState(() => new Map<RenderSlide, PrintImage>())
  const [screenImages] = useState(images)
  const [notesCache, setNotesCache] = useState(() => new Map<RenderSlide, string>())
  const [imageError, setImageError] = useState<PreviewError | null>(null)
  const [notesError, setNotesError] = useState<PreviewError | null>(null)
  const [layout, setLayout] = useState<PrintLayout>('full')
  const [rangeMode, setRangeMode] = useState<RangeMode>('all')
  const [customRange, setCustomRange] = useState('')
  const [pdfName, setPdfName] = useState(documentName + '.pdf')
  const [orientation, setOrientation] = useState<PrintOrientation>('portrait')
  const [order, setOrder] = useState<PrintOrder>('horizontal')
  const [frame, setFrame] = useState(false)
  const [includeHidden, setIncludeHidden] = useState(false)
  const [printing, setPrinting] = useState(false)
  const browserPrintDialog = window.slidesApi.browserPrintDialog === true
  // the printer section: '' = the OS default, a name = that queue, SYSTEM = the OS dialog
  const [printers, setPrinters] = useState<PrinterInfo[]>([])
  const [printDevice, setPrintDevice] = useState(IS_MAC ? PRINT_SYSTEM_DIALOG : '')
  const [printCopies, setPrintCopies] = useState(1)
  const [printCollate, setPrintCollate] = useState(true)
  const [printDuplex, setPrintDuplex] = useState<PrintDuplex>('simplex')
  const [driverOptions, setDriverOptions] = useState<PrinterOption[]>([])
  const [driverChoices, setDriverChoices] = useState<Record<string, string>>({})
  const blobUrlsRef = useRef<string[]>([])
  // Only the newest printer-options request may fill the dropdowns: a slow
  // answer for an earlier queue must not land after a later selection's.
  const driverOptionsRequest = useRef(0)
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const paneRef = useRef<HTMLDivElement | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const previouslyFocused = useRef<HTMLElement | null>(null)

  // Focus the first field on mount; return focus to the opener on unmount
  useEffect(() => {
    previouslyFocused.current = document.activeElement as HTMLElement | null
    const root = dialogRef.current
    if (root && !root.contains(document.activeElement)) {
      root.querySelector<HTMLElement>('input, textarea, select, button')?.focus()
    }
    return () => {
      previouslyFocused.current?.focus?.()
    }
  }, [])

  useEffect(() => () => {
    for (const url of blobUrlsRef.current) URL.revokeObjectURL(url)
    blobUrlsRef.current = []
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (!printing) onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose, printing])

  useEffect(() => {
    if (browserPrintDialog) return
    let alive = true
    window.slidesApi
      .listPrinters()
      .then((list) => {
        if (alive) setPrinters(list)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [browserPrintDialog])

  /** 0-based deck indices selected by the range options (before the hidden filter) */
  const rangeIndices = useMemo<number[] | null>(() => {
    if (rangeMode === 'all') return slides.map((_s, i) => i)
    if (rangeMode === 'current') return currentRangeIndices(current, slides.length)
    return parsePrintRange(customRange, slides.length)
  }, [rangeMode, customRange, slides, current])

  const selected = useMemo(
    () => (rangeIndices ?? []).filter((i) => includeHidden || !slides[i].hidden),
    [rangeIndices, includeHidden, slides],
  )
  const rangeInvalid = rangeMode === 'custom' && rangeIndices === null
  const pageCount = printPageCount(selected.length, layout)

  // Reuse finished pages across range and layout changes. A pending hidden page
  // must neither block another range nor replace its preview when it finishes.
  useEffect(() => {
    const missing = selected.filter(index => !pageCache.has(slides[index]))
    if (!missing.length) return
    const cancel = new AbortController()
    void (async () => {
      try {
        const pages = missing.map(index => slides[index])
        const decoded = loadExportImages ? await loadExportImages(pages, cancel.signal) : screenImages
        const rendered = await renderSlidesToImageBase64(pages, decoded, { signal: cancel.signal })
        cancel.signal.throwIfAborted()
        const entries = pages.map((page, i) => {
          const png = rendered[i]
          const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0))
          const previewUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }))
          blobUrlsRef.current.push(previewUrl)
          return [page, { png, previewUrl }] as const
        })
        setPageCache(prev => new Map([...prev, ...entries]))
      } catch (err) {
        if (!cancel.signal.aborted) setImageError({ range: selected, error: String(err) })
      }
    })()
    return () => cancel.abort()
  }, [selected, slides, pageCache, screenImages, loadExportImages])

  const needsNotes = layout === 'notes'
  useEffect(() => {
    if (!needsNotes) return
    const missing = selected.filter(index => !notesCache.has(slides[index]))
    if (!missing.length) return
    const cancel = new AbortController()
    setNotesError(null)
    void (async () => {
      try {
        const entries: Array<[RenderSlide, string]> = []
        for (let start = 0; start < missing.length; start += 16) {
          const batch = missing.slice(start, start + 16)
          const notes = await Promise.all(batch.map(i => readNotes(i, slides[i])))
          cancel.signal.throwIfAborted()
          batch.forEach((index, i) => entries.push([slides[index], notes[i]]))
        }
        setNotesCache(prev => new Map([...prev, ...entries]))
      } catch (err) {
        if (!cancel.signal.aborted) setNotesError({range: selected, error: String(err)})
      }
    })()
    return () => cancel.abort()
  }, [needsNotes, selected, slides, notesCache, readNotes])
  const previewError = imageError?.range === selected ? imageError : needsNotes ? notesError : null

  const prepared = useMemo(() => {
    const pages: Array<PrintImage & { notes: string }> = []
    for (const i of selected) {
      const page = pageCache.get(slides[i])
      const note = needsNotes ? notesCache.get(slides[i]) : ''
      if (!page || note === undefined) return null
      pages.push({ ...page, notes: note })
    }
    return pages
  }, [selected, slides, pageCache, needsNotes, notesCache])

  const previewHtml = useMemo(() => {
    if (!prepared?.length) return null
    const first = slides[selected[0]]
    return buildPrintDocumentHtml({
      srcs: prepared.map(page => page.previewUrl),
      ratio: first.widthPx / first.heightPx,
      layout,
      notes: prepared.map(page => page.notes),
      orientation,
      order,
      frame,
      preview: true,
    })
  }, [prepared, selected, slides, layout, orientation, order, frame])

  /** Scale the preview document so one page fits the pane width (iframe body zoom) */
  const applyZoom = useCallback(() => {
    const doc = frameRef.current?.contentDocument
    const pane = paneRef.current
    const page = doc?.querySelector('.page') as HTMLElement | null
    if (!doc || !pane || !page) return
    doc.body.style.zoom = ''
    const pageW = page.getBoundingClientRect().width
    if (pageW > 0) doc.body.style.zoom = String(Math.min((pane.clientWidth - 44) / pageW, 1))
  }, [])

  useEffect(() => {
    const pane = paneRef.current
    if (!pane) return
    const ro = new ResizeObserver(applyZoom)
    ro.observe(pane)
    return () => ro.disconnect()
  }, [applyZoom])

  const printDisabled = !prepared?.length || printing
  const doPrint = async (outputName?: string) => {
    if (!prepared?.length || printing) return
    setPrinting(true)
    try {
      const first = slides[selected[0]]
      const job =
        browserPrintDialog || printDevice === PRINT_SYSTEM_DIALOG
          ? undefined
          : {
              deviceName: printDevice,
              copies: printCopies,
              collate: printCollate,
              duplex: printDuplex,
              driverOptions: driverOptions
                .filter(
                  (g) =>
                    driverChoices[g.name] !== undefined && driverChoices[g.name] !== g.defaultValue,
                )
                .map((g) => ({ name: g.name, value: driverChoices[g.name]! })),
            }
      const r = await window.slidesApi.printSlides({
        pngsBase64: prepared.map(page => page.png),
        widthPx: first.widthPx,
        heightPx: first.heightPx,
        layout,
        ...(layout === 'notes' ? { notes: prepared.map(page => page.notes) } : {}),
        ...(layout !== 'full' ? { orientation } : {}),
        ...(layout !== 'full' && layout !== 'notes' ? { order } : {}),
        ...(frame && layout === 'full' ? { frame: true } : {}),
        ...(outputName ? { pdfName: outputName } : {}),
        ...(job ? { job } : {}),
      })
      if (r.ok) onClose()
      else if (r.error) setStatus(t('appPrintFailed', { error: r.error }))
      // ok=false without an error = canceled in the system dialog: keep the dialog open
    } finally {
      setPrinting(false)
    }
  }

  const layouts: Array<[PrintLayout, string]> = [
    ['full', t('appPrintLayoutFull')],
    ['handout2', t('appPrintLayoutHandout2')],
    ['handout3', t('appPrintLayoutHandout3')],
    ['handout4', t('appPrintLayoutHandout4')],
    ['handout6', t('appPrintLayoutHandout6')],
    ['handout9', t('appPrintLayoutHandout9')],
    ['notes', t('appPrintLayoutNotes')],
  ]
  // A single column (or no grid at all) leaves the order option nothing to swap
  const orderMatters = layout !== 'full' && layout !== 'notes' && layout !== 'handout3'

  return (
    <div className="modal-backdrop" onClick={printing ? undefined : onClose}>
      <div
        ref={dialogRef}
        className="modal print-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('appPrintTitle')}
        onClick={(e) => e.stopPropagation()}
      >
        <h2>{t('appPrintTitle')}</h2>
        <div className="print-dialog-body">
          <div className="print-preview-pane" ref={paneRef}>
            {previewHtml ? (
              <iframe
                ref={frameRef}
                title={t('appPrintTitle')}
                sandbox="allow-same-origin"
                srcDoc={previewHtml}
                onLoad={applyZoom}
              />
            ) : (
              <div className="print-preview-empty">
                {previewError?.range === selected
                  ? t('appPrintFailed', { error: previewError.error })
                  : selected.length ? t('appPrintRendering') : t('appPrintNoPages')}
              </div>
            )}
          </div>
          <div className="print-options">
            <fieldset>
              <legend>{t('appPrintRange')}</legend>
              <label className="print-radio">
                <input
                  type="radio"
                  name="print-range"
                  checked={rangeMode === 'all'}
                  onChange={() => setRangeMode('all')}
                />
                {t('appPrintRangeAll')}
              </label>
              <label className="print-radio">
                <input
                  type="radio"
                  name="print-range"
                  checked={rangeMode === 'current'}
                  onChange={() => setRangeMode('current')}
                />
                {t('appPrintRangeCurrent')}
              </label>
              <label className="print-radio">
                <input
                  type="radio"
                  name="print-range"
                  checked={rangeMode === 'custom'}
                  onChange={() => setRangeMode('custom')}
                />
                {t('appPrintRangeCustom')}
              </label>
              <input
                type="text"
                className={`print-text-input ${rangeInvalid ? 'invalid' : ''}`}
                placeholder={t('appPrintRangeHint')}
                value={customRange}
                disabled={rangeMode !== 'custom'}
                onFocus={() => setRangeMode('custom')}
                onChange={(e) => setCustomRange(e.target.value)}
              />
            </fieldset>
            <fieldset>
              <legend>{t('appPrintLayoutGroup')}</legend>
              {layouts.map(([k, label]) => (
                <label key={k} className="print-radio">
                  <input
                    type="radio"
                    name="print-layout"
                    checked={layout === k}
                    onChange={() => setLayout(k)}
                  />
                  {label}
                </label>
              ))}
            </fieldset>
            <fieldset>
              <legend>{t('appPrintOrderGroup')}</legend>
              <label className="print-radio">
                <input
                  type="radio"
                  name="print-order"
                  disabled={!orderMatters}
                  checked={order === 'horizontal'}
                  onChange={() => setOrder('horizontal')}
                />
                {t('appPrintOrderHorizontal')}
              </label>
              <label className="print-radio">
                <input
                  type="radio"
                  name="print-order"
                  disabled={!orderMatters}
                  checked={order === 'vertical'}
                  onChange={() => setOrder('vertical')}
                />
                {t('appPrintOrderVertical')}
              </label>
            </fieldset>
            <fieldset>
              <legend>{t('appPrintOrientation')}</legend>
              <label className="print-radio">
                <input
                  type="radio"
                  name="print-orientation"
                  disabled={layout === 'full'}
                  checked={orientation === 'portrait'}
                  onChange={() => setOrientation('portrait')}
                />
                {t('appPrintPortrait')}
              </label>
              <label className="print-radio">
                <input
                  type="radio"
                  name="print-orientation"
                  disabled={layout === 'full'}
                  checked={orientation === 'landscape'}
                  onChange={() => setOrientation('landscape')}
                />
                {t('appPrintLandscape')}
              </label>
            </fieldset>
            <fieldset>
              <label className="print-radio">
                <input
                  type="checkbox"
                  disabled={layout !== 'full'}
                  checked={frame}
                  onChange={(e) => setFrame(e.target.checked)}
                />
                {t('appPrintFrame')}
              </label>
              <label className="print-radio">
                <input
                  type="checkbox"
                  checked={includeHidden}
                  onChange={(e) => setIncludeHidden(e.target.checked)}
                />
                {t('appPrintHidden')}
              </label>
            </fieldset>
            {!browserPrintDialog && <fieldset>
              <legend>{t('appPrintPrinter')}</legend>
              <select
                className="print-select"
                value={printDevice}
                onChange={(e) => {
                  const device = e.target.value
                  setPrintDevice(device)
                  setDriverChoices({})
                  setDriverOptions([])
                  // Bumped on every switch (including the system-dialog entry),
                  // so a pending request for an earlier queue can never fill the
                  // groups of the queue selected now.
                  const request = ++driverOptionsRequest.current
                  if (device && device !== PRINT_SYSTEM_DIALOG && IS_MAC) {
                    void window.slidesApi
                      .printerOptions(device)
                      .then((groups) => {
                        if (request === driverOptionsRequest.current) setDriverOptions(groups)
                      })
                      .catch(() => {
                        if (request === driverOptionsRequest.current) setDriverOptions([])
                      })
                  }
                }}
              >
                <option value="">{t('appPrintDefaultPrinter')}</option>
                {printers.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.displayName}
                  </option>
                ))}
                <option value={PRINT_SYSTEM_DIALOG}>{t('appPrintSystemDialog')}</option>
              </select>
              {printDevice !== PRINT_SYSTEM_DIALOG && (
                <>
                  <div className="print-copies-row">
                    <label>
                      {t('appPrintCopies')}
                      <input
                        type="number"
                        className="print-text-input"
                        min={1}
                        max={999}
                        value={printCopies}
                        onChange={(e) =>
                          setPrintCopies(
                            Math.min(999, Math.max(1, Math.round(Number(e.target.value)) || 1)),
                          )
                        }
                      />
                    </label>
                    <label className="print-radio">
                      <input
                        type="checkbox"
                        checked={printCollate}
                        disabled={printCopies < 2}
                        onChange={(e) => setPrintCollate(e.target.checked)}
                      />
                      {t('appPrintCollate')}
                    </label>
                  </div>
                  <label className="print-radio">
                    {t('appPrintDuplex')}
                    <select
                      className="print-select"
                      value={printDuplex}
                      onChange={(e) => setPrintDuplex(e.target.value as PrintDuplex)}
                    >
                      {PRINT_DUPLEX_MODES.map((m) => (
                        <option key={m} value={m}>
                          {t(
                            m === 'simplex'
                              ? 'appPrintDuplexOff'
                              : m === 'longEdge'
                                ? 'appPrintDuplexLong'
                                : 'appPrintDuplexShort',
                          )}
                        </option>
                      ))}
                    </select>
                  </label>
                  {driverOptions.map((group) => (
                    <label key={group.name} className="print-radio">
                      {group.translation}
                      <select
                        className="print-select"
                        value={driverChoices[group.name] ?? group.defaultValue ?? group.values[0]}
                        onChange={(e) =>
                          setDriverChoices((c) => ({ ...c, [group.name]: e.target.value }))
                        }
                      >
                        {group.values.map((v) => (
                          <option key={v} value={v}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </>
              )}
            </fieldset>}
            {browserPrintDialog && (
              <label className="print-file-name">
                <span>{lang === 'zh' ? '文件名' : 'File name'}</span>
                <input
                  type="text"
                  className="print-text-input"
                  value={pdfName}
                  disabled={printing}
                  onChange={(e) => setPdfName(e.target.value)}
                />
              </label>
            )}
            <div className="print-page-count">
              {selected.length > 0 ? t('appPrintPageCount', { n: pageCount }) : ''}
            </div>
          </div>
        </div>
        <div className="modal-actions">
          <button disabled={printing} onClick={onClose}>{t('appSettingsCancel')}</button>
          {browserPrintDialog && (
            <button
              disabled={printDisabled || !pdfName.trim()}
              onClick={() => void doPrint(pdfName.trim())}
            >
              {t('ribbonFileExportPdf')}
            </button>
          )}
          <button
            className="primary"
            disabled={printDisabled}
            onClick={() => void doPrint()}
          >
            {printing ? t('appPrintProgress') : t('appPrintTitle')}
          </button>
        </div>
      </div>
    </div>
  )
}
