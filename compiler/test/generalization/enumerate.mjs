// Enumeration uses language ASTs directly, without any Invaria analysis.
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import ts from 'typescript'
import {inputOptions, sources} from './sources.mjs'

export {inputOptions, sources}

export function calls(lang,file,text,routes=false) {
  if (lang==='py'||lang==='go') {
    const helper=fileURLToPath(new URL('./enumerate.py',import.meta.url))
    return JSON.parse(execFileSync(process.env.INVARIA_PYTHON || 'python3',['-I','-B','-S',helper],{
      input:JSON.stringify({lang,file,text,routes}),maxBuffer:8*1024*1024}))
  }
  assert(['js','ts'].includes(lang))
  const source=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true,
    lang==='ts'?ts.ScriptKind.TS:ts.ScriptKind.JS)
  assert.deepEqual(source.parseDiagnostics,[])
  const found=[]
  const loc=k=>source.getLineAndCharacterOfPosition(k)
  function visit(node) {
    if (ts.isCallExpression(node)||ts.isNewExpression(node)) {
      const fn=node.expression
      const token=ts.isPropertyAccessExpression(fn)?fn.name:fn
      const start=loc(node.getStart(source)),stop=loc(node.getEnd()),mark=loc(token.getStart(source))
      const row={file,line:1+start.line,column:1+start.character,end:1+stop.line,endColumn:1+stop.character,
        calleeLine:1+mark.line,calleeColumn:1+mark.character,callee:fn.getText(source),...(ts.isNewExpression(node)&&{construct:true})}
      if (!routes) found.push(row)
      else if (ts.isCallExpression(node)&&ts.isPropertyAccessExpression(fn)&&
          ['get','post','put','patch','delete','all'].includes(token.text.toLowerCase())&&
          node.arguments.length===2&&ts.isStringLiteral(node.arguments[0])) {
        let base=node.arguments[1]
        while (ts.isPropertyAccessExpression(base)) base=base.expression
        if (ts.isIdentifier(base)) found.push({...row,path:node.arguments[0].text,callback:node.arguments[1].getText(source)})
      }
    }
    ts.forEachChild(node,visit)
  }
  visit(source)
  return found
}

export function census(projects,root) {
  return projects.map(project=>{
    const {repo,rev,cohort,lang,focus}=project
    const files=sources(project,root)
    const sites=focus.flatMap(file=>calls(lang,file,files[file],cohort==='routes').sort((a,b)=>
      a.line-b.line || a.column-b.column || a.end-b.end || a.endColumn-b.endColumn))
    assert.equal(sites.length,new Set(sites.map(({file,line,column,end,endColumn})=>
      [file,line,column,end,endColumn].join(':'))).size,repo)
    return {repo,rev,cohort,lang,sites}
  })
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const {root,out,routes}=inputOptions({routes:{type:'boolean'}})
  const projects=JSON.parse(readFileSync(join(out,routes?'route-projects.json':'projects.json')))
  console.log(JSON.stringify(census(projects,root),null,2))
}
