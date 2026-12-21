// A selected tab does not mean the decompressed document is ready. The map
// picker then replaces its initial hidden iframe. Share one navigation deadline
// across all three phases and keep ordinary click/locator timeouts separate.
const navigationMs=30_000
export function configureReview(page){
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(navigationMs)
}
function deadline(page,key){
  const end=performance.now()+navigationMs
  return async (phase,run)=>{
    // A timeout of zero would disable the deadline.
    const timeout=Math.max(1,Math.floor(end-performance.now()))
    try{return await run(timeout)}
    catch(cause){
      const {width,height}=page.viewportSize()??{}
      throw new Error(`Review ${key} at ${width}x${height} failed during ${phase} (${navigationMs} ms document budget)`,{cause})
    }
  }
}

export async function waitForReader(page,key,until=deadline(page,key)){
  await until('reader load',timeout=>page.waitForFunction(id=>{
    const frame=document.getElementById('reader')
    return frame?.dataset.ready===id&&frame.getClientRects().length===1
  },key,{timeout}))
  // The shell owns a single direct child. Use its Frame for this selection.
  // A chained locator would repeatedly resolve an 11 MB srcdoc attribute.
  const children=page.mainFrame().childFrames()
  if(children.length!==1)throw new Error('Expected one review frame for '+key)
  // The Frame URL can still be empty for an opaque sandbox in Chromium.
  const srcdoc=await until('reader document',timeout=>children[0].locator('html').evaluate(
    ()=>location.href.split('#')[0]==='about:srcdoc',null,{timeout}))
  if(!srcdoc)throw new Error('Unexpected review document for '+key)
  return children[0]
}

export async function waitForMaps(page){
  const until=deadline(page,'maps')
  const view=await waitForReader(page,'maps',until)
  const download=view.locator('#download[download="Invaria-warehouse-good.html"][href]')
  await until('warehouse selection',timeout=>download.waitFor({state:'attached',timeout}))
  // The picker replaces this inner frame on every project or state change.
  const map=view.frameLocator('#map:not([hidden])')
  await until('nested map render',timeout=>map.locator('.status.pass').waitFor({timeout}))
  return {view,map}
}
