import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const entry = 'src/client/api.py', barrel = 'src/library/__init__.py'
const model = 'src/library/books.py', other = 'src/library/games.py'
const book = model+'#Book'
const moduleText = 'from .books import *\nfrom .games import *  # noqa\n'
const declared = 'from django.db import models\nclass Book(models.Model): pass\n'
const sources = {
  [model]:declared,[barrel]:moduleText,[other]:'class Game: pass\n',
  [entry]:'from library import Book as Item\ndef save(): return Item.objects.get_or_create(title="Manual")\n'
}
const project = (check,extra={})=>()=>fixture({...sources,...extra},async(root,put)=>{
  const run = (cmd,args={},analysts)=>bus.dispatch(cmd,args,{root,analysts})
  const scan = async(full=false)=>{
    const {factsSha} = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    const found = facts.uncertainties.filter(u=>u.reason.code==='DJANGO_STAR_MANAGER')
    assert(!facts.accesses.some(a=>a.from===entry+'#save'))
    assert.notEqual(facts.exports[barrel+'#Book'],book)
    if (found.length) assert(!facts.exports[barrel+'#Book'])
    return {factsSha,found,facts}
  }
  return check(await scan(),scan,run,put)
})

test('A star path can suggest a declared model but cannot close a dispatch',project(
  async({found,facts},scan,run,put)=>{
    assert.equal(found.length,1)
    const [u] = found, ids = [u.id]
    assert.deepEqual(u.subject,{kind:'resource',effectBound:'may-write',targetSymbol:book,viaModule:barrel})
    assert(!u.evidence.candidateSetClosed)
    assert.equal(facts.uncertainties.filter(i=>i.site.file===barrel && i.kind==='ambiguous-link').length,2)
    const {items:[{context}]} = await run('bindings context',{ids})
    assert(!context.truncated)
    assert(context.sources.every(s=>!s.symbol || context.symbols.some(t=>t.id===s.symbol)))
    assert.deepEqual(context.sources.filter(s=>s.role==='import').map(s=>s.text),moduleText.trim().split('\n'))
    const readers = Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,async analyze(){
      return {effect:'write',targets:[book],evidence:[book],complete:true,rationale:'Test the open path.'}
    }}]))
    const batch = await run('bindings generate',{ids},readers)
    assert.deepEqual(batch.counts,{partial:1})
    assert(batch.items[0].rule.evidence.includes(barrel))
    const {generationId,reviewDigest} = await run('bindings preview')
    await run('bindings import',{reviewDigest,generationId})
    put({[barrel]:'from .games import *\nfrom .books import *\n'})
    const changed = await scan()
    const {uncertainty} = await run('uncertainty inspect',{id:u.id})
    assert.equal(uncertainty.status,'stale')
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
  }))

test('Mixed modules, shadowing, missing imports and competing models cannot establish a star target',project(
  async({found},scan,run,put)=>{
    assert.equal(found.length,1)
    for (const edit of [
      {[barrel]:moduleText+'Book = factory()\n'},
      {[barrel]:'if flag:\n    from .books import *\n'},
      {[barrel]:moduleText+'from .external import *\n'},
      {[barrel]:'from .games import *\n',[other]:'from .books import *\n'},
      {[other]:declared},
      {[other]:null},
      {[model]:declared+'__all__ = ["Novel"]\n'},
      {[model]:declared+'__all__ = choose()\n'},
      {[model]:declared.replace('class Book','@factory\nclass Book')},
      {[entry]:sources[entry].replace('save()', 'save(Item)')}
    ]) {
      put({...sources,...edit})
      const changed = await scan()
      assert.deepEqual(changed.found,[],JSON.stringify(edit))
      assert.equal(changed.factsSha,(await scan(true)).factsSha)
    }
    put(sources)
    assert.equal((await scan()).found.length,1)
  }))

test('An import sharing its line with an unrelated comment is never included as raw context',project(
  async({found},scan,run)=>{
    const {items:[{context}]} = await run('bindings context',{ids:found.map(u=>u.id)})
    assert(context.truncated)
    assert(!JSON.stringify(context).includes('omit-this'))
  },{[barrel]:moduleText.replace('noqa','omit-this')}))
