// Independent checks on published artifacts only. No Invaria or test private keys.
import assert from 'node:assert/strict'
import {createHash,createPublicKey,verify} from 'node:crypto'
import {readFileSync,readdirSync,existsSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join} from 'node:path'

const [, , root, ...flags] = process.argv
const read = (...path)=>readFileSync(join(root,...path),'utf8')
const json = (...p)=>JSON.parse(read(...p))
const hash = buf=>createHash('sha256').update(buf).digest('hex')
const totals = {}
let size
if (flags.includes('--tokens')) {
  const {encode} = createRequire(join(process.env.MAIN,'package.json'))('gpt-tokenizer/encoding/o200k_base')
  size = s=>encode(s).length
}
const tree = json('sources','manifest.json')
const neutral=flags.includes('--transfer')
const labels = readFileSync(new URL(neutral?'../m3/transfer.sha256':'./labels.sha256',import.meta.url),'utf8')
for (const row of labels.trim().split('\n')) {
  const [sum,path]=row.split('  ')
  assert.equal(hash(read(path)),sum)
}
function fileFor(project) {
  const files=new Map()
  for (const [file,data] of Object.entries(tree[project].files)) {
    const b=readFileSync(join(root,'sources',project,file==='LICENSE'?file:file+'.txt'))
    assert.equal(b.length,data.bytes)
    assert.equal(hash(b),data.sha)
    assert.equal(createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex'),data.blob)
    const text=b.toString('utf8')
    const lines=[0]
    for (const m of text.matchAll(/\r\n?|\n/g)) lines.push(m.index+m[0].length)
    files.set(file,{b,lines,text})
  }
  return e=>{
    const {b,lines,text}=files.get(e.file)
    const [a,x,c,y]=e.span
    const [start,end]=e.bytes
    assert(a>=1 && x>=1 && c>=a && y>=1 && c<=lines.length && end>start && end<=b.length)
    assert.equal(start,Buffer.byteLength(text.slice(0,lines[a-1]+x-1)))
    assert.equal(end,Buffer.byteLength(text.slice(0,lines[c-1]+y-1)))
    assert.equal(hash(b),e.sha)
    assert.equal(hash(b.subarray(start,end)),e.digest)
  }
}

function signed(policy,actor,payload,view,request,kind) {
  const {publicKey,role}=policy.principals[actor]
  const key=createPublicKey({key:Buffer.from(publicKey,'base64'),format:'der',type:'spki'})
  assert.equal(role,kind==='submit' || kind.startsWith('task-') ? 'analyst':'maintainer')
  assert.equal(key.asymmetricKeyType,'ed25519')
  assert.equal(payload.actor,actor)
  const {action,signature}=payload
  assert(verify(null,Buffer.from(JSON.stringify(action)),key,Buffer.from(signature,'base64')))
  assert.equal(action.view,view)
  assert.equal(action.request,request)
  assert.equal(action.kind,kind)
  return action
}

function trial(arm) {
  const folder=join('panels',arm)
  const get=(...p)=>json(folder,...p)
  const phases=get('stages.json')
  const genesis=get('sync.json').result
  const project=Object.keys(tree).find(name=>tree[name].ref===genesis.revision)
  const label=json('final-labels',project+'.json')
  const policy=get('policy.json')
  assert.deepEqual(policy.questions,[])
  if (neutral) {
    const plan=JSON.parse(readFileSync(new URL('../m3/transfer-plan.json',import.meta.url),'utf8'))
    const {principals,...design}=policy
    assert.deepEqual(design,plan.policy)
    assert.deepEqual(Object.keys(principals).sort(),['author','reviewer'])
    assert.equal(genesis.revision,plan.revision)
    assert.equal(genesis.files,plan.files)
    assert(arm in plan.arms)
  } else assert.equal(policy.entities.resource.binding,label.to)
  assert.notEqual(policy.principals.author.publicKey,policy.principals.reviewer.publicKey)
  const evidence=fileFor(project)
  const seen = new Map()
  const activities={}
  const actors={}
  let current=genesis.view
  const summary=totals[arm]={project,activities,actors,signatures:0,verifiedSpans:0}
  assert.equal(get('initial.json').observed.check.truth,'UNKNOWN')
  for (const role of ['author','reviewer','reader']) {
    const p=join(folder,'seats',role)
    const blocked=existsSync(join(root,p,'blocked.jsonl'))?read(p,'blocked.jsonl').trim().split('\n').length:0
    const calls=read(p,'calls.jsonl').trim().split('\n').map(s=>JSON.parse(s))
    actors[role]={blocked,calls:calls.length,errors:calls.filter(r=>r.exit).length}
    calls.forEach((row,i)=>assert.equal(row.n,i+1))
    seen.set(role,calls)
  }
  const cursor={author:1,reviewer:1,reader:1}
  let endBlind
  const approved = new Set()
  const submitted = new Map()
  const previews=new Map()
  const examined=new Map()
  for (const phase of phases) {
    const role=phase==='read'?'reader':['leaf','summary','redo-leaf','redo-summary'].includes(phase)?'author':'reviewer'
    const sealed=get('seats',role,phase+'.json')
    assert.equal(sealed.assignment.question,label.question)
    assert.equal(sealed.assignment.stage,phase)
    assert.equal(sealed.first,cursor[role])
    assert(sealed.first<=sealed.last)
    if (role==='reader') assert.deepEqual(sealed.assignment.probes,label.probes.map(p=>p.ask))
    else assert(!sealed.assignment.probes)
    if (phase==='blind') endBlind=sealed.ended
    if (phase==='review') assert(sealed.started>=endBlind)
    const stats=activities[phase]={calls:0,errors:0,signatures:0,ms:0,elapsedMs:Math.round(1000*(sealed.ended-sealed.started))}
    if (size) Object.assign(stats,{argumentTokens:0,outputTokens:0,taskTokens:size(JSON.stringify(sealed.assignment)),answerTokens:size(JSON.stringify(sealed.answer))})
    for (const row of seen.get(role).slice(sealed.first-1,sealed.last)) {
      const {args,stdout,stderr,view}=row
      assert.equal(view,current)
      assert.equal(row.stage,phase)
      assert(row.at>=sealed.started && row.end<=sealed.ended)
      cursor[role]++
      const cmd=['claim','task'].includes(args[0]) ? args.slice(0,2).join(' '):args[0]
      if (role==='reader') {
        assert(['effects','guide','claim list','knowledge'].includes(cmd))
        if (cmd==='claim list') assert(args.includes('--active'))
      }
      if (phase==='blind') assert(['guide','search','find','inspect','context','files','anchors','read','directories'].includes(cmd))
      stats.calls++
      stats.ms+=(row.end-row.at)*1000
      if (size) {
        stats.outputTokens+=size(stdout)+size(stderr)
        stats.argumentTokens+=size(JSON.stringify(args))
      }
      if (row.exit) { stats.errors++; continue }
      if (cmd==='guide') continue
      const body=JSON.parse(stdout)
      if (!body.receipt) {
        assert.equal(body.view,view)
        if (role==='reviewer' && cmd==='review' && body.stamp) {
          assert.equal(body.claim,args[1])
          assert.equal(body.status,'pending')
          previews.set(body.stamp,body)
        }
        continue
      }
      const kind=cmd==='claim propose'?'submit':args[0]==='task'?'task-'+args[1]:args[1]
      const action=signed(policy,role,body.receipt.signed,view,role+'-'+row.n,kind)
      assert.notEqual(body.view,current)
      current=body.view
      if (kind==='task-open') {
        assert.match(action.question.id,/^agent_/)
        assert.equal(action.question.id,body.receipt.key)
      } else {
        assert.equal(kind==='submit'?action.proposal.id:action.id,args[2])
        if (kind==='submit') {
          assert.equal(body.receipt.ids.length,1)
          assert.equal(action.batch.length,1)
          submitted.set(body.receipt.ids[0],action.batch[0])
        }
        if (kind==='approve') {
          assert(sealed.assignment.pending.includes(action.id))
          assert(submitted.has(action.id))
          if (submitted.get(action.id).notes) {
            assert(action.seen && action.probe && action.answer)
            const preview=previews.get(action.seen)
            assert.equal(preview.view,view)
            assert.equal(preview.claim,action.id)
            examined.set(action.id,preview.preview)
          }
          approved.add(action.id)
        }
      }
      summary.signatures++
      stats.signatures++
    }
    stats.ms=Math.round(stats.ms)
    assert.equal(sealed.view,current)
    if (phase==='blind') continue
    const snap=get(phase+'.json').observed
    assert.equal(snap.claims.view,current)
    if (snap.knowledge) {
      const released=snap.knowledge.items
      assert.equal(released.length,examined.size)
      for (const {reviewer,...rest} of released) {
        assert.equal(reviewer,'reviewer')
        assert.deepEqual(rest,examined.get(rest.id))
      }
    }
    for (const f of snap.claims.items) {
      const source=submitted.get(f.id)
      assert(source)
      for (const [k,v] of Object.entries(source)) assert.deepEqual(f[k],v)
      assert.equal(f.author,'author')
      if (f.active) assert(approved.has(f.id) && f.reviewer==='reviewer')
      if (phase==='read') {
        for (const e of f.evidence) evidence(e)
        summary.verifiedSpans+=f.evidence.length
      }
    }
  }
  for (const [r,rows] of seen) assert.equal(cursor[r],rows.length+1)
  const history=get('history.json')
  assert.equal(history.initial.view,current)
  if (history.revoke.wire) {
    const vote=JSON.parse(history.revoke.wire).receipt.signed
    const action=signed(policy,'reviewer',vote,current,'control-revoke','revoke')
    assert.equal(history.revoke.result,neutral||history.initial.witnesses.length?'withdrawn':'missing-witness')
    assert.equal(action.id,history.initial.witnesses[0] ?? history.initial.edges.write[0])
    assert.equal(history.revoke.state.truth,'UNKNOWN')
  }
}
const arms=flags.filter(s=>!s.startsWith('--'))
for (const arm of arms.length?arms:readdirSync(join(root,'panels')).sort()) trial(arm)
console.log(JSON.stringify(totals,null,2))
