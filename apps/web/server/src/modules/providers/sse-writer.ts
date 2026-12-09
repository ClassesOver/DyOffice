import type {ServerResponse} from 'node:http'

/** Keep output accounting and backpressure local to one SSE response. */
export function createProviderSseWriter(
  response: Pick<ServerResponse, 'destroyed' | 'write' | 'off' | 'once'>,
  signal: AbortSignal,
  maxOutputBytes: number,
) {
  let bytes=0
  return async function write(event:string,value:unknown,terminal=false) {
    if(signal.aborted || response.destroyed) throw Error('Disconnected')
    const frame=`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`
    if(!terminal && (bytes+=Buffer.byteLength(frame))>maxOutputBytes)throw Error('Output limit')
    const flowing=response.write(frame)
    // Two fixed, small terminal frames may be queued, but must not hang
    // beyond the coordinator deadline waiting on a non-reading peer.
    if(flowing || terminal)return
    await new Promise<void>((resolve,reject)=>{
      const cleanup=()=>{response.off('drain',drain);response.off('close',closed);response.off('error',closed)}
      const drain=()=>{cleanup();resolve()}
      const closed=()=>{cleanup();reject(Error('Disconnected'))}
      response.once('drain',drain);response.once('close',closed);response.once('error',closed)
    })
  }
}
