import assert from 'node:assert/strict'

export async function expectAnchoredAssistantSend(page){
 // Hold the dock at an intermediate width so scroll-into-view runs during expansion.
 const style=await page.addStyleTag({content:'.app-main > .ai-dock {width:220px;transition:none}'})
 try{
  const positions=await page.locator('.ai-panel').getByRole('button',{name:'Send',exact:true}).evaluate(button=>{
   const before=button.getBoundingClientRect().left
   button.scrollIntoView({inline:'nearest',block:'nearest',behavior:'instant'})
   return [before,button.getBoundingClientRect().left]
  })
  assert.equal(positions[1],positions[0])
 }finally{
  await style.evaluate(element=>element.remove())
 }
}
