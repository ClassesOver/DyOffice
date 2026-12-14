import type {SlidesEmbeddedTypeface} from '../../../../slides/src/shared/embedded-font-limits'
import type {CustomShowInfo,HeaderFooterState,LinkTarget,SectionInfo,SlideAnimation,SlideShapeKey,SlideTransitionKind} from '@genoffice/pptx-engine'
export type AnimationItem={sourceId:string;targetName:string}&Omit<SlideAnimation,'spid'>
type LinkTargetOp=LinkTarget
export interface SlidePresentationInfo {
  transition: SlideTransitionKind
  timing: { advanceMs: number | null; narrationIds: string[]; useTimings?: false; showAnimation?: false; showNarration?: true; loop?: true }
  headerFooter: HeaderFooterState
  shapeKeys: SlideShapeKey[]
}
export type RunLink = {sourceId:string;paraIndex:number;runIndex:number;target:LinkTarget}
import { fork } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {WEB_SLIDE_MEDIA_MAX_BYTES} from '../../../../slides/src/shared/media-kinds'

/** Parent-side seam for one forked PPTX session child. Untrusted packages are parsed and
 * mutated only inside the child; this module deliberately imports no @genoffice engine code,
 * so API-process callers never load the parser at all. Handles bind to one fileId/revision
 * pair, stay generation-fenced per call, and reject once the child exits or times out. */
export interface SlidesRenderNodeLike { type: string; [key: string]: unknown }
export interface SlidesRenderSlideLike { widthPx: number; heightPx: number; scale: number; nodes: SlidesRenderNodeLike[]; partPath?: string }
export interface SlidesMasterView {partPath:string; kind:'master'|'layout'; name:string; slide:SlidesRenderSlideLike}
export interface SlidesMasterEditResult {
  generation:number; stateGeneration:number; canUndo:boolean; canRedo:boolean
  slide:SlidesRenderSlideLike; sourceId?:string
}
export interface PptxChildBinding { fileId: string; revision: string }
export interface SlidesStepView { defaultFont?: string; generation: number; stateGeneration: number; canUndo: boolean; canRedo: boolean; size: {cx:number;cy:number}; slides: SlidesRenderSlideLike[]; sections: SectionInfo[] }
/** The child's apply result: the applied transaction records plus the post-transaction deck
 * outline (durable slide ids and part paths) that drives changed/order reporting. Records
 * carry the original op object (`op.op` is the op name) per the executor journal. */
export interface SlidesCreatedEntryView { slide: number; index: number; id: string }
export interface SlidesApplyOptions {
  isolation?: 'atomic' | 'per_op'
  dryRun?: boolean
  /** Interactive Web sessions need to render the whole deck after an edit. */
  requireRenderableDeck?: boolean
}
export interface SlidesApplyView {
  defaultFont?: string
  themeChanged?: boolean
  renumbered?: number[]
  generation: number; stateGeneration: number; canUndo: boolean; canRedo: boolean
  records: Array<{ op: { op: string }; slideId?: string; created?: string[]; after?: unknown }>
  transaction: { applied: boolean; dryRun?: boolean; plan?: string[]; failures?: Array<{ index: number; error: string }>; records?: Array<{ op: { op: string }; slideId?: string; elementId?: string; note?: string; created?: string[]; after?: unknown }> }
  count: number; size: { cx: number; cy: number }; slideIds: string[]; paths: string[]; sections: SectionInfo[]
  created: SlidesCreatedEntryView[]
}
export type SlidesImageTarget = {sourceId:string;groupId?:string}
export type SlidesImagePayload = {bytes:Uint8Array;ext:string}
export type SlidesImageCommand =
  | {mode:'insert';slide:number;bytes:Uint8Array;ext:string;name?:string} & (
      {offset:{x:number;y:number;cx:number;cy:number};placement?:never} | {placement:'natural';offset?:never}
    )
  | {mode:'ink';slide:number;bytes:Uint8Array;ext:string;inkPayload:string;offset:{x:number;y:number;cx:number;cy:number}}
  | {mode:'replace';slide:number;sourceId:string;bytes:Uint8Array;ext:string;keepSrcRect?:boolean}
  | {mode:'background';slide:number;tile:boolean} & (SlidesImagePayload | {sourceSlide:number;bytes?:never;ext?:never})
  | {mode:'fill';slide:number;tile:boolean;targets:SlidesImageTarget[]} & SlidesImagePayload
