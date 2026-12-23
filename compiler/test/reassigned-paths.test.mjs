import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const rationale='Check this destination against the selected local assignment.'
const invalid={code:'INVALID_RESOLUTION'}

for (const ext of ['js','ts','py']) {
  const py=ext==='py', file='src/use.'+ext, id=name=>file+'#'+name
  const aux=id('aux::directory'),right=id('right::directory')
  const header=py?`from os.path import join
from shutil import copyfile as copy
src='input'
aux='previous'
right='current'
`:`import {join} from 'node:path'
import {copyFileSync as copy} from 'node:fs'
const src='input', aux='previous', right='current'
`
  function fn(name,args,...statements) {
    return py?'def '+name+'('+args+'):\n    '+statements.join('\n    ')+'\n':
      'export function '+name+'('+args+'){'+statements.join(';')+'}\n'
  }
  function check(code,body) {
    return fixture({[file]:header+code},async(root,put)=>{
      const ask=(name,args={})=>pool.run(()=>bus.dispatch(name,args,{root}))
      const scan=async source=>{
        if (source) put({[file]:header+source})
        const {factsSha,stale}=await ask('sync')
        const {facts}=await ask('facts')
        assert.deepEqual(facts.parseErrors,[])
        assert.equal((await ask('sync',{full:true})).factsSha,factsSha)
        const writes=(name='run')=>facts.uncertainties.filter(u=>u.enclosing===id(name) &&
          u.subject.effectBound==='may-write' && u.evidence.flow?.resourceKind).sort((a,b)=>a.site.line-b.site.line ||
          a.site.column-b.site.column)
        return {factsSha,stale,writes}
      }
      const confirm=(u,binding)=>ask('uncertainty resolve',{id:u.id,rationale,
        supplementalFacts:{accesses:[{kind:'write',binding,from:u.enclosing}]}})
      const hits=async(view='confirmed')=>(await ask('effects',{start:id('run'),kind:'write',view})).items
        .filter(i=>i.location).map(i=>i.binding).sort()
      const status=async u=>(await ask('projection')).projection.uncertainties.find(v=>v.id===u.id)?.status
      await body({...await scan(),scan,confirm,hits,status})
    })
  }

  const path="return join(root,'leaf')", declare=py?'':'let '
  test(ext+' local path reads use the producer preceding that particular operation',()=>{
    const code=fn('derive','root',path)+fn('run','',
      declare+'to=derive(aux)','copy(src,to)','to=derive(right)','copy(src,to)','derive(aux)')
    return check(code,async({factsSha,writes,scan,confirm,hits,status})=>{
      const sites=writes()
      assert.deepEqual(sites.map(u=>u.evidence.flow.targets),[[aux],[right]])
      assert.deepEqual(sites.map(u=>u.evidence.flow.paths),[aux,right].map(target=>[{target,relation:'child'}]))
      const inputs=sites.map(u=>u.evidence.flow.steps.find(s=>s.kind==='argument' && s.viaResult))
      assert.deepEqual(inputs.map(i=>i.source),[id('aux'),id('right')])
      assert.deepEqual(await hits(),[])
      await assert.rejects(confirm(sites[1],aux),invalid)
      await confirm(sites[1],right)
      assert.deepEqual(await hits(),[right])
      const edit=await scan(code.replace('to=derive(right)','to=derive(aux)'))
      assert(edit.stale.includes(sites[1].id))
      assert.equal((await scan(code)).factsSha,factsSha)
      assert.equal(await status(sites[1]),'stale')
      assert.deepEqual(await hits(),[])
    })
  })

  test(ext+' both replacement arms and a surviving input require separate coverage',()=>{
    const program=(stmt,input)=>fn('choose','root,flag',stmt,path)+fn('run','flag','copy(src,choose('+input+',flag))')
    const original=program('root=right','src')
    return check(original,async({factsSha,writes,scan,confirm,hits,status})=>{
      const [site]=writes()
      assert.deepEqual(site.evidence.flow.targets,[right])
      await confirm(site,right)
      assert.deepEqual(await hits(),[right])
      const two=await scan(program(py?'if flag: root=aux\n    else: root=right':'if(flag)root=aux; else root=right','src'))
      assert(two.stale.includes(site.id))
      const [both]=two.writes()
      assert.deepEqual(both.evidence.flow.targets,[aux,right])
      assert.equal(both.evidence.flow.unboundInputs,true)
      await assert.rejects(confirm(both,right),invalid)
      assert.deepEqual(await hits(),[])
      for (const [rhs,targets] of [['aux',[aux,right]],['unknown()',[right]]]) {
        const [u]=(await scan(program((py?'if flag: ':'if(flag)')+'root='+rhs,'right'))).writes()
        assert.deepEqual(u.evidence.flow.targets,targets)
        assert.equal(u.evidence.flow.unboundInputs,true)
        if (rhs!=='aux') assert.equal(u.evidence.flow.inputGaps[0].kind,'result')
        await assert.rejects(confirm(u,right),invalid)
        assert.deepEqual(await hits('possible'),targets)
      }
      assert.equal((await scan(original)).factsSha,factsSha)
      assert.equal(await status(site),'stale')
      assert.deepEqual(await hits(),[])
    })
  })

  test(ext+' closure writes, loop targets and destructuring prevent local selection while shadowing is harmless',()=>{
    const begin=declare+'to=aux', end='copy(src,to)'
    const source=fn('closed','',declare+'held=aux',py?'def change():\n        nonlocal held\n        held=right':
      'function change(){held=right}','change()','copy(src,held)')+
      fn('loop','',begin,py?'for to in values: pass':'for(to of values){}',end)+
      fn('pattern','',begin,py?'to, = [right]':'[to]=[right]',end)+
      fn('nested','',begin,'to=right',py?'def change(to): to=aux':'function change(to){to=aux}',end)
    return check(source,({writes})=>{
      for (const name of ['closed','loop','pattern']) {
        const [u]=writes(name)
        assert.equal(u.evidence.flow.open,true)
        assert.deepEqual(u.evidence.flow.targets,[])
      }
      assert.deepEqual(writes('nested')[0].evidence.flow.targets,[id('right::file')])
    })
  })
}
