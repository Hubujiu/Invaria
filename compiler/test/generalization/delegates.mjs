// Potential relationships by spelling. Real lexical bindings are annotated separately.
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import ts from 'typescript'
import {join} from 'node:path'
import {inputOptions,sources} from './enumerate.mjs'

function syntax(lang,file,text) {
  if (lang==='py'||lang==='go') {
    const helper=fileURLToPath(new URL('./delegates.py',import.meta.url))
    return JSON.parse(execFileSync(process.env.INVARIA_PYTHON||'python3',['-I','-B','-S',helper],{
      input:JSON.stringify({lang,file,text}),maxBuffer:8*1024*1024}))
  }
  assert(lang==='js'||lang==='ts')
  const source=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true,lang==='ts'?ts.ScriptKind.TS:ts.ScriptKind.JS)
  assert.deepEqual(source.parseDiagnostics,[])
  const defs=[],calls=[]
  const loc=k=>source.getLineAndCharacterOfPosition(k)
  function visit(n) {
    if (ts.isFunctionDeclaration(n)&&n.parent===source&&n.name) {
      defs.push({file,line:1+loc(n.getStart(source)).line,end:1+loc(n.getEnd()).line,
        name:n.name.text,params:n.parameters.map(p=>ts.isIdentifier(p.name)?p.name.text:null)})
    }
    if (ts.isCallExpression(n)) {
      const e=n.expression
      const direct=ts.isIdentifier(e)
      const delegated=ts.isPropertyAccessExpression(e)&&ts.isIdentifier(e.expression)&&['apply','call'].includes(e.name.text)
      if (direct||delegated) {
        const start=loc(n.getStart(source)),stop=loc(n.getEnd())
        calls.push({file,line:1+start.line,column:1+start.character,end:1+stop.line,endColumn:1+stop.character,callee:e.getText(source),
          args:n.arguments.map(a=>ts.isIdentifier(a)?a.text:null)})
      }
    }
    ts.forEachChild(n,visit)
  }
  visit(source)
  return {defs,calls}
}

export function enumerate(projects,root) {
  return projects.map(project=>{
    const {repo,rev,cohort,lang,focus}=project, files=sources(project,root)
    const records=focus.map(f=>syntax(lang,f,files[f]))
    const calls=records.flatMap(s=>s.calls), declarations=records.flatMap(s=>s.defs)
    const byName=Map.groupBy(declarations,d=>d.name)
    const sites=[]
    for (const {args,...via} of calls) {
      for (const {params,...carrier} of byName.get(via.callee)??[]) {
        for (const [slot,arg] of args.entries()) {
          if (!params[slot] || !byName.has(arg)) continue
          for (const c of calls) {
            if (c.file!==carrier.file || c.line<carrier.line || c.end>carrier.end) continue
            if (c.callee.split('.')[0]!==params[slot]) continue
            for (const {file,line,name} of byName.get(arg)) {
              const {args,...site}=c
              sites.push({...site,parameter:params[slot],slot,carrier,via,candidate:{file,line,name}})
            }
          }
        }
      }
    }
    const compare=(a,b)=>a.file===b.file ? a.line-b.line||a.column-b.column : a.file<b.file?-1:1
    sites.sort((a,b)=>compare(a,b)||compare(a.via,b.via)||a.slot-b.slot||compare(a.candidate,b.candidate))
    return {repo,rev,cohort,lang,sites}
  })
}


if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const {root,out}=inputOptions()
  const projects=JSON.parse(readFileSync(join(out,'delegate-projects.json')))
  console.log(JSON.stringify(enumerate(projects,root),null,2))
}
