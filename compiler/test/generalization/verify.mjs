// Independent of all predictions. Never opens reference data in --sites-only mode.
import assert from 'node:assert/strict'
import {fetchMissing, inputOptions, manifestReader, sources} from './sources.mjs'
import {census} from './enumerate.mjs'
import {enumerate} from './delegates.mjs'

const options=inputOptions({fetch:{type:'boolean'},'sites-only':{type:'boolean'}})
const {root,out}=options
const read=manifestReader(out)

function checkReference(name,project,{sites},reference) {
  for (const key of ['repo','rev','cohort','lang']) assert.equal(reference[key],project[key],key)
  const source=sources(project,root)
  const lines=Object.fromEntries(Object.entries(source).map(([f,data])=>[f,data.replace(/\n$/,'').split('\n')]))
  function range({file,line,end=line}) {
    assert(Object.hasOwn(lines,file),file)
    assert(Number.isInteger(line)&&Number.isInteger(end)&&1<=line&&line<=end&&end<=lines[file].length,
      `${file}:${line}-${end}`)
  }
  const {rows,resources={}}=reference
  Object.values(resources).forEach(range)
  assert.equal(rows.length,sites.length,project.repo)
  for (const [index,row] of rows.entries()) {
    const site=sites[index]
    const {file,line,end}=site
    assert.equal(row.site,index)
    assert.deepEqual(row.evidence[0],{file,line,end})
    row.evidence.forEach(range)
    assert(row.reason.trim())
    function cited(point) {
      range(point)
      assert(row.evidence.some(s=>s.file===point.file&&s.line<=point.line&&point.line<=s.end),
        `Missing evidence for ${point.file}:${point.line}`)
      if (point.name) {
        const leaf=point.name.split('.').at(-1)
        const declaration=lines[point.file][point.line-1]
        assert(declaration.includes(leaf==='<anonymous>'?'func(':leaf),`${point.file}:${point.line}`)
      }
    }
    if (name==='delegates') {
      assert.equal(typeof row.bound,'boolean')
      assert(['inline','closure'].includes(row.timing))
      for (const point of [site.carrier,site.via,site.candidate]) cited(point)
      continue
    }
    assert.equal(typeof row.open,'boolean')
    assert.equal(new Set(row.writes).size,row.writes.length)
    for (const id of row.writes) assert(Object.hasOwn(resources,id),id)
    if (name==='routes') {
      cited(row.handler)
      if (row.entry) cited(row.entry)
      continue
    }
    assert(['local','constructor','callback','literal','conversion','external'].includes(row.kind))
    assert.equal(['local','constructor'].includes(row.kind),Boolean(row.target))
    assert.equal(row.kind==='callback',Boolean(row.callback))
    if (row.callback) assert(row.open)
    if (row.target) cited(row.target)
    for (const point of row.candidates??[]) cited(point)
  }
}

const frames=[['events','',census],['routes','route-',census],['delegates','delegate-',enumerate]]
  .map(([name,prefix,generate])=>({name,prefix,generate,projects:read(prefix+'projects.json')}))
if (options.fetch) fetchMissing(frames.flatMap(f=>f.projects),root)
for (const frame of frames) {
  frame.actual=frame.generate(frame.projects,root)
  assert.deepEqual(frame.actual,read(frame.prefix+'sites.json'),frame.name)
  const count=frame.actual.reduce((n,p)=>n+p.sites.length,0)
  console.log(`${frame.name}: ${frame.actual.length} projects, ${count} rows verified`)
}
if (!options['sites-only']) {
  for (const {name,projects,actual} of frames) {
    const refs=read(name+'-reference.json')
    assert.equal(refs.length,projects.length)
    projects.forEach((p,i)=>checkReference(name,p,actual[i],refs[i]))
  }
  console.log('Reference structure and evidence locations verified')
}
