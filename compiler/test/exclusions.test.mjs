import assert from 'node:assert/strict'
import test from 'node:test'
import {auditProject,summarize} from './generalization/exclusions.mjs'

function sample() {
  const file='src/model.ts', name='Box.data', start=file+'#run', resource='state'
  const entry={file,line:2,column:1,end:4,role:'method'}
  const field={file,line:1,column:1,owner:'Box',member:'data'}
  const slot={kind:'collection',owner:'Box',member:'data'}
  const address=[file,1,1,name]
  const source={project:{repo:'test/example',files:{[file]:'hash'}},sites:[entry],primary:[{site:0,resource}],
    definitions:{state:{storage:'memory'}},locations:{state:{declarations:[field]}}}
  const facts={files:[{file,frameworks:[]}],resources:[],parseErrors:[],exports:{},calls:[],references:[],
    operations:[],imports:[],uncertainties:[],accesses:[],symbols:[
      {...entry,id:start,kind:'function',name:'run'},
      {...field,id:file+'#'+name,kind:'state',name,slot}]}
  const row={site:0,declaration:[file,2,1,'run'],complete:true,frontiers:0,confirmed:[],possible:[]}
  const details={declarations:[{address,slot}]}
  const scored={items:['read','write'].map(metric=>({metric,resource,site:0,truth:'no',result:'absent',complete:true}))}
  const run=load=>auditProject(source,{rows:[row],errors:[]},details,scored,load ?? (()=>facts)).rows
  return {source,facts,row,details,scored,address,start,file,run}
}

test('audit queries exact declarations and replays both sides of an in-place update',()=>{
  const {facts,row,scored,address,start,file,run}=sample()
  assert.deepEqual(run().map(r=>r.staticTruth),['false','false'])
  const point={file,line:3,column:1}
  facts.accesses.push({...point,from:start,kind:'write',binding:facts.symbols[1].id,provenance:'static',previous:point})
  for (const item of scored.items) {
    item.result='confirmed'
    item.truth='yes'
    row.confirmed.push({kind:item.metric,target:address,path:[[file,3,1,item.metric,'static']]})
  }
  const rows=run()
  assert.deepEqual(rows.map(r=>r.staticTruth),['true','true'])
  assert(rows.every(r=>r.start===start && r.binding===facts.symbols[1].id && !r.excluded && !r.prior))
  assert.equal(facts.accesses.length,1)
})

test('failed, clipped and mismatched replays keep both directions and supply no negative proof',()=>{
  for (const [reason,change] of [
    ['parseError',({facts})=>facts.parseErrors.push({})],
    ['incompleteSearch',({row})=>{row.truncated=true}],
    ['incompleteSearch',({row})=>{row.deferredTruncated=true}],
    ['incompleteSearch',({row})=>{row.unmatchedReturns=1}],
    ['unmatchedEntry',({row})=>{delete row.declaration}],
    ['predictionMismatch',({row})=>{row.frontiers++}],
    ['missingDeclaration',({details})=>{details.declarations=[]}],
    ['multipleDeclarations',({source})=>{
      const list=source.locations.state.declarations
      list.push({...list[0],member:'unmodeled'})
    }],
    ['ambiguousDeclaration',({facts})=>{
      facts.symbols.push({...facts.symbols[1],id:'different'})
    }]
  ]) {
    const input=sample()
    change(input)
    const rows=input.run()
    assert.deepEqual(rows.map(r=>r.skip),[reason,reason])
    assert(rows.every(r=>r.prior && !r.excluded))
  }
  const failure=sample().run(()=>{throw Error('unreadable dump')})
  assert.deepEqual(failure.map(r=>r.skip),['error','error'])
})

test('a newly excluded positive, unknown, dispute or initialization never increases verified negatives',()=>{
  const input=['no','yes','unknown','disputed','initial'].map(truth=>({
    truth,kind:'write',batch:'group',language:'ts',excluded:true,staticTruth:'false',prior:false}))
  const report=summarize([...input,{...input[0],prior:true},
    {...input[0],prior:true,excluded:false,staticTruth:'unknown'},
    {kind:'write',batch:'group',language:'ts',truth:'no',prior:true,skip:'multipleDeclarations'}])
  assert.equal(report.total,8)
  assert.deepEqual(report.addedNegatives,{byBatch:{group:{write:1}},byLanguage:{ts:{write:1}}})
  for (const r of input) assert.equal(report.byDirection.write[r.truth].added,1)
  const {prior,priorSkipped,excluded,lost}=report.byDirection.write.no
  assert.deepEqual([prior,priorSkipped,excluded,lost],[3,1,2,1])
  assert.equal(report.changed.length,6)
})
