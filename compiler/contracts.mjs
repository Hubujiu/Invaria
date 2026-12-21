// L1 deals only in declared public identities, signatures and signed observations.
// No repository file is loaded as a module. Verification uses Node's built-in API.
import { createPublicKey, verify } from 'node:crypto'
import { hash, proofFile, safePart, strictJSON, testDir } from './snapshot.mjs'

const binary=(s,n)=>typeof s==='string' && s.length===Math.ceil(n/3)*4 &&
  Buffer.from(s,'base64').length===n && Buffer.from(s,'base64').toString('base64')===s
function keyOf(key) {
  if(!binary(key,44))return
  try {
    const k=createPublicKey({key:Buffer.from(key,'base64'),format:'der',type:'spki'})
    if(k.asymmetricKeyType==='ed25519' && k.export({format:'der',type:'spki'}).toString('base64')===key)return k
  } catch { /* unknown key or format */ }
}
const short=(value,n)=>typeof value==='string' && value.trim().length>0 && value.length<=n
export function validateContracts(policy,{record,name,requireValue}) {
  if(policy.contracts===undefined)return
  requireValue(record(policy.contracts) && Object.keys(policy.contracts).length,'expected named entry contracts')
  for(const [id,c] of Object.entries(policy.contracts)) {
    requireValue(name.test(id) && record(c) && Object.keys(c).every(k=>['entity','entry','signature','verify'].includes(k)) &&
      typeof c.entity==='string' && Object.hasOwn(policy.entities,c.entity) &&
      policy.entities[c.entity].public.includes(c.entry) && (c.signature!==undefined || c.verify!==undefined) &&
      (c.signature===undefined || short(c.signature,8192)), 'invalid public contract '+id)
    const v=c.verify
    if(v===undefined)continue
    requireValue(record(v) && Object.keys(v).length===4 && short(v.intent,1000) &&
      short(v.test,2048) && v.test.startsWith(testDir+'/') && v.test.split('/').every(safePart) &&
      Array.isArray(v.assertions) && v.assertions.length && v.assertions.length<=128 &&
      v.assertions.every(a=>typeof a==='string' && name.test(a)) &&
      new Set(v.assertions).size===v.assertions.length && keyOf(v.key), 'invalid verifier '+id)
  }
}

const fingerprint=files=>hash(JSON.stringify(Object.keys(files).sort().map(f=>[f,hash(files[f])])))

// A reproducible content identity also works before the branch has a merge
// commit. Include every selected source, all verifier inputs, the complete
// trusted policy and build matrix. Receipts and explanatory text are excluded.
export function verificationInputs(input,variant) {
  return {sources:fingerprint(input.sources),roots:input.sourceRoots??['src'],
    policy:hash(input.policy),analysis:input.analysis===undefined?null:hash(input.analysis),
    tests:fingerprint(input.tests??{}),...(variant && {variant})}
}
export function verificationSubject(id,{sources,roots,policy,analysis,tests,variant}) {
  // Preserve the v1 encoding for a single build. Named profiles, including
  // default in a matrix, each need an observation of their own.
  const inputs={sources,roots,policy,analysis,tests,...(variant && {variant})}
  return hash(JSON.stringify(['invaria.subject/v1',id,inputs]))
}
// A verifier can disclose integer equality checks. Other observations
// remain pass/fail only. Reject inconsistent or unsigned display values.
export function validMeasurements(results,values) {
  return Array.isArray(values) && values.length===results.length && values.some(row=>row!==null) &&
    values.every((row,i)=>row===null || Array.isArray(row)&&row.length===2&&row.every(Number.isSafeInteger)&&
      (row[0]===row[1])===(results[i]==='pass'))
}
export function statement(subject,results,measurements) {
  return Buffer.from(JSON.stringify(measurements===undefined?['invaria.test/v1',subject,results]:
    ['invaria.test/v2',subject,results,measurements]))
}

function verification(id,spec,input,inputs,proofs) {
  const {test,intent,assertions,key}=spec
  const subject=verificationSubject(id,inputs)
  const result={test,intent,assertions,subject,authority:key,state:'required',...(inputs.variant&&{variant:inputs.variant})}
  if(!input.tests?.[test]?.trim())return {...result,reason:'missing-test'}
  if(proofs && !Object.hasOwn(proofs,subject))return {...result,reason:'missing-proof'}
  const proof=proofs?.[subject]
  if(!proof || typeof proof!=='object' || Array.isArray(proof))return {...result,reason:'invalid-proof'}
  const {results,signature,measurements}=proof
  if(Object.keys(proof).length!==(measurements===undefined?2:3) || !Array.isArray(results) || results.length!==assertions.length ||
    !results.every(r=>r==='pass'||r==='fail') || !binary(signature,64) ||
    measurements!==undefined && !validMeasurements(results,measurements) ||
    !verify(null,statement(subject,results,measurements),keyOf(key),Buffer.from(signature,'base64')))
    return {...result,reason:'invalid-proof'}
  return {...result,state:results.includes('fail')?'failed':'passed',results,...(measurements&&{measurements})}
}

export function enforceContracts(policy,{entities,symbols,input,report,policySite,variant}) {
  if(!policy.contracts)return
  let inputs,proofs
  const contracts=[]
  for(const [id,c] of Object.entries(policy.contracts)) {
    const e=entities.find(item=>item.id===c.entity)
    const target=e.targets[policy.entities[c.entity].public.indexOf(c.entry)]
    const fn=symbols.get(target), site=fn??policySite
    const info={id,entity:c.entity,entry:c.entry,target,signature:fn?.signature,kind:fn?.signatureKind}
    if(c.signature!==undefined) {
      info.expected=c.signature
      if(c.signature!==fn?.signature) {
        const resolved=!!fn?.signature
        const d=report(resolved?'SIGNATURE':'SIGNATURE_UNKNOWN',site,
          '公开契约 '+id+' 的入口 '+c.entry+(resolved?' 声明已变更':' 缺少可验证的签名'),
          c.entity,resolved?'violation':'unknown')
        d.contract=id
      }
    }
    if(c.verify) {
      if(!inputs) {
        inputs=verificationInputs(input,variant)
        // A damaged proof is an unmet obligation. Preserve the rest of the
        // gate, source locations, SARIF and the requests for re-verification.
        try {proofs=strictJSON(input.proofs??'{}',proofFile)}
        catch {proofs=null}
        if(typeof proofs!=='object'||Array.isArray(proofs))proofs=null
      }
      const v=info.verification=verification(id,c.verify,input,inputs,proofs)
      if(v.state!=='passed') {
        const failed=v.state==='failed'
        const d=report(failed?'TEST_FAILED':'TEST_REQUIRED',site,'业务契约 '+id+
          (failed?' 有未通过的测试断言':' 需要当前源码和测试对应的受信验证记录'),c.entity,failed?'violation':'unknown')
        d.contract=id
      }
    }
    contracts.push(info)
  }
  return {contracts,...(inputs && {verificationInputs:inputs})}
}

// Read-only aid for selecting a declaration to pin and dispatching a trusted test.
export function contractManifest(model) {
  const {contracts=[],verificationInputs,entities,facts}=model
  const byId=new Map(facts.symbols.map(s=>[s.id,s]))
  const entries=entities.flatMap(e=>e.targets.map((target,i)=>{
    const fn=byId.get(target)
    return {entity:e.id,entry:e.entries[i],target,kind:fn?.signatureKind,signature:fn?.signature??null}
  }))
  return {entries,contracts,verificationInputs,...(model.variant&&{variant:model.variant}),
    ...(model.variants && {variants:model.variants.map(contractManifest)})}
}