export type SlidesRecordingCommand =
  | {kind:'save';slides:Array<{slideIndex:number;bytes:Uint8Array;durationMs:number;advanceMs:number}>}
  | {kind:'clear';indexes:number[]}
export type SlidesEmbeddedMedia = {kind:'audio'|'video';dataUrl:string}
export type SlidesMediaInsert = {slide:number;kind:'audio'|'video';ext:string;bytes:Uint8Array;name?:string;fitWidthPx:number;centerPx?:{x:number;y:number}}
export type SlidesModel3dCommand = {slide:number;poster?:Uint8Array}&(
  | {mode:'insert';bytes:Uint8Array;name:string;aspect:number;fitWidthPx:number}
  | {mode:'view';sourceId:string;rot:{ax:number;ay:number;az:number}}
)
export const MAX_PPTX_MEDIA_BYTES = WEB_SLIDE_MEDIA_MAX_BYTES
export const MAX_PPTX_RECORDING_BYTES = 12 * 1024 * 1024
export const MAX_PPTX_RECORDING_SLIDES = 200
export const MAX_PPTX_ADVANCE_MS = 24 * 60 * 60 * 1000
export const MAX_SLIDES_CLIPBOARD_BYTES = 16 * 1024 * 1024
export type SlidesCopyCommand =
  | {kind:'slides';indexes:number[]}
  | {kind:'elements';index:number;sourceIds:string[]}
export type SlidesPasteCommand =
  | {kind:'slides';index:number;clip:Uint8Array;clipboardId:string;mode:'theme'|'source'|'picture';pngs?:string[];replace?:boolean;sameDeck?:boolean;restoreCutPaths?:boolean}
  | {kind:'elements';index:number;clip:Uint8Array;dx:number;dy:number;sameDeck?:boolean}
  | {kind:'duplicate';index:number;sourceIds:string[];dx:number;dy:number}
