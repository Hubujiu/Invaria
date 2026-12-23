import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const file='src/client.py', schema='src/inventory.sql', patch='src/patch.py'
const id=name=>file+'#'+name
const pool=new WorkerPool()
test.after(()=>pool.close())
const run=(code,check)=>()=>fixture({[file]:code,[schema]:'CREATE TABLE stock(k INT); CREATE TABLE version(n INT)'},
  async(root,put)=>{
    const ask=(name,args={},actor='human')=>pool.run(()=>bus.dispatch(name,args,{root,actor}))
    async function scan(changes={},full=false) {
      put(changes)
      const {factsSha,stale}=await ask('sync',{full})
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      const dispatch=name=>facts.uncertainties.find(u=>u.enclosing===id(name) && u.evidence.dispatchGuards)
      return {facts,factsSha,stale,dispatch}
    }
    const effects=(name,view='possible')=>ask('effects',{start:id(name),view})
    const hits=async(name,view)=>(await effects(name,view)).items.map(i=>[i.binding.split('#')[1],i.kind])
    await check(await scan(),{ask,scan,effects,hits})
  })

const moduleQueue=`from queue import Queue as Mailbox
from threading import Thread as Job
import sqlite3
inbox = Mailbox()
replies = Mailbox()
def work():
    conn = sqlite3.connect('stock.db')
    cur = conn.cursor()
    cur.execute('SELECT n FROM version')
    while True:
        action, value = inbox.get()
        if action == 'close':
            conn.close()
            break
        elif action == 'commit':
            conn.commit()
        elif action == 'rollback':
            conn.rollback()
        elif action == 'inspect':
            cur.execute('SELECT k FROM stock')
            replies.put(cur.fetchone())
        elif action == 'erase':
            cur.execute('DELETE FROM stock')
    cur.execute('DELETE FROM version')
def prepare(): return Job(target=work)
def launch():
    job = Job(target=work,daemon=True)
    job.start()
def submit(action, value):
    q = inbox
    q.put((action, value))
def inspect(): submit('inspect', None)
def erase(): submit('erase', None)
def close(): submit('close', None)
def commit(): submit('commit', None)
def rollback(): submit('rollback', None)
def unknown(op): submit(op, None)
def other(): replies.put(('erase',None))
def rows():
    submit('inspect', None)
    yield replies.get()
def delayed(): return rows()
def eager(): return next(rows())
`
const read=[['stock','read']], write=[['stock','write']]
const version=[['version','read']]
const rationale='Synthetic review of an open dispatch.'
test('starting a thread, posting a typed message and consuming a generator enter independent ranges',run(moduleQueue,
  async({facts,dispatch},{ask,hits,effects})=>{
    assert.deepEqual(facts.calls.filter(c=>c.to===id('work')),[])
    assert.equal(facts.resources.some(s=>s.location),false)
    assert(facts.branches.actuals.some(a=>a.from===id('submit') && a.to===id('work') &&
      a.index.startsWith('message:') && a.sourceIndex===0))
    for (const name of ['submit','launch']) {
      const u=dispatch(name)
      assert.equal(u.layer,'language')
      assert.equal(u.evidence.candidateSetClosed,false)
      assert.equal(u.evidence.flow,undefined)
      assert.deepEqual(u.evidence.candidates.map(c=>c.symbolId),[id('work')])
      assert.deepEqual(u.evidence.dispatchWindows.map(w=>w.target),[id('work')])
      await assert.rejects(ask('uncertainty resolve',{id:u.id,to:id('work'),rationale}),{code:'INVALID_RESOLUTION'})
      await assert.rejects(ask('uncertainty dismiss',{id:u.id,rationale},'ai'),{code:'HUMAN_REQUIRED'})
    }
    for (const name of ['prepare','launch','submit','inspect','erase','commit','close','rollback','other','eager','delayed']) {
      const result=await effects(name,'confirmed')
      assert.equal(result.complete,false,name)
      assert.equal(result.staticTruth,'unknown',name)
      assert.deepEqual(result.items,[],name)
    }
    assert.deepEqual(await hits('launch'),version)
    for (const name of ['prepare','commit','rollback','close','other','rows','delayed']) assert.deepEqual(await hits(name),[],name)
    assert.deepEqual(await hits('inspect'),read)
    assert.deepEqual(await hits('erase'),write)
    assert.deepEqual(await hits('unknown'),[...read,...write])
    assert.deepEqual(await hits('eager'),read)
    assert.deepEqual(await hits('delayed','deferred'),read)
    const path=(await effects('inspect')).items[0].path
    assert.deepEqual(path.map(p=>p.provenance),['static','candidate','static'])
    assert.deepEqual(path[1].dispatchRanges,dispatch('submit').evidence.dispatchWindows[0].ranges)
  }))

