// Independent offline check. Verify Ed25519 receipts against public trial keys.
// Token counts refer to the recorded CLI surface only, never to model usage.
import { strict as assert } from 'node:assert'
import { createRequire } from 'node:module'
import { createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const req=createRequire(join(process.env.MAIN,'package.json'))
const {encode}=req('gpt-tokenizer/encoding/o200k_base')
const base=process.argv[2]
const read=(...args)=>readFileSync(join(base,...args),'utf8')
const tally={}
for (const seat of process.argv.slice(3)) {
  const rows=read(seat,'traffic.jsonl').trim().split('\n').map(r=>JSON.parse(r))
  const results={outputTokens:0,argumentTokens:0,signatures:0,byCommand:Object.create(null)}
  const len=s=>encode(s).length
  for (const r of rows) {
    const command = r.args[0]==='claim' ? r.args.slice(0,2).join(' ') : r.args[0]
    const usage = results.byCommand[command] ??= {calls:0,errors:0,outputTokens:0,argumentTokens:0}
    const output = len(r.stdout)+len(r.stderr)
    const input = len(JSON.stringify(r.args))+len(r.input)
    usage.calls++
    usage.errors+=Number(r.exit!==0)
    usage.outputTokens+=output
    usage.argumentTokens+=input
    results.outputTokens+=output
    results.argumentTokens+=input
    if (r.exit || r.args[0]!=='claim' || !['submit','approve','reject'].includes(r.args[1])) continue
    const {receipt}=JSON.parse(r.stdout)
    const {actor,action,signature}=receipt.signed
    const policy=JSON.parse(read(seat.startsWith('market')?'market':'lowdb','trusted.json'))
    const {publicKey,role}=policy.principals[actor]
    const key=createPublicKey({key:Buffer.from(publicKey,'base64'),format:'der',type:'spki'})
    assert.equal(key.asymmetricKeyType,'ed25519')
    assert(verify(null,Buffer.from(JSON.stringify(action)),key,Buffer.from(signature,'base64')))
    assert.equal(action.kind,r.args[1])
    assert.equal(role,action.kind==='submit'?'analyst':'reviewer')
    if (action.kind==='submit') assert.deepEqual(action.batch,JSON.parse(r.input).batch)
    else assert.equal(action.id,r.args[2])
    results.signatures++
  }
  tally[seat]=results
}
console.log(JSON.stringify(tally))
