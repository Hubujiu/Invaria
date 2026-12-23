// Independent manifest, object identity and coordinate checks. Does not load an analyzer or annotations.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {census} from './enumerate.mjs'
import {fetchMissing,inputOptions,manifestReader} from '../sources.mjs'
import {fileURLToPath} from 'node:url'

const suite = fileURLToPath(new URL('..',import.meta.url))
const options = inputOptions({fetch:{type:'boolean'},'sites-only':{type:'boolean'}},import.meta.url)
const {root,out} = options
const read = manifestReader(out)
const projects = read('projects.json'), sites = read('sites.json'), origins = read('origins.json')
const plan = read('plan.json')
const scope = options['sites-only'] ? null : read('scope.json')
const keys = (o,names)=>assert.deepEqual(Object.keys(o).sort(),names.split(' ').sort())
const hash = bytes=>createHash('sha256').update(bytes).digest('hex')
const oid = (kind,bytes)=>createHash('sha1').update(kind+' '+bytes.length+'\0').update(bytes).digest('hex')
const sum = Object.create(null)
const previous = new Set(['','resources/','route-','delegate-','unseen/'].flatMap(stem=>
  JSON.parse(readFileSync(join(suite,stem+'projects.json'))).map(p=>p.repo.toLowerCase())))
const identity = p=>[p.repo,p.rev,p.cohort,p.lang]
const unique = values=>assert.equal(new Set(values).size,values.length)
const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
const lines = source=>source.split(/\r\n?|\n/)
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('GIT_')))
Object.assign(gitEnv,{GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1'})

function checkedBlobs(p,origin) {
  const {repo,rev,files} = p
  const directory = join(root,repo.split('/')[1])
  const git = (...args)=>execFileSync('git',['--no-replace-objects','-C',directory,...args],
    {env:gitEnv,maxBuffer:8*1024*1024})
  keys(origin,'repo url ref rev tree blobs')
  assert.equal(origin.repo,repo)
  assert.equal(origin.url,'https://github.com/'+repo+'.git')
  assert.match(origin.ref,/^refs\/heads\//)
  assert.equal(origin.rev,rev)
  const commit = git('cat-file','commit',rev)
  assert.equal(oid('commit',commit),rev)
  assert.equal(commit.toString().split('\n')[0],'tree '+origin.tree)
  assert.equal(oid('tree',git('cat-file','tree',origin.tree)),origin.tree)
  const tree = new Map(git('ls-tree','-r','-z',rev).toString().split('\0').filter(Boolean).map(row=>{
    const tab = row.indexOf('\t')
    return [row.slice(tab+1),row.slice(0,tab).split(' ')]
  }))
  assert.deepEqual(Object.keys(origin.blobs),Object.keys(files))
  const source = {}
  for (const [file,digest] of Object.entries(files)) {
    assert(!file.split('/').some(name=>['','.','..','.git'].includes(name)))
    const [mode,kind,object] = tree.get(file)
    assert(['100644','100755'].includes(mode))
    assert.equal(kind,'blob')
    const bytes = git('cat-file','blob',object)
    assert.deepEqual(origin.blobs[file],{oid:object,bytes:bytes.length})
    assert.equal(oid(kind,bytes),object)
    assert.equal(hash(bytes),digest)
    source[file] = text.decode(bytes)
  }
  return source
}

// Independent line-based audit for the source forms present in these pinned blobs.
// The shared AST census below remains authoritative. This deliberately uses neither
// tree-sitter node positions nor the census's byte-to-UTF-16 conversion.
function starts(source,lang,subjects) {
  const candidates = []
  let current
  for (const [i,line] of lines(source).entries()) {
    let owner,name
    const indent = line.length-line.trimStart().length
    if (lang==='go') {
      const method = /^func \(\w+\s+\*?(\w+)(?:\[[^\]]+\])?\)\s+([A-Z]\w*)\(/.exec(line)
      const factory = /^func ([A-Z]\w*)(?:\[[^\]]+\])?\([^)]*\)\s+\*?(\w+)(?:\[[^\]]+\])?\s*\{/.exec(line)
      owner = method?.[1] ?? factory?.[2]
      name = method?.[2] ?? factory?.[1]
    } else {
      const type = /^\s*(?:(?:export|default|public|private|static|final)\s+)*class\s+(\w+)/.exec(line)
      if (type) current = {name:type[1],indent}
      else if (line.trim() && current && indent<=current.indent && !line.trimStart().startsWith('#')) current = null
      if (!current || indent!==current.indent+({py:4,js:1,java:2})[lang]) continue
      owner = current.name
      const raw = line.trimStart()
      if (lang==='py') {
        name = /^(?:async\s+)?def\s+(\w+)\(/.exec(raw)?.[1]
        if (name?.startsWith('_') && !/^__.*__$/.test(name)) continue
      } else if (lang==='js') {
        name = /^(?:(?:static|async|get|set)\s+)*\*?(\[[^\]]+\]|[\w$]+)\s*\(/.exec(raw)?.[1]
      } else if (lang==='java') {
        name = /^public\s+(?:[\w<>[\],.]+\s+)*(\w+)\s*\(/.exec(raw)?.[1]
      }
    }
    if (name && subjects.includes(owner)) candidates.push([owner,name,i+1,indent+1])
  }
  return candidates
}

assert.equal(projects.length,sites.length)
assert.equal(projects.length,origins.length)
if (scope) assert.equal(projects.length,scope.length)
assert.deepEqual(projects.map(p=>p.repo),plan.primary.map(p=>p.repo))
assert(projects.length>=5 && new Set(projects.map(p=>p.lang)).size>=3)
unique(projects.map(p=>p.repo.toLowerCase()))
unique(projects.map(p=>p.repo.split('/')[1].toLowerCase()))
if (options.fetch) fetchMissing(projects,root)
let total=0,pairs=0,resources=0,files=0
for (const [i,p] of projects.entries()) {
  keys(p,'repo rev cohort lang focus subjects files')
  keys(sites[i],'repo rev cohort lang sites')
  assert(!previous.has(p.repo.toLowerCase()),p.repo)
  assert.equal(p.cohort,'third')
  assert.equal(p.lang,plan.primary[i].lang)
  assert.deepEqual(Object.keys(p.subjects),p.focus)
  assert.deepEqual(Object.values(p.subjects).flat(),plan.primary[i].types)
  assert.deepEqual(identity(sites[i]),identity(p))
  const source=checkedBlobs(p,origins[i])
  files+=Object.keys(source).length
  const rows=sites[i].sites
  unique(rows.map(s=>JSON.stringify([s.file,s.line,s.column])))
  const subjects=Object.values(p.subjects).flat()
  for (const [file,code] of Object.entries(source)) {
    const audit=starts(code,p.lang,subjects)
    const given=rows.filter(s=>s.file===file).map(s=>[s.owner,s.name,s.line,s.column])
    assert.deepEqual(given,audit,p.repo+'/'+file)
  }
  const at = point=>{
    assert(Object.hasOwn(source,point.file))
    const data=lines(source[point.file])
    assert(Number.isInteger(point.line) && Number.isInteger(point.end))
    assert(point.line>=1 && point.line<=point.end && point.end<=data.length)
    return data
  }
  for (const s of rows) {
    keys(s,'file owner name role line column end endColumn')
    const data=at(s),last=data[s.end-1]
    assert.equal(s.endColumn,last.length+1)
    assert(s.end>s.line || s.endColumn>s.column)
    if (p.lang!=='py') assert(last.endsWith('}'))
    assert(['constructor','factory','getter','setter','method'].includes(s.role))
    sum[s.role]=(sum[s.role]??0)+1
  }
  total+=rows.length
  if (scope) {
    const group=scope[i]
    keys(group,'repo rev resources')
    assert.deepEqual([group.repo,group.rev],[p.repo,p.rev])
    const targets=Object.values(group.resources)
    resources+=targets.length
    for (const t of targets) {
      keys(t,'storage subjects evidence')
      assert(['file','directory','memory'].includes(t.storage))
      assert(t.subjects.length && t.subjects.every(name=>subjects.includes(name)))
      unique(t.subjects)
      assert(t.evidence.length)
      for (const point of t.evidence) { keys(point,'file line end'); at(point) }
    }
    for (const s of rows) {
      const n=targets.filter(t=>t.subjects.includes(s.owner)).length
      assert(n>=1 && n<=2)
      pairs+=n
    }
  }
}
assert(total>=plan.interval[0] && total<=plan.interval[1])
assert.deepEqual(census(projects,root),sites)
console.log(JSON.stringify({projects:projects.length,files,sites:total,roles:sum,...(scope&&{resources,pairs})}))