const ordinary=`import queue as q
import threading as th
opened=[]
written=[]
read=[]
cleaned=[]
def record(): written.append(1)
class Worker:
    def __init__(self):
        self.pending=q.SimpleQueue()
        self.replies=q.SimpleQueue()
    def launch(self):
        th.Thread(target=self.process).start()
    def process(self):
        opened.append(1)
        while True:
            tag=self.pending.get()
            if tag == 'stop':
                break
            if tag != 'read':
                record()
                continue
            read.append(1)
        cleaned.append(1)
    def enqueue(self, tag):
        self.pending.put_nowait(tag)
    def inspect(self): self.enqueue('read')
    def erase(self): self.enqueue('write')
    def stop(self): self.enqueue('stop')
    def other(self): self.replies.put('write')
`
const subclass=ordinary.replace('class Worker:', 'class Worker(th.Thread):')
  .replace('self.pending=q.SimpleQueue()', 'super().__init__()\n        self.pending=q.SimpleQueue()')
  .replace('    def launch(self):\n        th.Thread(target=self.process).start()\n    def process(self):',
    '        self.start()\n    def run(self):')
for (const [style,code,launch,worker] of [['target',ordinary,'launch','process'],['subclass',subclass,'__init__','run']])
  test('an instance queue selects a stable '+style+' worker and honors exit guards',run(code,async({dispatch},{hits,scan})=>{
    const send=dispatch('Worker.enqueue')
    assert.deepEqual(send.evidence.candidates.map(c=>c.symbolId),[id('Worker.'+worker)])
    assert(send.evidence.dispatchGuards.members[0].members.includes('pending'))
    const result=async name=>(await hits('Worker.'+name)).filter(([n])=>['written','opened','read','cleaned'].includes(n))
    assert.deepEqual(await result(launch),[['opened','write']])
    assert.deepEqual(await result('erase'),[['written','write']])
    assert.deepEqual(await result('inspect'),[['read','write']])
    assert.deepEqual(await result('other'),[])
    assert.deepEqual(await result('stop'),[])
    for(const member of [worker,'pending','__getattribute__']) {
      const changed=await scan({[patch]:'from client import Worker as Service\nService.'+member+'=other\n'})
      assert.deepEqual(changed.dispatch('Worker.enqueue').evidence.dispatchInvalidated,[id('Worker.'+worker)])
      assert.deepEqual(await result('erase'),[])
      assert.equal(changed.factsSha,(await scan({},true)).factsSha)
    }
    await scan({[patch]:null})
    assert.deepEqual(await result('erase'),[['written','write']])
  }))

const passed=`import queue
import threading
events=[]
jobs=queue.Queue(4)
def receive(box):
    opcode=box.get()
    if opcode=='write': events.append(1)
def launch(): threading.Thread(target=receive,args=(jobs,)).start()
def send(): jobs.put('write')
def ignore(): jobs.put('read')
`
test('a worker can receive an explicitly supplied queue without attributing the first item to start',run(passed,
  async({dispatch},{hits,scan})=>{
    assert.equal(dispatch('launch'),undefined)
    assert.deepEqual(await hits('send'),[['events','write']])
    assert.deepEqual(await hits('ignore'),[])
    assert.deepEqual(await hits('launch'),[])
    for (const [before,after] of [
      ['.start()', ''], ['args=(jobs,)', 'args=(queue.Queue(),)'], ['args=(jobs,)', 'args=()'],
      ['threading.Thread','other.Thread'], ['jobs=queue.Queue(4)','jobs=other.Queue(4)'],
      ['jobs.put(\'write\')','jobs.put(\'write\',**opts)'], ['jobs.put(\'write\')','jobs.put([\'write\'])'],
      ['box.get()', 'box.get(timeout=0)'], ['opcode=box.get()', "opcode=box.get()\n    opcode='read'"],
      ['opcode=box.get()', "opcode=box.get()\n    box.get()"]
    ]) {
      const next=await scan({[file]:passed.replace(before,after)})
      assert.equal(next.dispatch('send'),undefined,after)
      assert.deepEqual(await hits('send'),[],after)
    }
  }))

