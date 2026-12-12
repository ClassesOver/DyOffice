/** Both OpenAI wire formats report cache hits in the input token details. */
export function cachedInputTokens(details:unknown, invalid:()=>Error):number|undefined {
  if(details==null)return undefined
  if(typeof details!=='object'||Array.isArray(details))throw invalid()
  if(!('cached_tokens' in details)||details.cached_tokens==null)return undefined
  const count=details.cached_tokens
  if(typeof count!=='number'||!Number.isSafeInteger(count)||count<0)throw invalid()
  return count
}