export type SlidesPasteView<Slide=SlidesRenderSlideLike> = Omit<SlidesStepView,'slides'> & {slides:Slide[];order:string[];index:number;count:number;sourceIds:string[]}
export interface SlidesOutlineView { count: number; size: { cx: number; cy: number }; slideIds: string[]; paths: string[]; sections: SectionInfo[]; defaultFont?: string; writeProtected?: true }
export type SlidesUnlockResult = 'unlocked' | 'incorrect' | 'unsupported' | 'retry'
export interface PptxChildSession {
  apply(expectedGeneration: number, ops: unknown, signal?: AbortSignal, options?: SlidesApplyOptions): Promise<SlidesApplyView>
  editChart(expectedGeneration:number,slide:number,sourceId:string,patch:Record<string,unknown>,signal?:AbortSignal):Promise<{generation:number;stateGeneration:number;canUndo:boolean;canRedo:boolean;slide:SlidesRenderSlideLike;sourceId:string}>
  generatePage(expectedGeneration:number,specJson:string,images:Array<{url:string;bytes:Uint8Array;ext:string}>,signal?:AbortSignal):Promise<{marker:string;imageFailures:string[];imageWarnings:string[]}>
  landGeneratedPages(expectedGeneration:number,markers:string[],mode:'replace'|'append'|'replace_at'|'insert_at',atIndex?:number,signal?:AbortSignal):Promise<SlidesApplyView>
  copyClipboard(expectedGeneration:number,input:SlidesCopyCommand,signal?:AbortSignal):Promise<{data:Uint8Array;count:number;page?:string}|null>
  pasteClipboard(expectedGeneration:number,input:SlidesPasteCommand,signal?:AbortSignal):Promise<SlidesPasteView|null>
  applyImage(expectedGeneration:number,input:SlidesImageCommand,signal?:AbortSignal):Promise<SlidesApplyView>
  mediaData(expectedGeneration:number,slide:number,sourceId:string,signal?:AbortSignal):Promise<SlidesEmbeddedMedia|null>
  applyRecording(expectedGeneration:number,input:SlidesRecordingCommand,signal?:AbortSignal):Promise<SlidesApplyView|null>
  insertMedia(expectedGeneration:number,input:SlidesMediaInsert,signal?:AbortSignal):Promise<SlidesApplyView>
  fontFaces(expectedGeneration:number,signal?:AbortSignal):Promise<Array<Omit<SlidesEmbeddedTypeface,'bytes'>>>
  fontData(expectedGeneration:number,sourceId:string,signal?:AbortSignal):Promise<Uint8Array|null>
  model3dData(expectedGeneration:number,slide:number,sourceId:string,signal?:AbortSignal):Promise<Uint8Array|null>
  editModel3d(expectedGeneration:number,input:SlidesModel3dCommand,signal?:AbortSignal):Promise<SlidesApplyView>
  undo(expectedGeneration: number, signal?: AbortSignal): Promise<SlidesStepView>
  redo(expectedGeneration: number, signal?: AbortSignal): Promise<SlidesStepView>
  beginHistoryBatch(expectedGeneration:number,signal?:AbortSignal):Promise<boolean>
  endHistoryBatch(expectedGeneration:number,signal?:AbortSignal):Promise<{snapshotId:number|null;canUndo:boolean;canRedo:boolean}>
  restoreSnapshot(expectedGeneration:number,snapshotId:number,signal?:AbortSignal):Promise<SlidesStepView|null>
  render(expectedGeneration: number, slide: number, fitWidthPx?: number, signal?: AbortSignal): Promise<SlidesRenderSlideLike>
  chartData(expectedGeneration:number,slide:number,sourceId:string,signal?:AbortSignal):Promise<ReturnType<typeof import('@genoffice/pptx-engine').getChartElementData>>
  chartColorSchemes(expectedGeneration:number,signal?:AbortSignal):Promise<Array<{key:string;colors:string[]}>>
  slideInfo(expectedGeneration:number,signal?:AbortSignal):Promise<SlidePresentationInfo[]>
  animations(expectedGeneration:number,slide:number,signal?:AbortSignal):Promise<AnimationItem[]>
  links(expectedGeneration:number,slide:number,signal?:AbortSignal):Promise<Array<{sourceId:string;target:LinkTargetOp}>>
  runLinks(expectedGeneration:number,slide:number,signal?:AbortSignal):Promise<RunLink[]>
  notes(expectedGeneration: number, slide: number, signal?: AbortSignal): Promise<string>
  comments(expectedGeneration: number, slide: number, signal?: AbortSignal): Promise<Array<{authorId:number;author:string;initials:string;dt:string;idx:number;text:string}>>
  layouts(expectedGeneration: number, signal?: AbortSignal): Promise<{layouts:Array<{path:string;name:string;layoutType:string;placeholders:Array<{type:string;idx:string;x:number;y:number;cx:number;cy:number;hint:string}>}>;size:{cx:number;cy:number}}>
  masterParts(expectedGeneration: number, fitWidthPx?: number, signal?: AbortSignal): Promise<SlidesMasterView[]>
  applyMaster(expectedGeneration: number, partPath: string, operation: unknown, fitWidthPx?: number, signal?: AbortSignal): Promise<SlidesMasterEditResult>
  customShows(expectedGeneration: number, signal?: AbortSignal): Promise<CustomShowInfo[]>
  renderUpdate(expectedGeneration: number, indexes: number[], signal?: AbortSignal): Promise<{order:string[]; slides:SlidesRenderSlideLike[]}>
  renderAll(expectedGeneration: number, fitWidthPx?: number, signal?: AbortSignal): Promise<SlidesRenderSlideLike[]>
  outline(expectedGeneration: number, signal?: AbortSignal): Promise<SlidesOutlineView>
  unlockEditing(expectedGeneration: number, password: string, signal?: AbortSignal): Promise<SlidesUnlockResult>
  exportBytes(expectedGeneration: number, signal?: AbortSignal): Promise<{ generation: number; bytes: Uint8Array }>
  close(): void
}
interface ChildMessage extends SlidesApplyOptions { indexes?:number[]; password?:string;  model?:SlidesModel3dCommand; media?:SlidesMediaInsert; recording?:SlidesRecordingCommand; copy?:SlidesCopyCommand; paste?:SlidesPasteCommand; snapshotId?:number; id: number; m: string; expected?: number; ops?: unknown; image?:SlidesImageCommand; slide?: number; width?: number; sourceId?:string;patch?:Record<string,unknown>;specJson?:string;images?:Array<{url:string;bytes:Uint8Array;ext:string}>;markers?:string[];mode?:'replace'|'append'|'replace_at'|'insert_at';atIndex?:number; bytes?: Uint8Array; binding?: PptxChildBinding; partPath?:string; operation?:unknown }
export interface IsolatedPptxSessionOptions { unsafeTestOnly?: boolean; experimental?: boolean; timeoutMs?: number; childModule?: URL; tsxModule?: URL; mdHooks?: URL; signal?: AbortSignal }
/** Mirrors the in-process session gate: no oversized package is ever handed to a child. */
const MAX_INPUT_BYTES = 32 * 1024 * 1024
/** Fork one isolated Node child, hand it fixture/uploaded bytes, and return a generation-fenced
 * proxy. Experimental/test fork: the child never shares the API heap, a
 * crash only fails its own session, and every call is bounded by timeoutMs. */