test('a patch in another file withdraws only supported routes and restoration cannot revive a dismissal',run(moduleQueue,
  async({dispatch,factsSha},{ask,scan,hits})=>{
    const send=dispatch('submit')
    const status=async()=>(await ask('uncertainty inspect',{id:send.id})).uncertainty.status
    await ask('uncertainty dismiss',{id:send.id,rationale})
    assert.equal(await status(),'dismissed')
    assert.deepEqual(await hits('erase'),[])
    for (const code of [
      'from queue import Queue as Q\nQ.put=replacement', 'import queue\nqueue.Queue.get=other',
      'import threading as t\nt.Thread.start=other', 'import client as api\napi.Mailbox=replacement',
      'import client as api\napi.inbox=replacement', 'from client import inbox as q\nq.put=replacement',
      'import client as api\napi.work=replacement', 'import client as api\napi.Job=other',
      'from queue import Queue\ndef change(ty): ty.put=other\nchange(Queue)'
    ]) {
      const changed=await scan({[patch]:code+'\n'})
      const current=changed.dispatch('submit')
      assert.deepEqual(current.evidence.dispatchInvalidated,[id('work')],code)
      assert.equal(current.evidence.dispatchWindows,undefined)
      assert.deepEqual(current.evidence.candidates,[])
      assert.deepEqual(current.providerWrites,[patch])
      assert.deepEqual(await hits('erase'),[])
      assert.equal(await status(),'stale')
      await assert.rejects(ask('uncertainty resolve',{id:send.id,to:id('work'),rationale}),{code:'INVALID_RESOLUTION'})
      assert.equal(changed.factsSha,(await scan({},true)).factsSha)
      const restored=await scan({[patch]:null})
      assert.equal(restored.factsSha,factsSha)
      assert.equal(await status(),'stale')
      assert.deepEqual(await hits('erase'),write)
    }
    await scan({[patch]:'from queue import Queue\nQueue.other=other\n'})
    assert.deepEqual(await hits('erase'),write)
  }))

test('receiver identity, immutable packet shape and unmodified standard imports are necessary for delivery',run(moduleQueue,
  async(_,{scan,hits})=>{
    for(const [before,after] of [
      ['job.start()', 'pass'], ['job.start()', 'job.start(1)'], ['job.start()', 'job.start=other; job.start()'],
      ['target=work,daemon=True','target=another,daemon=True'],
      ['job.start()', 'job.start()\n    Job(target=work).start()'],
      ['inbox = Mailbox()', 'inbox = Mailbox()\ninbox = Mailbox()'],
      ['inbox = Mailbox()', 'inbox = custom.Queue()'],
      ['action, value = inbox.get()', 'action, value = replies.get()'],
      ['q.put((action, value))', 'q.put([action, value])'],
      ['q.put((action, value))', 'q.put((action,))'],
      ['q.put((action, value))', 'q.put((action, *value))'],
      ['def submit(action, value):','def submit(action, value, inbox):'],
      ['def work():','async def work():'], ['def work():','@custom\ndef work():'],
      ['def work():','def work():\n    yield None'],
      ['while True:', 'while waiting:'],
      ['from queue import Queue as Mailbox','try:\n    from queue import Queue as Mailbox\nexcept ImportError:\n    from other import Queue as Mailbox']
    ]) {
      const r=await scan({[file]:moduleQueue.replace(before,after)})
      assert.equal(r.dispatch('submit'),undefined,after)
      assert.deepEqual(await hits('erase'),[],after)
    }
    for (const name of ['queue','threading']) {
      const shadow='src/'+name+'.py'
      const r=await scan({[file]:moduleQueue,[shadow]:'class Queue: pass\nclass Thread: pass\n'})
      assert.equal(r.dispatch('submit'),undefined)
      assert.deepEqual(await hits('erase'),[])
      await scan({[shadow]:null})
    }
  }))

