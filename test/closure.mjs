import { workspace } from './workspace.mjs'
import { fixture } from './helpers.mjs'
import { join } from 'node:path'

export const pathFiles = {
  'src/ui/start.js':"import {save} from '../app/service.js'\nexport function post(k) { return save(k) }\n",
  'src/app/service.js':"import {stock} from '../domain/api.js'\nexport function save(k) { stock.set(k,1) }\n",
  'src/domain/api.js':"export {stock} from './store.js'\n",
  'src/domain/store.js':'export const stock = new Map()\nexport function size() { return stock.size }\n',
  'docs/note.txt':'This source file must stay out of the journal.'
}

export async function closure(t,{git=false,approve=true}={}) {
  const w=workspace(t,pathFiles)
  const commit=(label='update')=>{
    w.git('add','-A')
    w.git('commit','-qm',label)
    return w.git('rev-parse','HEAD')
  }
  if (git) w.git('init','-q')
  const ref=git ? commit('initial') : undefined
  const principals={}
  const author=w.issue('reader','analyst',principals)
  const owner=w.issue('owner','maintainer',principals)
  const from='src/ui/start.js#post', mid='src/app/service.js#save', to='src/domain/store.js#stock'
  const context='order'
  const policy={schema:4,principals,domain:'src/**',modules:{ui:'src/ui',app:'src/app',domain:'src/domain'},
    entities:{stock:{binding:to,owner:'domain'}},
    rules:[{id:'owner',kind:'ownerWrite',entity:'stock'},
      {id:'facade',kind:'entrypoints',module:'domain',paths:['src/domain/api.js']},
      {id:'layers',kind:'layers',order:[['domain'],['app'],['ui']]},{id:'acyclic',kind:'noCycles'}],
    questions:[
      {id:'enter',predicate:'call',from,to:mid,context,question:'What does post call?'},
      {id:'set',predicate:'write',from:mid,to,context,watch:['src/domain/api.js'],question:'What is set?'},
      {id:'full',predicate:'summary',effect:'write',from,to,context,question:'How is inventory updated?'}]}
  w.pin(policy)
  const call=(cmd,args={})=>w.call(cmd,{...(ref && {ref}),...args})
  let {view}=await call('sync',{policy:w.policy})
  const vote=async (cmd,key,request,args)=>{
    const response=await call(cmd,{key,request,'expect-view':view,...args})
    view=response.view
    return response
  }
  async function accept(id,extras={}) {
    const claim=(await vote('claim propose',author,'submit-'+id,{id,site:id==='full'?0:1,
      condition:'Ordinary request <user>|[a](b)',reason:'Direct operation in the selected body',...extras})).receipt.ids[0]
    const {stamp}=await call('review',{id:claim})
    const review=stamp?{seen:stamp,probe:'What if set fails?',answer:'Exception propagates.'}:{}
    await vote('claim approve',owner,'approve-'+id,{id:claim,reason:'Checked the binding and call',...review})
    return claim
  }
  const ids=[]
  if (approve) {
    ids.push(await accept('enter'),await accept('set'))
    const notes=Object.entries({inputs:'post(k)',branches:'no guard',transform:'k unchanged, literal 1',
      request:'stock.set(k, 1)',order:'call save then set',failure:'no catch',limits:'memory only'})
      .map(([part,text])=>({hop:part==='inputs'?1:2,part,text}))
    ids.push(await accept('full',{requires:ids.slice(),notes}))
  }
  const dir=fixture(t).root
  const bundle=join(dir,'journal')
  const {digest}=await call('backup',{view,out:bundle})
  const restore={state:join(dir,'restored'),policy:w.policy,bundle,digest}
  return {...w,call,commit,ref,trust:policy,view,ids,owner,author,dir,bundle,digest,restore,from,to,accept,vote}
}