export async function openIsolatedPptxSession(input: {fileId: string; revision: string; bytes: Uint8Array}, options: IsolatedPptxSessionOptions = {}): Promise<PptxChildSession & {binding: PptxChildBinding}> {
  const {signal} = options
  signal?.throwIfAborted()
  if(process.env.NODE_ENV==='production'||(options.experimental!==true&&(process.env.NODE_ENV!=='test'||options.unsafeTestOnly!==true)))throw new Error('PPTX_OS_ISOLATION_UNAVAILABLE')
  if (!Number.isSafeInteger(input.bytes.byteLength) || input.bytes.byteLength===0 || input.bytes.byteLength>MAX_INPUT_BYTES) throw new Error('INPUT_LIMIT')
  const timeoutMs=options.timeoutMs ?? 30_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1000 || timeoutMs>120_000) throw new Error('INVALID_TIMEOUT')
  const childModule=options.childModule ?? new URL('./pptx-session-child.ts',import.meta.url)
  const tsxModule=options.tsxModule ?? pathToFileURL(createRequire(fileURLToPath(new URL('../../../package.json',import.meta.url))).resolve('tsx'))
  const mdHooks=options.mdHooks ?? new URL('./pptx-md-raw.mjs',import.meta.url)
  const binding={fileId:input.fileId,revision:input.revision}
  // tsx transforms the TypeScript child; the raw-import hook runs ahead of its load chain so
  // pptx-ops' `*.md?raw` op guides resolve as text modules inside the child.
  const child=fork(fileURLToPath(childModule),[],{serialization:'advanced',env:{PATH:process.env.PATH??'',NODE_ENV:process.env.NODE_ENV==='test'?'test':'development'},stdio:['ignore','ignore','ignore','ipc'],execArgv:['--import',fileURLToPath(tsxModule),'--import',fileURLToPath(mdHooks)]})
  let nextId=1
  const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>()
  let closed=false
  const failAll=(error:Error)=>{
    closed=true
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error) }
    pending.clear()
  }
  child.on('message',(raw: {id:number;ok:boolean;result?:unknown;error?:string})=>{
    const entry=pending.get(raw.id)
    if (!entry) return
    pending.delete(raw.id)
    clearTimeout(entry.timer)
    if (raw.ok) entry.resolve(raw.result)
    else entry.reject(new Error(raw.error ?? 'CHILD_ERROR'))
  })
  child.on('exit',()=>{ if (!closed) failAll(new Error('SESSION_CLOSED')) })
  child.on('error',()=>{ if (!closed) failAll(new Error('SESSION_CLOSED')) })
  function call<T>(message: Omit<ChildMessage,'id'>): Promise<T> {
    if (closed || child.exitCode!==null) return Promise.reject(new Error('SESSION_CLOSED'))
    const id=nextId++
    return new Promise<T>((resolve,reject)=>{
      const timer=setTimeout(()=>{
        pending.delete(id)
        closed=true
        child.kill('SIGKILL')
        reject(new Error('SESSION_TIMEOUT'))
      },timeoutMs)
      pending.set(id,{resolve:resolve as (value:unknown)=>void,reject,timer})
      child.send({...message,id} satisfies ChildMessage,()=>{})
    })
  }
  const abortOpen = () => {
    failAll(new Error('ABORTED'))
    child.kill('SIGKILL')
  }
  signal?.addEventListener('abort',abortOpen,{once:true})
  try {
    await call({m:'open',binding,bytes:input.bytes})
    signal?.throwIfAborted()
  } catch (error) {
    // No session handle reaches the caller on failure, so close the child here.
    if (!closed) {
      failAll(new Error('SESSION_CLOSED'))
      child.kill('SIGKILL')
    }
    throw error
  } finally {
    signal?.removeEventListener('abort',abortOpen)
  }
  return {
    binding,
    apply(expected,ops,signal,options = {}){
      if (signal?.aborted) return Promise.reject(new Error('ABORTED'))
      // Once sent, the atomic transaction lands in the child; later aborts must not
      // desynchronize the caller's generation, so the promise always settles.
      return call({m:'apply',expected,ops,isolation:options.isolation,dryRun:options.dryRun,requireRenderableDeck:options.requireRenderableDeck})
    },
    copyClipboard(expected,copy,signal){
      if(signal?.aborted)return Promise.reject(new Error('ABORTED'))
      return call({m:'copyClipboard',expected,copy})
    },
    pasteClipboard(expected,paste,signal){
      if(signal?.aborted)return Promise.reject(new Error('ABORTED'))
      return call({m:'pasteClipboard',expected,paste})
    },
    mediaData(expected,slide,sourceId,signal){
      if(signal?.aborted)return Promise.reject(new Error('ABORTED'))
      return call({m:'mediaData',expected,slide,sourceId})
    },
    applyRecording(expected,recording,signal){
      if(signal?.aborted)return Promise.reject(new Error('ABORTED'))
      return call({m:'applyRecording',expected,recording})
    },
    insertMedia(expected,media,signal){
      if(signal?.aborted)return Promise.reject(new Error('ABORTED'))
      return call({m:'insertMedia',expected,media})
    },
    fontFaces(expected,signal){
      if(signal?.aborted)return Promise.reject(new Error('ABORTED'))
      return call({m:'fontFaces',expected})
    },
    fontData(expected,sourceId,signal){
      if(signal?.aborted)return Promise.reject(new Error('ABORTED'))
      return call({m:'fontData',expected,sourceId})
    },
    model3dData(expected,slide,sourceId,signal){
      if(signal?.aborted)return Promise.reject(new Error('ABORTED'))
      return call({m:'model3dData',expected,slide,sourceId})
    },
    editModel3d(expected,model,signal){
      if(signal?.aborted)return Promise.reject(new Error('ABORTED'))
      return call({m:'editModel3d',expected,model})
    },
    applyImage(expected,input,signal){
      if(signal?.aborted)return Promise.reject(new Error('ABORTED'))
      return call({m:'applyImage',expected,image:input})
    },
    editChart(expected,slide,sourceId,patch,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'editChart',expected,slide,sourceId,patch})},
    generatePage(expected,specJson,images,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'generatePage',expected,specJson,images})},
    landGeneratedPages(expected,markers,mode,atIndex,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'landGeneratedPages',expected,markers,mode,atIndex})},
    undo(expected,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'undo',expected}) },
    redo(expected,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'redo',expected}) },
    beginHistoryBatch(expected,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'historyBatchBegin',expected})},
    endHistoryBatch(expected,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'historyBatchEnd',expected})},
    restoreSnapshot(expected,snapshotId,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'snapshotRestore',expected,snapshotId})},
    render(expected,slide,width,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'render',expected,slide,width}) },
    chartData(expected,slide,sourceId,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'chartData',expected,slide,sourceId})},
    chartColorSchemes(expected,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'chartColorSchemes',expected})},
    slideInfo(expected,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'slideInfo',expected})},
    animations(expected,slide,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'animations',expected,slide})},
    links(expected,slide,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'links',expected,slide})},
    runLinks(expected,slide,signal){if(signal?.aborted)return Promise.reject(new Error('ABORTED'));return call({m:'runLinks',expected,slide})},
    notes(expected,slide,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'notes',expected,slide}) },
    comments(expected,slide,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'comments',expected,slide}) },
    layouts(expected,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'layouts',expected}) },
    masterParts(expected,width,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'masterParts',expected,width}) },
    applyMaster(expected,partPath,operation,width,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'applyMaster',expected,partPath,operation,width}) },
    customShows(expected,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'customShows',expected}) },
    renderUpdate(expected,indexes,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'renderUpdate',expected,indexes}) },
    renderAll(expected,width,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'renderAll',expected,width}) },
    outline(expected,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'outline',expected}) },
    async unlockEditing(expected,password,signal){
      signal?.throwIfAborted()
      const status=await call<SlidesUnlockResult>({m:'unlockEditing',expected,password})
      return status
    },
    exportBytes(expected,signal){ if (signal?.aborted) return Promise.reject(new Error('ABORTED')); return call({m:'export',expected}) },
    close(){
      if (closed) return
      closed=true
      failAll(new Error('SESSION_CLOSED'))
      try { child.send({m:'close',id:nextId++} satisfies ChildMessage) } catch { /* already gone */ }
      const deadline=setTimeout(()=>child.kill('SIGKILL'),1000).unref()
      child.once('exit',()=>clearTimeout(deadline))
    },
  }
}
