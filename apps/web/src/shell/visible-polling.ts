/** Never start another automatic refresh while the previous one is pending. */
export function startVisiblePolling(poll:()=>Promise<void>,intervalMs:number,{immediate=false}={}){
 let pending=false
 async function tick(){
  if(pending)return
  pending=true
  try{await poll()}catch{/* The next interval can retry a transient failure. */}
  finally{pending=false}
 }
 if(immediate)void tick()
 const timer=setInterval(()=>{if(document.visibilityState==='visible')void tick()},intervalMs)
 return()=>clearInterval(timer)
}
