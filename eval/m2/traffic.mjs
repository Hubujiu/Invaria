// Verify public trial signatures over the exact CLI wire bytes. No product imports.
// The tokenizer covers only visible argument/output strings, not model accounting.
import assert from 'node:assert/strict'
import {createPublicKey, verify} from 'node:crypto'
import {readFileSync, readdirSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join} from 'node:path'

const dir = process.argv[2]
const read = (...path)=>readFileSync(join(dir,...path),'utf8')
const json = (...path)=>JSON.parse(read(...path))
const verifyOnly = process.argv.includes('--verify-only')
let tokens
if (!verifyOnly) {
  const req=createRequire(join(process.env.MAIN,'package.json'))
  const {encode}=req('gpt-tokenizer/encoding/o200k_base')
  tokens=s=>encode(s).length
}
function verifyAction(policy,signed) {
  const {actor,action,signature} = signed
  const {publicKey,role} = policy.principals[actor]
  const key=createPublicKey({key:Buffer.from(publicKey,'base64'),format:'der',type:'spki'})
  assert.equal(key.asymmetricKeyType,'ed25519')
  assert(verify(null,Buffer.from(JSON.stringify(action)),key,Buffer.from(signature,'base64')))
  return role
}

const result = {}
for (const seat of readdirSync(join(dir,'seats')).sort()) {
  const [arm,role] = seat.split('-')
  const group = ({stockAgain:'stock',jsonAgain:'jsonB'})[arm] ?? arm
  const policy = json('observations',group,'policy.json')
  const records = read('seats',seat,'traffic.jsonl').trim().split('\n').map(r=>JSON.parse(r))
  const total = result[seat]={calls:0,errors:0,signatures:0,ms:0,outputTokens:0,argumentTokens:0,byCommand:{}}
  for (const record of records) {
    const {args,view,stdout,stderr} = record
    const cmd = ['task','claim'].includes(args[0]) ? args.slice(0,2).join(' ') : args[0]
    const metrics = total.byCommand[cmd] ??= {calls:0,errors:0,outputTokens:0,argumentTokens:0}
    for (const item of [metrics,total]) {
      item.calls++
      item.errors+=Number(record.exit!==0)
      if (!verifyOnly) {
        item.outputTokens+=tokens(stdout)+tokens(stderr)
        item.argumentTokens+=tokens(JSON.stringify(args))
      }
    }
    total.ms+=(record.end-record.start)*1000
    assert.equal(record.n,total.calls)
    if (role==='reader') {
      assert(['claim list','claim show','coverage','queue','graph','export','effects','status','task history','guide'].includes(cmd))
    }
    if (record.stage==='blind') assert(!['claim','queue','effects','graph','export','coverage'].includes(args[0]))
    if (record.exit || cmd==='guide' || stdout.startsWith('# Invaria')) continue
    const output = JSON.parse(stdout)
    if (!output.receipt) {
      assert.equal(output.view,view)
      continue
    }
    const {actor,action}=output.receipt.signed
    const identity=verifyAction(policy,output.receipt.signed)
    assert.equal(actor,seat)
    assert.equal(action.view,view)
    assert.notEqual(output.view,view)
    const repair=process.argv.includes('--repair')
    assert.equal(action.request,(repair?'repair-':'')+seat+'-'+record.n)
    if (repair) assert.equal(action.kind==='revoke',record.stage==='withdraw')
    const kind=cmd==='claim propose'?'submit':args[0]==='task'?'task-'+args[1]:args[1]
    assert.equal(action.kind,kind)
    assert.equal(identity,['submit','task-abstain','task-open'].includes(kind)?'analyst':'maintainer')
    if (kind==='task-open') {
      assert.match(action.question.id,/^agent_/)
      assert.equal(action.question.id,output.receipt.key)
      for (const key of ['question','from','to','context','predicate','effect']) {
        const pos=args.indexOf('--'+key)
        assert.equal(action.question[key],pos<0 ? undefined:args[pos+1])
      }
    } else {
      assert.equal(kind==='submit' ? action.proposal.id:action.id,args[2])
      assert.equal(action.reason ?? action.proposal.reason,args[args.indexOf('--reason')+1])
    }
    total.signatures++
  }
  total.ms=Math.round(total.ms)
}
if (process.argv.includes('--supplement')) {
  let simulated = 0
  for (const group of ['lowdb','stock']) {
    const policy = json('observations',group,'policy.json')
    const original = json('observations',group,group+'-final.json').active
    for (const [label,record] of Object.entries(json('supplement',group+'.json'))) {
      const {signed} = record.change.receipt
      const {action} = signed
      assert.equal(verifyAction(policy,signed),'maintainer')
      assert.equal(signed.actor,group+'-reviewer')
      assert.equal(action.reason,'SIMULATION in an isolated copy')
      assert.equal(action.request,'sim-'+label)
      assert.equal(action.view,original.view)
      assert(['revoke','dispute'].includes(action.kind))
      assert.equal(original.items.find(f=>f.id===action.id).question+'-'+action.kind,label)
      simulated++
    }
  }
  assert.equal(simulated,16)
  console.error('Verified 16 separate simulated decisions.')
}
for (const [flag,group] of [['--private-field','discovery'],['--qualified-field','qualification']]) {
  if (!process.argv.includes(flag)) continue
  const sample=json(group,'private-field.json')
  assert.equal(sample.simulated,true)
  const [atom]=sample.active[1]
  const checks=[['task-open','analyst'],['submit','analyst'],['approve','maintainer']]
  assert.equal(sample.operations.length,checks.length)
  let view=sample.sync[0].view
  for (const [i,entry] of sample.operations.entries()) {
    const {action}=entry.receipt.signed
    assert.equal(action.kind,checks[i][0])
    assert.equal(verifyAction(sample.policy,entry.receipt.signed),checks[i][1])
    assert.equal(action.view,view)
    view=entry.view
    if (i===0) assert.equal(action.question.to,atom.to)
    else {
      assert.deepEqual(entry.receipt.ids,[atom.id])
      if (i===1) {
        for (const [k,v] of Object.entries(action.batch[0])) assert.deepEqual(atom[k],v)
      } else assert.equal(action.id,atom.id)
    }
  }
  console.error('Verified 3 simulated private-field actions in',group)
}
if (verifyOnly) {
  const saved=json('traffic.json')
  assert.deepEqual(Object.keys(saved).sort(),Object.keys(result).sort())
  for (const [seat,item] of Object.entries(result)) {
    for (const k of ['calls','signatures','errors','ms']) assert.equal(item[k],saved[seat][k])
  }
  console.log('Verified',Object.keys(result).length,'seats,',
    Object.values(result).reduce((s,r)=>s+r.signatures,0),'signatures.')
} else console.log(JSON.stringify(result,null,2))
