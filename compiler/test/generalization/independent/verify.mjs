// Second blind annotations have independent names and evidence ranges. Only
// the identity, denominator, positions and shape must agree, not the verdict.
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {inputOptions,manifestReader,sources} from '../sources.mjs'
import {here} from '../predict.mjs'
import {population} from '../population.mjs'

export function references(data=here,resourcesOnly=false) {
  const primary = manifestReader(data)
  const storage = resourcesOnly ? primary : manifestReader(join(data,'resources'))
  const second = manifestReader(join(data,'independent'))
  const items = population(data,resourcesOnly)
  const labels = new Map()
  for (const [group,rows] of Map.groupBy(items,r=>r.group)) {
    const first = (group==='resources'?storage:primary)(group+'-reference.json')
    const other = second(group+'.json')
    const scope = group==='resources' && storage('scope.json')
    const locations = group==='resources' && second('locations.json')
    for (const list of [first,other,scope,locations].filter(Boolean)) assert.equal(list.length,rows.length)
    for (const {index:i,project:{repo,rev,lang,cohort},sites} of rows) {
      for (const list of [first,other,scope,locations].filter(Boolean)) {
        assert.equal(list[i].repo,repo)
        assert.equal(list[i].rev,rev)
      }
      assert.deepEqual([first[i].lang,first[i].cohort],[lang,cohort])
      const resource = group==='resources'
      const definitions = resource ? scope[i].resources : first[i].resources
      if (resource) assert.deepEqual(Object.keys(locations[i].resources).sort(),Object.keys(definitions).sort())
      const keys = sites.flatMap((s,site)=>resource ? Object.entries(definitions)
        .filter(([,r])=>r.subjects.includes(s.owner)).map(([id])=>[site,id]) : [[site,undefined]])
      for (const list of [first,other]) assert.deepEqual(list[i].rows.map(r=>[r.site,r.resource]),keys,repo)
      assert(!labels.has(repo),repo)
      labels.set(repo,{primary:first[i].rows,second:other[i].rows,definitions,
        ...(resource && {locations:locations[i].resources})})
    }
  }
  return items.map(p=>({...p,...labels.get(p.project.repo)}))
}

export function verify(root,data=here,resourcesOnly=false) {
  let count = 0
  const folder = join(data,'audit')
  const extra = existsSync(folder) && manifestReader(folder)('locations.json')
  const catalog = references(data,resourcesOnly)
  if (extra) assert.equal(extra.length,catalog.length)
  for (const [i,{project,group,second,sites,locations}] of catalog.entries()) {
    const files = sources(project,root)
    const lines = Object.fromEntries(Object.entries(files).map(([k,v])=>[k,v.replace(/\n$/,'').split(/\r?\n/)]))
    function range({file,line,end=line}) {
      assert(Object.hasOwn(lines,file),file)
      assert(Number.isInteger(line) && line>=1 && Number.isInteger(end) && line<=end && end<=lines[file].length,
        file+':'+line+'-'+end)
    }
    // A third, location-only reading can check the scored bindings. It
    // cannot enlarge the frozen target set or change any outcome.
    if (extra) {
      const {repo,rev,resources}=extra[i]
      assert.deepEqual([repo,rev],[project.repo,project.rev])
      assert.deepEqual(Object.keys(resources).sort(),Object.keys(locations).sort())
      for (const [name,resource] of Object.entries(resources)) {
        for (const entry of [...resource.declarations,...resource.proxy ?? []]) {
          range(entry)
          const {file,line,column,member}=entry
          assert(member && Number.isInteger(column) && column>0 && entry.reason.trim())
          assert(lines[file][line-1].startsWith(member,column-1),file+':'+line+':'+column)
        }
        for (const {file,line,member,owner} of locations[name].declarations) {
          const matches=resource.declarations.filter(d=>d.file===file && d.line===line &&
            d.member===member && d.owner===owner)
          assert.equal(matches.length,1,repo+' '+name+' '+member)
        }
      }
    }
    for (const item of Object.values(locations ?? {})) {
      assert(item.declarations.length && item.limitations.trim())
      for (const entry of [...item.declarations,...(item.proxy ?? [])]) {
        range(entry)
        assert(entry.owner && entry.member && entry.reason.trim())
        const {file,line,member} = entry
        assert(lines[file][line-1].includes(member),file+' '+line+' '+member)
      }
    }
    for (const row of second) {
      const s = sites[row.site]
      assert(row.evidence.length && row.reason.trim())
      for (const point of row.evidence) range(point)
      assert(row.evidence.some(e=>e.file===s.file && e.line<=(group==='resources'?s.end:s.line) && s.line<=e.end),project.repo+' '+row.site)
      if (group==='resources') {
        for (const key of ['read','write']) assert(['yes','no','unknown'].includes(row[key]))
        if (row.initializes) assert.equal(row.write,'no')
      } else if (group==='delegates') {
        assert.equal(typeof row.bound,'boolean')
        assert(['inline','closure'].includes(row.timing))
      } else {
        assert.equal(typeof row.open,'boolean')
        if (group==='events') {
          assert(['local','constructor','literal','external','conversion','callback'].includes(row.kind))
          assert.equal(['local','constructor'].includes(row.kind),!!row.target)
        } else assert(row.handler)
        for (const point of [row.target,row.handler,row.entry,...row.writes].filter(Boolean)) {
          range(point)
          assert(point.name?.trim())
        }
      }
      count++
    }
  }
  console.log(count+' independent reference rows verified')
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const {root,out,resourcesOnly} = inputOptions({resourcesOnly:{type:'boolean'}},new URL('../verify.mjs',import.meta.url))
  verify(root,out,resourcesOnly)
}
