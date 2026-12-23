import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/definitions.py'
const header = `state={}
def store(key):
    if key=='active':
        state[0]=1
`
const run = (source,check)=>()=>fixture({[file]:header+source},async(root,put)=>{
  const cmd = (name,args={})=>bus.dispatch(name,args,{root})
  const write = start=>cmd('effects',{start,kind:'write'})
  await cmd('sync')
  const {facts} = await cmd('facts')
  assert.deepEqual(facts.parseErrors,[])
  return check({write,cmd,put,facts})
})

test('local class expressions execute in the enclosing branch without executing methods',run(`
def first(arg):
    class Note:
        store(arg)
def select(flag):
    if flag=='active':
        class Info:
            called=store('active')
def inner(flag):
    class Note(object):
        if flag=='active':
            state[1]=True
def run():
    first('active')
def skip():
    first('ignored')
def yes():
    select('active')
    inner('active')
def no():
    select('ignored')
    inner('ignored')
def define():
    class Note:
        def later(self):
            store('active')
`,async({write,facts})=>{
  for (const start of ['run','yes','inner','select','define.Note.later'])
    assert.equal((await write(start)).truth,'true',start)
  for (const start of ['skip','no','define'])
    assert.equal((await write(start)).truth,'false',start)
  assert(!facts.calls.some(c=>c.from===file+'#define'))
  assert.equal((await write('run')).items[0].path.at(-1).conditions[0].known,true)
}))

test('class locals, mangled names, computed namespaces and dynamic classes never borrow an outer call',run(`
def noop(k): pass
def __action(k): store(k)
def _C__task(k): store(k)
def before():
    class C:
        store('active')
        store=noop
def after():
    class C:
        store=noop
        store('active')
def changed():
    class C:
        locals()['store']=noop
        store('active')
def alias():
    class C:
        namespace=locals
        namespace()['store']=noop
        store('active')
def renamed():
    class C:
        __task=noop
        _C__task('active')
def private():
    class C:
        __action('active')
def generated(meta):
    class C(metaclass=meta):
        store('active')
def conditional(base):
    if base:
        class C(base):
            store('active')
`,async({write})=>{
  for (const start of ['before','after','changed','alias','renamed','private','generated','conditional']) {
    const result = await write(start)
    assert.equal(result.truth,'unknown',start)
    assert.equal(result.total,0)
  }
}))

test('class headers run before a potentially customized suite and edits invalidate the old path',run(`
def make(builder):
    class Info(builder(store('active'))):
        pass
def entry():
    class C:
        flag=store('active')
`,async({write,cmd,put})=>{
  assert.equal((await write('make')).truth,'true')
  assert.equal((await write('entry')).truth,'true')
  put({[file]:header+`
def entry():
    class C:
        store = lambda arg: None
        flag=store('active')
`})
  const edit = await cmd('sync')
  assert.equal((await write('entry')).truth,'unknown')
  assert.equal(edit.factsSha,(await cmd('sync',{full:true})).factsSha)
}))
