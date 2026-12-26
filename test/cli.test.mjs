import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import pkg from '../package.json' with {type: 'json'}
import { failure } from '../src/util.mjs'
import { cli, fixture, market, project, run } from './helpers.mjs'

test('CLI help and discovery describe exactly the callable methods', () => {
  assert.equal(run(['src/cli.mjs', '-v']).stdout.trim(), pkg.version)
  const help = run(['src/cli.mjs', '-h'])
  assert.equal(help.status, 0)
  const tools = cli(['--describe'])
  assert.deepEqual(tools.map(t => t.name), ['guide','files','search','read','context','diff','verify',
    'sync','watch','policy show','policy validate','policy diff','backup','restore','history','status','coverage','changes','directories','anchors','find','inspect','check','pr','impact','queue','task','task show','task history','task open','task take',
    'task release','task abstain','claim propose','claim submit',
    'claim list','claim show','claim approve','claim reject','claim revoke','claim return','claim dispute','review','knowledge','effects','resolve','route','refs','triage','graph','export'])
  for (const tool of tools) {
    assert.ok(help.stdout.includes(tool.name))
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.equal(Object.hasOwn(tool, 'execute'), false)
  }
  assert.deepEqual(cli(['verify','--describe']), tools.find(t=>t.name==='verify'))
  assert.match(run(['src/cli.mjs', 'help','search']).stdout, /--context/)
  assert.match(run(['src/cli.mjs','verify','--help']).stdout, /--snapshot STRING\s+必填/)
})

test('the previous executable forwards discovery and never silently passes old gate requests', () => {
  const bin = 'compiler/cli.mjs'
  assert.equal(run([bin,'--version']).stdout.trim(),pkg.version)
  assert.deepEqual(JSON.parse(run([bin,'guide','L1']).stdout),cli(['guide','L1']))
  const old = run([bin,'check','--root',market,'--init-from-repo'])
  assert.equal(old.status,2)
  assert.equal(old.stdout,'')
  assert.equal(JSON.parse(old.stderr).error.code,'ERR_PARSE_ARGS_UNKNOWN_OPTION')
})

test('guide covers each layer and needs neither a project nor a model', () => {
  const guide = cli(['guide', '--root', 'does-not-exist'])
  const formatted = run(['src/cli.mjs','guide','--pretty','--json'])
  assert.equal(formatted.stdout, JSON.stringify(guide,null,2)+'\n')
  assert.deepEqual(Object.keys(guide.layers), ['L2','L1','L3'])
  assert.match(guide.role, /AI/)
  for (const layer of ['L1','L2','L3']) {
    const one = cli(['guide',layer.toLowerCase()])
    assert.deepEqual(one.layers, {[layer]:guide.layers[layer]})
    assert.equal(one.example.claims[0].layer, layer)
  }
})

test('positional, flags and structured stdin requests agree', () => {
  const where = ['--root',market]
  const result = cli([...where,'search','stock.set','--context=1','--limit','1'])
  assert.equal(result.total, 2)
  assert.equal(result.items[0].cite, 'src/inventory/balance.ts:9-11')
  const args = {query:'stock.set',context:1,limit:1}
  assert.deepEqual(cli(['search','--input',JSON.stringify(args),...where]), result)
  assert.deepEqual(cli(['search','--input','-',...where],0,{input:JSON.stringify(args)}),result)
  const cited = cli(['context',result.items[0].cite,'src/ledger/index.ts:2',...where,'--snapshot',result.snapshot])
  assert.equal(cited.items[0].source, result.items[0].source)
  assert.equal(cited.items.length, 2)
  const read = cli(['read','src/inventory/balance.ts','9','--lines','3', ...where])
  assert.equal(read.source, result.items[0].source)
  assert.equal(read.nextLine, 12)
  assert.deepEqual(cli(['context','--ranges',JSON.stringify(cited.items.map(x=>x.cite)),...where]),cited)
})

for (const [name,root,report] of [
  ['market','examples/market','examples/market.review.json'],
  ['operands','examples/operands','examples/operands.review.json'],
  ['Saleor','test/saleor','test/saleor/decrease.review.json']
]) {
  test('review example has replayable L1/L2/L3 citations: ' + name, () => {
    const input = fs.readFileSync(path.join(project, report))
    const data = cli(['verify','--root',root,'--input','-','--show'], 0, {input})
    assert.ok(data.claims.L1 && data.claims.L2 && data.claims.L3 && data.unknowns)
    assert.equal(data.semantics, 'unchecked')
    assert.equal(data.citations, data.items.length)
    assert.ok(data.items.every(item => item.source.trim()))
    assert.deepEqual(data.report.claims, JSON.parse(input).claims)
    assert.ok(!('verdict' in data))
  })
}

