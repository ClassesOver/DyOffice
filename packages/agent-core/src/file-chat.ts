import type {AgentMessage,AgentTransport} from './types'

export interface VisibleChatAttachment {readonly name:string;readonly ext:string;readonly sizeBytes:number}
export interface VisibleChatMessage {turnId?:string | undefined; text:string; renderFromTranscript?:boolean; sender?:'dsh'; attachments?:readonly VisibleChatAttachment[]}
export interface FileChatTurn {
  readonly turnId?: string
  consumedTurns?(): readonly string[]
  restoreConsumedTurns?(ids: readonly string[]): void
  /** Stable server order once a question has been acknowledged. */
  orderOf?(turnId: string): number | undefined
  /** Completed exchanges preceding this turn. Identify their questions without adding metadata to provider messages. */
  history(signal?: AbortSignal, identifyUser?: (user: AgentMessage, turnId: string) => void): Promise<AgentMessage[]>
  text(text:string):void
  finish(text:string,failed:boolean):void
}
type Start=(message:VisibleChatMessage,loop:object)=>FileChatTurn
const chats=new WeakMap<AgentTransport,Start>()
export function bindFileChat(transport:AgentTransport,start:Start){
  chats.set(transport,start)
  return ()=>{if(chats.get(transport)===start)chats.delete(transport)}
}
export function startFileChat(transport:AgentTransport,message:VisibleChatMessage,loop:object){
  return chats.get(transport)?.(message,loop)
}
