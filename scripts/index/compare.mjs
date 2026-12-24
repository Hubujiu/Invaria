// External inputs are trusted 0.7 and 0.8 source trees plus pinned, data-only Git checkouts.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { run } from '../../src/index/store.mjs'
import { snapshot } from '../../src/snapshot.mjs'
import { hash } from '../../src/util.mjs'
import { cli, root, stats } from './meter.mjs'

const {values} = parseArgs({options:Object.fromEntries(['main','lite','samples','saleor'].map(k=>[k,{type:'string'}]))})
for (const k of ['main','lite','samples','saleor']) assert(values[k],'Pass --' + k)
const {main,lite,samples,saleor} = values
const {encode} = createRequire(resolve(main,'package.json'))('gpt-tokenizer/encoding/o200k_base')
const entries = {main:join(main,'compiler/cli.mjs'),lite:join(lite,'src/cli.mjs'),index:join(root,'src/index/cli.mjs')}
const singles = ['main','lite','guided','index']
const batches = {batch4:4,batch20:20}
const versions = [...singles,...Object.keys(batches)]
const load = file => JSON.parse(fs.readFileSync(file))
const sample = load(join(lite,'test/saleor/may-write-sites.json'))
const tmp = fs.mkdtempSync(join(os.tmpdir(),'invaria-compare-'))
const index = (cache,...args) => cli(entries.index,[...args,'--cache',cache])
const bytes = file => fs.statSync(file).size

function manifest(folder,file) {
  const expected = fs.readFileSync(join(folder,'SHA256SUMS'),'utf8').split('\n').find(x=>x.endsWith('  '+file))
  const data = fs.readFileSync(join(folder,file))
  assert.equal(hash(data),expected?.slice(0,64),file)
  return JSON.parse(data)
}

function fragment(text,[line,col,end,endCol]) {
  const lines = text.split(/\r\n?|\n/)
  const rows = lines.slice(line-1,end)
  rows[rows.length-1] = rows.at(-1).slice(0,endCol-1)
  rows[0] = rows[0].slice(col-1)
  return rows.join('\n')
}

function* projects() {
  const folders = ['resources','unseen','third','fourth'].map(d=>join(main,'compiler/test/generalization',d))
  for (const folder of [...folders,join(lite,'docs/gate/evidence/release-holdout')]) {
    const data = manifest(folder,'projects.json')
    for (const {repo,lang,sites,rev} of manifest(folder,'sites.json')) {
      if (!['py','ts'].includes(lang)) continue
      const project = data.find(r=>r.repo === repo)
      assert.equal(project.rev,rev)
      const scope = {src:Object.keys(project.files).join(','),ref:rev}
      const view = snapshot(join(samples,repo.split('/')[1]),scope)
      const dir = join(tmp,repo), cache = dir+'-idx'
      assert.equal(view.files.length,Object.keys(project.files).length)
      // Give each engine the same isolated directory. No repository configs or executable hooks.
      for (const [file,{sha,text}] of view.entries) {
        assert.equal(sha,project.files[file])
        const target = join(dir,'src',file)
        fs.mkdirSync(dirname(target),{recursive:true})
        fs.writeFileSync(target,text)
      }
      yield {repo,lang,dir,cache,view,sites}
    }
  }
}

