// Compare the same confirmed items and view. Only CLI output is measured.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join} from 'node:path'

const folder = process.argv[2]
const cases = JSON.parse(readFileSync(new URL('frozen/gates.json',import.meta.url))).assignments
const json = (...path)=>JSON.parse(readFileSync(join(folder,...path)))
const saved = process.argv.includes('--verify-only') && json('..','payload-summary.json')
let encode
if (!saved) {
  const req=createRequire(join(process.env.MAIN,'package.json'))
  assert.equal(req('gpt-tokenizer/package.json').version,'3.4.0')
  encode=req('gpt-tokenizer/encoding/o200k_base').encode
}
const sums = {full:0,brief:0}
const groups={}
for (const name of cases) {
  const read = type=>readFileSync(join(folder,name+'-'+type+'.json'),'utf8')
  const full=JSON.parse(read('full')), brief=JSON.parse(read('brief'))
  const expected = json('..','..','observations',name,name+'-final.json')
  assert.deepEqual(full,expected.claimList)
  assert.deepEqual(brief,expected.active)
  assert.equal(full.view,brief.view)
  assert.equal(full.items.length,brief.items.length)
  assert(!full.nextOffset && !brief.nextOffset)
  for (const [i,row] of full.items.entries()) {
    const small=brief.items[i]
    assert(row.active && row.evidenceStatus==='valid')
    for (const key of Object.keys(row)) {
      if (!['task','module','site','schema','evidence','extent'].includes(key)) assert.deepEqual(small[key],row[key],key)
    }
    assert.deepEqual(small.citations,row.evidence.map(e=>[e.role,e.file,...e.span]))
  }
  const group=groups[name]={items:full.items.length}
  for (const kind of ['full','brief']) {
    const text = read(kind)
    const outputTokens = saved ? saved.groups[name][kind].outputTokens : encode(text).length
    group[kind]={bytes:Buffer.byteLength(text),outputTokens}
    sums[kind]+=outputTokens
  }
}
const result={groups,sums,reduction:1-sums.brief/sums.full}
if (saved) assert.deepEqual(result,saved)
else console.log(JSON.stringify(result,null,2))