test('a changed retry guard requires separate evidence for each Git revision', t => {
  const {root,git,put} = fixture(t)
  const {src,question,claims,unknowns} = JSON.parse(fs.readFileSync(path.join(project,'examples/market.review.json')))
  for (const name of src.split(',')) fs.cpSync(path.join(market,name),path.join(root,name),{recursive:true})
  const runHere = (...args) => cli([...args,'--root',root,'--src',src])
  const verify = (input,status=0) => cli(['verify','--root',root,'--input','-','--show'],status,{input:JSON.stringify(input)})
  git('init','-q')
  git('add','.')
  git('commit','-qm','before')
  const {snapshot,revision} = runHere('files','--ref','HEAD')
  const before = {src,question,claims,unknowns,snapshot,ref:'HEAD'}
  assert.equal(verify(before).claims.L3,1)
  const file = 'src/inventory/index.ts'
  const code = fs.readFileSync(path.join(root,file),'utf8')
  put(file,code.replace("if (previous) return previous.state === 'held'", "if (previous && previous.state !== 'held') return false"))
  git('commit','-qam','change retry behavior')
  const diff = runHere('diff',revision,'--ref','HEAD')
  assert.equal(diff.base.snapshot,snapshot)
  assert.deepEqual(diff.items,[{file,change:'modified',before:file+':8',after:file+':8'}])
  assert.equal(verify(before,1).error.code,'STALE_SNAPSHOT')
  const old = verify({...before,ref:revision})
  assert.match(old.items[0].source,/if \(previous\) return/)
  const changed = {layer:'L3', text:'若凭证为 held，重试仍进入 hold，库存足够时可再次扣减。',
    evidence:[file+':5-12','src/inventory/receipts.ts:4-8','src/inventory/balance.ts:7-12']}
  const after = verify({src,question,claims:[changed],unknowns,ref:diff.revision,snapshot:diff.snapshot})
  assert.match(after.items[0].source,/previous.state !== 'held'/)
  assert.equal(after.semantics,'unchecked')
})

test('reference errors, syntax errors and unresolved gates have distinct machine-readable outcomes', t => {
  assert.deepEqual(failure(new Error('Unexpected failure')), {error:{code:'INVARIA_ERROR',message:'Unexpected failure'}})
  const {root,put} = fixture(t, {'src/test':'first'})
  const args = ['read','src/test','--root',root]
  const {snapshot} = cli(args)
  put('src/test','second')
  assert.equal(cli([...args,'--snapshot',snapshot],1).error.code, 'STALE_SNAPSHOT')
  assert.equal(cli([...args,'2'],1).error.code, 'INVALID_CITATION')
  const unresolved = run(['src/cli.mjs','check','--root',root])
  assert.equal(unresolved.status,3)
  assert.equal(JSON.parse(unresolved.stdout).truth,'UNKNOWN')
  assert.equal(cli(['retired-command'],2).error.code,'UNKNOWN_COMMAND')
  for (const bad of [
    ['files','--root','a','--root','b'], ['files','--limit','0'], ['search','x','--query','y'],
    ['search','x','--input','{"query":"y"}'], ['files','--input','{"root":"elsewhere"}'],
    ['files','--input','{"__proto__":{}}'], ['guide','L4'], ['verify','--input','[]'], ['files','extra'],
    ['files','--input','{"src":"a","\\u0073rc":"b"}'], ['read','x','1.5'], ['guide','--ref','HEAD']
  ]) assert.ok(cli(bad,2).error.code, bad.join(' '))
  assert.equal(cli(['verify','--input','-'],2,{input:'['}).error.code,'INVALID_JSON')
  assert.equal(cli(['verify','--input','-'],2,{input:' '.repeat(524289)}).error.code,'INVALID_INPUT')
})

test('M3 guidance separates evidence, current gates, diagnostic impact and operator recovery',()=>{
  for (const [name,term] of Object.entries({governance:'pr BASE HEAD',navigation:'locator',impact:'possible.byCause',recovery:'digest'})) {
    const topic=cli(['guide',name])
    assert.equal(topic.topic,name.toUpperCase())
    assert(topic.steps.join(' ').includes(term))
  }
})
