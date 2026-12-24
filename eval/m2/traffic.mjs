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
    const {actor,action,signature}=output.receipt.signed
    const {publicKey,role:identity}=policy.principals[actor]
    const key=createPublicKey({key:Buffer.from(publicKey,'base64'),format:'der',type:'spki'})
    assert.equal(actor,seat)
    assert.equal(action.view,view)
    assert.notEqual(output.view,view)
    assert.equal(action.request,seat+'-'+record.n)
    assert.equal(key.asymmetricKeyType,'ed25519')
    assert(verify(null,Buffer.from(JSON.stringify(action)),key,Buffer.from(signature,'base64')))
    const kind=cmd==='claim propose'?'submit':cmd==='task abstain'?'task-abstain':args[1]
    assert.equal(action.kind,kind)
    assert.equal(kind==='submit' ? action.proposal.id:action.id,args[2])
    assert.equal(identity,['submit','task-abstain'].includes(kind)?'analyst':'maintainer')
    assert.equal(action.reason ?? action.proposal.reason,args[args.indexOf('--reason')+1])
    total.signatures++
  }
  total.ms=Math.round(total.ms)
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