async function definitions() {
  const output = {projects:0,files:0,targets:0,queries:0,exact:0,byProject:{}}
  const results = Object.fromEntries(versions.map(v=>[v,{located:0,first:0,rows:0,tokens:0,requestTokens:0,stdoutBytes:0,
    dbBytes:0,setup:[],reads:[]}]))
  for (const {repo,lang,dir,cache,view,sites} of projects()) {
    console.error('Definitions',repo)
    output.projects++
    output.files += view.files.length
    output.targets += sites.length
    const before = Object.fromEntries(versions.map(v=>[v,{...results[v]}]))
    const base = cli(entries.main,['sync','--root',dir])
    const sync = index(cache,'sync','--root',dir)
    results.main.setup.push(base)
    for (const v of ['index',...Object.keys(batches)]) results[v].setup.push(sync)
    results.main.dbBytes += bytes(join(dir,'.invaria/state.sqlite'))
    for (const v of ['index',...Object.keys(batches)]) results[v].dbBytes += bytes(join(cache,'index.sqlite'))
    const {snapshot:id,parsed,gaps} = JSON.parse(sync.stdout)
    assert.equal(id,snapshot(dir,{}).meta.snapshot)
    assert.equal(parsed,view.files.length)
    assert.equal(gaps,undefined)
    const queries = Map.groupBy(sites,s=>s.name)
    const reference = new Map()
    function collect(v,entry,args) {
      const rows = [], result = results[v]
      let offset = 0
      do {
        const request = [...args,'--limit','50','--offset',String(offset)]
        const call = cli(entry,request)
        const page = JSON.parse(call.stdout)
        result.reads.push({ms:call.ms,kib:call.kib})
        result.tokens += encode(JSON.stringify(page)).length
        result.requestTokens += encode(JSON.stringify(request.map(x=>x===cache || x===dir ? '.' : x))).length
        result.stdoutBytes += Buffer.byteLength(call.stdout)
        rows.push(...page.items)
        offset = page.nextOffset
        if (offset !== undefined) assert(offset && offset === rows.length)
      } while (offset !== undefined)
      result.rows += rows.length
      return rows
    }
    function score(v,name,rows) {
      for (const s of queries.get(name)) {
        const rank = rows.findIndex(item=>{
          const r = item.site ?? item
          return r.file === 'src/'+s.file && (r.span?.[0] ?? r.line) === s.line
        })
        results[v].located += Number(rank >= 0)
        results[v].first += Number(rank === 0)
      }
    }
    const find = names=>['find',...names,'--cache',cache,'--snapshot',id]
    for (const [name,targets] of queries) {
      const search = q=>['search',q,'--locations','--sensitive','--root',dir,'--snapshot',id]
      const args = {main:['find',name,'--root',dir],lite:search(name),index:find([name]),
        guided:search(lang === 'py' ? 'def '+name+'(' : name)}
      const first = output.queries++ % singles.length
      for (const v of [...singles.slice(first),...singles.slice(0,first)]) {
        const rows = collect(v,v === 'guided' ? entries.lite : entries[v],args[v])
        if (v === 'index') reference.set(name,rows)
        score(v,name,rows)
      }
      // Only use labels after retrieval. Independently check owner, four coordinates and source bytes.
      for (const s of targets) {
        const expected = [s.line,s.column,s.end,s.endColumn]
        const file = 'src/'+s.file, text = view.entries.get(s.file).text
        let offset = 0, found = 0
        do {
          const page = await run('find',{cache,snapshot:id,name,offset,details:true,limit:50})
          for (const hit of page.items) {
            if (hit.file !== file || hit.owner.at(-1) !== s.owner || hit.span[0] !== s.line) continue
            assert.deepEqual(hit.span,expected)
            const [lo,,hi] = hit.bytes
            const slice = await run('slice',{cache,snapshot:id,id:hit.id})
            const part = async source=>(await run('slice',{cache,snapshot:id,id:hit.id,source})).items[0].source
            assert.equal(await part('signature') + await part('body'),slice.items[0].source)
            assert.equal(Buffer.from(text).toString('utf8',lo,hi),slice.items[0].source)
            assert.equal(slice.items[0].source.replace(/\r\n?/g,'\n'),fragment(text,expected))
            assert.equal(fragment(text,hit.nameSpan),name)
            found++
          }
          offset = page.nextOffset
        } while (offset !== undefined)
        assert.equal(found,1,repo+' '+name)
        output.exact++
      }
    }
    // Batch by first occurrence, without using any label to choose the grouping.
    const all = [...queries.keys()]
    for (const [v,size] of Object.entries(batches)) {
      for (let i=0;i<all.length;i+=size) {
        const names = all.slice(i,i+size)
        const group = new Map(names.map(n=>[n,[]]))
        for (const {name,...hit} of collect(v,entries.index,find(names))) {
          group.get(names.length === 1 ? names[0] : name).push(hit)
        }
        for (const [name,rows] of group) {
          assert.deepEqual(rows,reference.get(name),repo+' '+name)
          score(v,name,rows)
        }
      }
    }
    const project = output.byProject[repo] = {lang,targets:sites.length}
    for (const v of versions) {
      project[v] = Object.fromEntries(['located','first','rows','tokens'].map(k=>[k,results[v][k]-before[v][k]]))
    }
  }
  for (const [v,{setup,reads,...r}] of Object.entries(results)) {
    const setupTokens = setup.reduce((n,c)=>n+encode(JSON.stringify(JSON.parse(c.stdout))).length,0)
    const init = ['sync','--root','.',...(v === 'main' ? [] : ['--cache','.'])]
    const totalTokens = r.tokens+r.requestTokens+setupTokens+setup.length*encode(JSON.stringify(init)).length
    output[v] = {...r,setupTokens,totalTokens,setup:setup.length ? stats(setup) : null,reads:stats(reads)}
  }
  assert.deepEqual([output.projects,output.files,output.queries,output.targets,output.exact],[9,58,113,138,138])
  return output
}

