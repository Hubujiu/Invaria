'use strict'
// The whole viewer is local. Recreate its indexes and detach old handlers
// on each switch, without touching the verdict or changing the source data.
const payload=JSON.parse(document.querySelector('#data').textContent)
let session
function showBuild(id,mode,issue,filter) {
  const view=payload.model.variants?.find(v=>v.variant===id)
  const data=view?{...payload,...payload.layouts.find(l=>l.variant===id),model:{...payload.model,...view}}:payload
  session?.abort()
  session=new AbortController()
  const listen=(target,event,handler,capture=false)=>target.addEventListener(event,handler,{signal:session.signal,capture})
  mount(data,mode,issue,filter,listen)
  // The sandboxed offline collection cannot inspect the child DOM. Share
  // just the selection index, never source, filenames or model content.
  if(data.model.checks && window!==window.parent && location.href==='about:srcdoc')
    window.parent.postMessage({invariaBuild:data.model.checks.findIndex(c=>c.id===data.model.variant)},'*')
}
showBuild(payload.model.diagnostics[0]?.variant)
