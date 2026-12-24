// Run each CLI in a fresh process. Do not include model time or charge the old CLI for setup.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

const {values: {baseline, samples = '7'}} = parseArgs({options: {baseline:{type:'string'},samples:{type:'string'}}})
const count = Number(samples)
assert(Number.isSafeInteger(count) && count >= 1 && count <= 100)
const current = path.resolve(import.meta.dirname, '..')
const previous = baseline && path.resolve(baseline)
// Only historical comparisons need the old development dependency.
const encode = previous && createRequire(path.join(previous,'package.json'))('gpt-tokenizer/encoding/o200k_base').encode
const market = fs.mkdtempSync(path.join(os.tmpdir(), 'invaria-benchmark-'))
const ranges = [['inventory/index',12], ['inventory/receipts',12], ['inventory/balance',12], ['ledger/index',6], ['orders/checkout',7]]
const probe = 'data:text/javascript,' + encodeURIComponent("process.on('exit',()=>console.error(process.resourceUsage().maxRSS))")
function median(xs) {
  xs.sort((a,b) => a-b)
  return (xs[Math.floor((xs.length-1)/2)] + xs[Math.floor(xs.length/2)]) / 2
}

function footprint(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json')))
  const modules = ['compiler','src','integrations'].flatMap(dir => {
    const parent = path.join(root,dir)
    if (!fs.existsSync(parent)) return []
    return fs.readdirSync(parent,{recursive:true})
      .filter(f => !/^(test|eval|node_modules)[/\\]/.test(f) && !(dir==='src' && /^index[/\\]/.test(f))
        && /\.(m?js|py|css|html|sh)$/.test(f))
      .map(f => fs.readFileSync(path.join(parent,f),'utf8'))
  })
  // Count the optional source checkout, including profiles and package metadata, separately.
  const index = path.join(root,'src/index')
  const lines = list => list.reduce((sum,m)=>sum + m.split('\n').length - Number(m.endsWith('\n')),0)
  const optional = fs.existsSync(index) && fs.readdirSync(index,{withFileTypes:true,recursive:true})
    .filter(f=>f.isFile() && !path.relative(index,f.parentPath).split(path.sep).includes('node_modules'))
    .map(f=>fs.readFileSync(path.join(f.parentPath,f.name),'utf8'))
  return {version:pkg.version, files:modules.length, lines:lines(modules),
    ...(optional && {experimentalIndexLines:lines(optional)}),
    dependencies:['dependencies','optionalDependencies','devDependencies'].reduce((sum,k)=>sum+Object.keys(pkg[k] ?? {}).length,0)}
}

function run(root,args) {
  const entry = root === previous ? 'compiler/cli.mjs' : 'src/cli.mjs'
  const start = performance.now()
  const p = spawnSync(process.execPath,['--import',probe,entry,...args,'--root',market],
    {encoding:'utf8',cwd:root,timeout:30000,maxBuffer:4*1024*1024})
  const ms = performance.now()-start
  assert.equal(p.status,0,p.error?.message ?? p.stderr)
  const kib = Number(p.stderr.trim().split('\n').at(-1))
  assert.ok(kib>0)
  return {ms,kib,output:p.stdout}
}

function measure(root, commands) {
  const warm = commands.map(cmd=>run(root,cmd).output)
  const times = [], memory = []
  function sample() {
    const runs = commands.map(cmd=>run(root,cmd))
    assert.deepEqual(runs.map(r=>r.output),warm)
    times.push(runs.reduce((s,r)=>s+r.ms,0))
    memory.push(Math.max(...runs.map(r=>r.kib)))
  }
  return {sample, summary: () => ({calls:commands.length, medianMs:+median(times).toFixed(1), medianPeakKiB:median(memory),
    stdoutBytes:warm.reduce((s,r)=>s+Buffer.byteLength(r),0),
    ...(encode && {stdoutTokens:warm.reduce((s,r)=>s+encode(r).length,0)})})}
}

function bench(root) {
  const legacy = root === previous
  const batch = legacy
    ? ranges.map(([name,n])=>['read','src/'+name+'.ts','1','--lines',String(n)])
    : [['context', ...ranges.map(([name,n])=>'src/'+name+'.ts:1-'+n)]]
  const search = ['search','同一订单重试','--limit','1']
  const read = ['read','src/inventory/index.ts','5','--lines','8']
  const hit = JSON.parse(run(root,search).output).items[0]
  assert.deepEqual([hit.file,hit.line,hit.column],['src/inventory/index.ts',4,10])
  const lines = fs.readFileSync(path.join(market,read[1]),'utf8').split('\n')
  assert.equal(JSON.parse(run(root,read).output).source,lines.slice(4,12).join('\n'))
  const chunks = batch.flatMap(cmd=>{
    const res = JSON.parse(run(root,cmd).output)
    return (legacy ? [res] : res.items).map(item=>item.source)
  })
  assert.deepEqual(chunks, ranges.map(([name,n])=>fs.readFileSync(path.join(market,'src',name+'.ts'),'utf8').split('\n').slice(0,n).join('\n')))
  return {describe:measure(root,[['--describe']]),search:measure(root,[search]),
    read:measure(root,[read]),fiveRanges:measure(root,batch)}
}

try {
  fs.cpSync(path.join(current,'examples/market'),market,{recursive:true,filter:file=>path.basename(file)!=='.invaria'})
  if (previous) run(previous,['sync','--init-from-repo'])
  const runs = [previous,current].filter(Boolean).map(root=>({root,tasks:bench(root)}))
  // Alternate which version goes first to reduce timing bias from host load.
  for (const task of Object.keys(runs[0].tasks)) {
    for (let i=0; i<count; i++) {
      for (const {tasks} of runs) tasks[task].sample()
      runs.reverse()
    }
  }
  const result = {node:process.version, platform:process.platform, samples:count}
  for (const {root,tasks} of runs) {
    const stats = footprint(root)
    for (const [name,task] of Object.entries(tasks)) stats[name] = task.summary()
    result[root===previous?'baseline':'current'] = stats
  }
  console.log(JSON.stringify(result,null,2))
} finally {
  fs.rmSync(market,{recursive:true,force:true})
}