async function calls() {
  const cache = join(tmp,'saleor')
  const scope = {src:'saleor',ref:sample.saleor,include:'**/*.py',exclude:'**/{test,tests,migrations}/**'}
  const flags = ['--root',saleor,...Object.entries(scope).flatMap(([k,v])=>['--'+k,v])]
  const view = snapshot(saleor,scope)
  const id = view.meta.snapshot
  assert.deepEqual([view.files.length,view.total,sample.sites.length],[1145,7281277,223])
  const cold = index(cache,'sync',...flags)
  const sync = JSON.parse(cold.stdout)
  assert.deepEqual([sync.snapshot,sync.parsed,sync.gaps],[id,1145,undefined])
  const unchanged = index(cache,'sync',...flags,'--g','1')
  assert.equal(JSON.parse(unchanged.stdout).parsed,0)
  const compact = s=>s.replace(/\s+/g,'')
  let matched = 0
  for (const [file,sites] of Map.groupBy(sample.sites,s=>s.site.file)) {
    const text = view.entries.get(file).text
    const anchors = []
    let offset = 0
    do {
      const page = await run('anchors',{cache,snapshot:id,file,offset,limit:50})
      anchors.push(...page.items)
      offset = page.nextOffset
    } while (offset !== undefined)
    for (const {site:s,expression} of sites) {
      const hits = anchors.filter(([role,l,c,e,k])=>role === 'call' && l === s.line && c === s.column && e === s.end &&
        compact(fragment(text,[l,c,e,k])) === compact(expression))
      assert.equal(hits.length,1,file+':'+s.line+' '+expression)
      matched++
    }
  }
  const owners = Map.groupBy(sample.sites,s=>s.enclosing)
  for (const [key,sites] of owners) {
    const [file,qualified] = key.split('#')
    const path = qualified.split('.'), name = path.pop(), owner = path.join('.')
    const candidates = []
    let offset = 0
    do {
      const page = await run('find',{cache,snapshot:id,name,owner,offset,limit:50})
      candidates.push(...page.items)
      offset = page.nextOffset
    } while (offset !== undefined)
    const matches = candidates.filter(r=>r.file === file && r.owner.join('.') === owner &&
      sites.every(({site:s})=>s.file === file && r.span[0] <= s.line && r.span[2] >= s.end))
    assert.equal(matches.length,1,key)
  }
  assert.equal(owners.size,168)
  const output = {revision:sample.saleor,files:sync.files,symbols:sync.symbols,matched,owners:owners.size,dbBytes:bytes(join(cache,'index.sqlite')),
    cold:stats([cold]),unchanged:stats([unchanged])}
  // Four ranges per invocation, then the existing maximally batched 0.8 workflow.
  for (const size of [4,20]) {
    const rows = {lite:[],index:[]}
    for (let i=0;i<matched;i+=size) {
      const batch = sample.sites.slice(i,i+size)
      const ranges = batch.map(({site:s})=>s.file+':'+s.line+'-'+s.end)
      const args = ['context',...ranges,'--snapshot',id]
      const order = (i/size)%2 ? ['index','lite'] : ['lite','index']
      for (const v of order) rows[v].push(v === 'index' ? index(cache,...args) : cli(entries.lite,[...args,...flags]))
      const payload = rows.lite.at(-1).stdout
      assert.equal(rows.index.at(-1).stdout,payload)
      const {items} = JSON.parse(payload)
      assert.deepEqual(items.map(item=>item.cite),ranges)
      items.forEach(({source},j)=>assert(compact(source).includes(compact(batch[j].expression))))
    }
    const baseline = stats(rows.lite), cached = stats(rows.index)
    output['batch'+size] = {lite:baseline,index:cached,includingColdMs:+(cached.totalMs+cold.ms).toFixed(2)}
  }
  return output
}

try {
  const names = await definitions()
  console.error('Saleor')
  const pinned = await calls()
  const reduced = ['main','lite','guided'].every(v=>names.index.located >= names[v].located &&
    names.index.first >= names[v].first && names.index.rows < names[v].rows &&
    names.index.tokens < names[v].tokens && names.index.totalTokens < names[v].totalTokens)
  const faster = ['batch4','batch20'].every(k=>['ms50','ms95'].every(m=>pinned[k].index[m] < pinned[k].lite[m]))
  const elapsed = r=>(r.setup?.totalMs ?? 0)+r.reads.totalMs
  const batchWins = Object.keys(batches).every(k=>singles.every(v=>names[k].totalTokens < names[v].totalTokens &&
    names[k].tokens < names[v].tokens && elapsed(names[k]) < elapsed(names[v])))
  console.log(JSON.stringify({node:process.version,encoding:'o200k_base',names,pinned,reduced,faster,batchWins},null,2))
  assert(reduced && faster && batchWins && names.index.located === 138 && pinned.matched === 223)
} finally {
  fs.rmSync(tmp,{recursive:true,force:true})
}