test('a shared dynamic SQL operation cannot borrow a statement or a disk resource from a sender',run(
  moduleQueue.replace("elif action == 'inspect':\n            cur.execute('SELECT k FROM stock')\n"+
      "            replies.put(cur.fetchone())\n        elif action == 'erase':\n            cur.execute('DELETE FROM stock')",
      'else:\n            cur.execute(value)')
    .replace("submit('inspect', None)","submit('inspect', 'SELECT k FROM stock')")
    .replace("submit('erase', None)","submit('erase', 'DELETE FROM stock')"),
  async({facts},{hits})=>{
    assert.deepEqual(facts.operations.map(s=>s.resourceName),['version','version'])
    assert.equal(facts.resources.some(r=>r.location),false)
    assert.equal(facts.uncertainties.filter(u=>u.plugin==='fw-py-sqlite' && u.reason.expression==='cur.execute(value)').length,1)
    assert.deepEqual(await hits('launch'),version)
    for(const name of ['inspect','erase','unknown','close']) assert.deepEqual(await hits(name),[])
  }))

const packets=`from threading import Thread
from queue import Queue
jobs=Queue()
pending=[]
audit=[]
END='stop'
def work():
    while True:
        message=jobs.get()
        if message[1] == END: break
        elif 'audit' == message[1]: audit.append('🌱')
        else: pending.append(1)
def launch(): Thread(target=work).start()
def check(): jobs.put((2, 'audit'))
def flush(): jobs.put((3, 'write'))
def finish(): jobs.put((4, END))
def malformed(): jobs.put((1,))
`
test('a tuple index and an earlier immutable label distinguish requests, shutdown and malformed input',run(packets,
  async({dispatch},{hits,scan})=>{
    assert(dispatch('check').evidence.dispatchGuards.imports.includes(id('END')))
    assert.deepEqual(await hits('check'),[['audit','write']])
    assert.deepEqual(await hits('flush'),[['pending','write']])
    assert.deepEqual(await hits('finish'),[])
    assert.equal(dispatch('malformed'),undefined)
    const edit=await scan({[patch]:'import client\nclient.END=other\n'})
    assert.deepEqual(edit.dispatch('check').evidence.dispatchInvalidated,[id('work')])
    assert.deepEqual(await hits('check'),[])
    const opaque=await scan({[patch]:null,[file]:packets.replace('message[1] == END','message[1] in (END,)')})
    assert.equal(opaque.dispatch('check'),undefined)
  }))

test('thread subclasses with overridden start, replaced receivers or an unverified base stay open',run(subclass,
  async(_,{scan,hits})=>{
    for (const [before,after] of [
      ['super().__init__()','pass'], ['super().__init__()', 'self.start=other; super().__init__()'],
      ['class Worker(th.Thread):','class Worker(other.Thread):'],
      ['def run(self):','def start(self): pass\n    def run(self):'],
      ['self.start()','self.pending=other; self.start()'],
      ['self.start()','self.pending.get=other; self.start()'],
      ['def run(self):','async def run(self):'],
      ['tag=self.pending.get()','tag=self.replies.get()']
    ]) {
      const r=await scan({[file]:subclass.replace(before,after)})
      assert.equal(r.dispatch('Worker.enqueue'),undefined,after)
      assert.equal((await hits('Worker.erase')).some(([n])=>n==='written'),false,after)
    }
  }))

