// Only ordinary JSON data from a proposed tree may be read here. The set of
// files is derived from validated identifiers, never from a repository path.
import assert from 'node:assert/strict'
import { safePart, strictJSON } from '../snapshot.mjs'
import { ruleIds } from '../report.mjs'

const suitePattern=/^probe-[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const legacy=new Set(['go-method','drizzle-audit','native'])
const prefix='compiler/eval/runtime/'
export function isProbe(key){
  return legacy.has(key)||suitePattern.test(key)
}

// A newly added program has no previous row to compare. Check the gate
// contract from data alone, including when the proposed receipt was rebuilt.
function programEvidence(id,{exit,fail,unknown},{runtime}){
  assert(Array.isArray(fail)&&Array.isArray(unknown),id+' missing diagnostic lists')
  assert.equal(exit,fail.length||unknown.length?1:0,id+' gate exit')
  for(const [sites,review] of [[fail,false],[unknown,true]])for(const site of sites){
    const match=typeof site==='string' && /^[A-Z_]+@([^@:#]+):([1-9]\d*):([1-9]\d*)(?:#[\w-]+)?$/.exec(site)
    assert(match && match[1].split('/').every(safePart) &&
      Number.isSafeInteger(+match[2]) && Number.isSafeInteger(+match[3]),id+' diagnostic coordinates')
    const rule=site.slice(0,site.indexOf('@'))
    assert(ruleIds.includes(rule),id+' diagnostic rule')
    if(rule==='UNRESOLVED'||rule==='UNCERTAIN')assert(review,id+' review expected')
    if(rule==='OWNER_WRITE'||rule==='PRIVATE_ENTRY')assert(!review,id+' violation expected')
  }
  assert(runtime.every(value=>value && typeof value==='object' && Object.keys(value).length),
    id+' empty execution result')
}

export function readProbes(probes,source){
  const files=source.names.filter(n=>n.startsWith(prefix)).sort()
  const ids=Object.keys(probes).filter(k=>!legacy.has(k))
  for(const id of ids)assert(isProbe(id),'Invalid probe group '+id)
  const expected=ids.map(id=>prefix+id+'.json').sort()
  assert.deepEqual(files,expected,'Independent runtime files do not match the evaluation groups')
  const output={...probes}
  for(const id of ids){
    const file=prefix+id+'.json'
    const measurements=strictJSON(source.get(file).toString('utf8'),file)
    const group=probes[id]
    assert.deepEqual(Object.keys(group).sort(),Object.keys(measurements).sort(),id+' missing or extra program')
    output[id]=Object.fromEntries(Object.entries(group).map(([sample,observation])=>{
      const data=measurements[sample]
      assert.match(sample,/^[a-zA-Z0-9][\w-]*$/)
      assert(observation && !Array.isArray(observation) && typeof observation==='object' && Object.keys(observation).length,
        id+' missing static observation for '+sample)
      const keys=['sourceSHA256','runtime']
      if(Object.hasOwn(data,'alternate'))keys.push('alternate')
      assert.deepEqual(Object.keys(data).sort(),keys.sort(),id+' unexpected runtime fields for '+sample)
      assert(!keys.some(key=>Object.hasOwn(observation,key))&&!Object.hasOwn(observation,'alternate'),
        id+' static expectation shadows a measurement')
      assert.match(data.sourceSHA256,/^[a-f0-9]{64}$/)
      for(const key of ['runtime','alternate'])if(Object.hasOwn(data,key))
        assert(Array.isArray(data[key])&&data[key].length,id+' missing '+key+' for '+sample)
      if(id==='probe-program')programEvidence(id+'/'+sample,observation,data)
      return [sample,{...observation,...data}]
    }))
  }
  return output
}