test('passing the worker class to an imported mutator withdraws only the touched protocol member',run(ordinary,
  async({factsSha},{scan,hits})=>{
    const helper='src/replacements.py'
    const apply='from client import Worker\nfrom replacements import swap\nswap(Worker)\n'
    const change=member=>'def swap(x): x.'+member+'=fake\n'
    const run=async()=> (await hits('Worker.erase')).filter(([n])=>n==='written')
    const baseline=await scan({[patch]:apply,[helper]:change('unrelated')})
    assert.deepEqual(await run(),[['written','write']])
    assert(baseline.dispatch('Worker.enqueue').evidence.dispatchWindows)
    const withdrawal=await scan({[helper]:change('process')})
    const send=withdrawal.dispatch('Worker.enqueue')
    assert.deepEqual(send.evidence.dispatchInvalidated,[id('Worker.process')])
    assert.deepEqual(send.providerWrites,[patch,helper])
    assert.deepEqual(await run(),[])
    assert.equal(withdrawal.factsSha,(await scan({},true)).factsSha)
    const restored=await scan({[helper]:change('unrelated')})
    assert.equal(restored.factsSha,baseline.factsSha)
    assert.deepEqual(await run(),[['written','write']])
    assert.equal((await scan({[patch]:null,[helper]:null})).factsSha,factsSha)
  }))

const watched=`from threading import Thread
from queue import Queue
pending = Queue()
stored = []
prepared = []
def apply():
    prepared.append(1)
    while True:
        msg = pending.get()
        if msg == 'add': stored.append(1)
thread = Thread(target=apply)
def create(): return Thread(target=apply)
def submit(): pending.put('add')
def observe():
    thread.is_alive()
    thread.join()
    pending.qsize()
    pending.empty()
    pending.full()
    pending.join()
    pending.task_done()
def launch():
    thread.start()
`
test('constructing or monitoring a thread or queue never establishes a launch or receipt',run(watched,
  async({dispatch},{scan,hits})=>{
    assert(dispatch('submit').evidence.dispatchWindows)
    assert.deepEqual(await hits('create'),[])
    assert.deepEqual(await hits('observe'),[])
    assert.deepEqual(await hits('launch'),[['prepared','write']])
    assert.deepEqual(await hits('submit'),[['stored','write']])
    for(const replacement of [
      'thread.start', 'thread.join()', 'thread.is_alive()', 'thread.run', 'create()', 'Thread(target=apply)',
      'thread = other\n    thread.start()', 'thread.start()\n    thread = Thread(target=apply)',
      'thread._target=other\n    thread.start()', 'thread.run=other\n    thread.start()',
      'thread.start=other\n    thread.start()', 'alias=thread\n    alias._target=other\n    thread.start()',
      'if False: thread.start()', 'return\n    thread.start()', 'yield None\n    thread.start()'
    ]) {
      const changed=await scan({[file]:watched.replace('thread.start()',replacement)})
      assert.equal(changed.dispatch('submit'),undefined,replacement)
      assert.deepEqual(await hits('submit'),[],replacement)
      assert.deepEqual(await hits('observe'),[],replacement)
    }
    const enabled=await scan({[file]:watched.replace('thread.start()','if ready: thread.start()')})
    assert(enabled.dispatch('submit').evidence.dispatchWindows)
    assert.deepEqual(await hits('submit','confirmed'),[])
  }))

test('an elif exit prevents later handling and a changed callback alias withdraws the delivery',run(
  watched.replace('thread = Thread(target=apply)', 'runner = apply\nthread = Thread(target=runner)')
    .replace("if msg == 'add': stored.append(1)",
      "if msg == 'add': stored.append(1)\n        elif msg == 'stop': break\n        seen.append(1)")
    +'seen=[]\ndef close(): pending.put("stop")\n',
  async({dispatch},{scan,hits})=>{
    assert(dispatch('submit').evidence.dispatchGuards.imports.includes(id('runner')))
    assert.deepEqual(await hits('close'),[])
    assert.deepEqual((await hits('submit')).sort(),[['seen','write'],['stored','write']])
    const changed=await scan({[patch]:'import client\nclient.runner=other\n'})
    assert.deepEqual(changed.dispatch('submit').evidence.dispatchInvalidated,[id('apply')])
    assert.deepEqual(await hits('submit'),[])
  }))
