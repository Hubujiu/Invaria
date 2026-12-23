import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/unit.py'
const id = name=>file+'#'+name
const inspect = (code,check,extra={})=>fixture({[file]:code,...extra},async (root,write)=>{
  const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  async function scan(full=false) {
    const {factsSha} = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const uses = facts.uncertainties.filter(u=>u.evidence.flow)
    assert(uses.every(u=>u.evidence.flow.open && !u.evidence.candidateSetClosed))
    return {facts,factsSha,uses,accesses:uses.filter(u=>u.reason.code.startsWith('VALUE_')),
      calls:uses.filter(u=>u.evidence.flow.role==='invoke')}
  }
  await check(await scan(),{ask,scan,write})
})
const targets = rows=>rows.flatMap(u=>u.evidence.flow.targets)
const expression = (rows,expr)=>rows.filter(u=>u.reason.expression===expr)
const writes = rows=>rows.filter(u=>u.subject.effectBound==='may-write')

test('captured receivers retain their declaring scope through aliases, lambdas and overloads',()=>inspect(`
from typing import overload as signature
class Group:
    def __init__(o): o.data = []
    @signature
    def _push(o, values, key: int): ...
    @signature
    def _push(o, values, key: str): ...
    def _push(o, values, key): values.append(key)
    def run(g, key):
        obj = g
        def push(): obj._push(obj.data, key)
        return push()
    def callback(g):
        return lambda key: g.data.append(key)
    def other(g):
        return lambda g: g.data.append('shadow')
    def masked(g, groups):
        return [g._push(g.data, 2) for g in groups]
    def alias(g, values):
        ref = g
        ref = values
        ref._push(ref.data, 3)
`,async ({facts,calls,uses,accesses},{ask})=>{
  const push = id('Group._push@3'), data = id('Group.data')
  assert.deepEqual(targets(calls),[push])
  assert(!facts.calls.some(c=>c.to===push))
  assert.deepEqual(facts.accesses,[])
  const [receiver] = expression(uses,'values.append(key)')
  assert.deepEqual(receiver.evidence.flow.effects,[{kind:'write',target:data,method:'append'}])
  assert(receiver.evidence.flow.steps.some(s=>s.declared && s.index===1 && s.to===push))
  assert.deepEqual(writes(accesses).map(u=>u.enclosing),[id('Group.callback.<lambda>@1')])
  assert.deepEqual((await ask('effects',{start:'Group.run',view:'possible',kind:'write'})).items.map(e=>e.binding),[data])
  assert.equal((await ask('effects',{start:'Group.run',kind:'write'})).total,0)
}))

test('implicit operators require a local implementation on the actual receiver',()=>inspect(`
import typing as t
class Bag:
    def __init__(self): self.values = {}
    @t.overload
    def __getitem__(self, name: str): ...
    def __getitem__(self, name): return self.values[name]
    def __setitem__(self, name, value): self.values[name] = value
    def __contains__(self, name): return name in self.values
    def __delitem__(self, name): del self.values[name]
    def edit(owner, name):
        ref = owner
        if name not in ref:
            ref[name] = 2
        else:
            del ref[name]
        return lambda: ref[name]
def use(name):
    bag = Bag()
    return bag[name]
def unknown(bag, name): return bag[name]
class Other:
    def __getitem__(self, name): return 1
    def __getitem__(self, name): return 2
    def use(self, name): return self[name]
`,async ({facts,calls},{ask})=>{
  assert.deepEqual(targets(calls),['__contains__','__setitem__','__delitem__','__getitem__@2','__init__','__getitem__@2']
    .map(name=>id('Bag.'+name)))
  assert.equal(calls.find(u=>u.evidence.flow.targets.includes(id('Bag.__init__'))).reason.expression,'Bag()')
  assert(calls.every(u=>u.evidence.flow.declared))
  assert.deepEqual(facts.calls,[])
  assert.deepEqual(facts.accesses,[])
  const result = await ask('effects',{start:'Bag.edit',kind:'write',view:'possible'})
  assert.deepEqual(result.items.map(item=>item.binding),[id('Bag.values')])
  assert(result.items[0].path.every(s=>s.provenance==='candidate'))
}))

test('nested containers need a witnessed protocol at the point of mutation',()=>inspect(`
import collections as c
from collections import defaultdict as factory
class Index:
    def __init__(a):
        groups = factory(lambda: c.defaultdict(set))
        a.groups = groups
        a.cache = {}
        a.pending = c.deque()
        a.counts = c.Counter()
    def add(i, bucket, key, value):
        tree = i.groups
        tree[bucket][key].add(value)
        tree.get(bucket).get(key).discard(value)
        items = i.cache.setdefault(bucket, [])
        items.append(value)
        i.cache[bucket][key] = value
        i.pending.appendleft(value)
        i.counts.subtract([value])
        i.cache.get(bucket, []).append(value)
        i.pending.update(value)
    def fetch(i, bucket):
        return i.groups[bucket]
`,({facts,accesses})=>{
  assert.deepEqual(facts.accesses,[])
  assert.deepEqual(writes(accesses).map(u=>[u.reason.expression,...u.evidence.flow.targets]),[
    ['tree[bucket][key].add(value)',id('Index.groups')],
    ['tree.get(bucket).get(key).discard(value)',id('Index.groups')],
    ['i.cache.setdefault(bucket, [])',id('Index.cache')],
    ['items.append(value)',id('Index.cache')],
    ['i.cache[bucket][key]',id('Index.cache')],
    ['i.pending.appendleft(value)',id('Index.pending')],
    ['i.counts.subtract([value])',id('Index.counts')],
    ['i.groups[bucket]',id('Index.groups')]
  ])
  assert(!writes(accesses).some(u=>u.reason.expression==='tree.get(bucket)'))
}))

test('linked factory declarations constrain forwarded method names and expire when the factory changes',()=>{
  const provider = 'src/buffer.py'
  const code = 'from collections import deque as make\nqueue = make()\n'
  return inspect(`
from buffer import queue
def drain(items):
    items.popleft()
    items.update({})
def run(): drain(queue)
`,async (first,{write,scan})=>{
    const methods = snapshot=>snapshot.uses.flatMap(u=>u.evidence.flow.effects ?? [])
    assert.deepEqual(first.facts.accesses,[])
    assert.deepEqual(methods(first),[{target:provider+'#queue',method:'popleft',kind:'write'}])
    write({[provider]:code.replace('deque','Counter')})
    const next = await scan()
    assert.deepEqual(methods(next),[{target:provider+'#queue',method:'update',kind:'write'}])
    assert.notEqual(next.uses[0].evidence.flow.digest,first.uses[0].evidence.flow.digest)
    assert.equal(next.factsSha,(await scan(true)).factsSha)
  },{[provider]:code})
})

test('resolved path APIs retain argument sites, file modes and unnamed frontiers',()=>inspect(`
from builtins import open as acquire
from pathlib import Path
import io
import os
LABEL = 'report'
BASE = Path('root')
def work(name):
    mode = 'rb+'
    alias = LABEL
    acquire(file=alias, mode=mode)
    io.open(LABEL, 'xt')
    with open('unnamed') as handle: handle.read()
    open(name, 'wb')
    os.makedirs(BASE, exist_ok=True)
    target = BASE / name
    target.write_bytes(data)
    BASE.joinpath(name).read_text()
    open(1, 'w')
    open(LABEL, 'rw')
    open(LABEL, 'rbb')
    open(LABEL, mode=name)
`,({facts,accesses})=>{
  assert.deepEqual(facts.accesses,[])
  assert.deepEqual(facts.resources.map(r=>r.location),[
    {kind:'file',via:id('LABEL')},{kind:'directory',via:id('BASE')}])
  assert.deepEqual(accesses.map(u=>[u.site.line,u.subject.effectBound,...u.evidence.flow.targets]),[
    [11,'may-read',id('LABEL::file')],[11,'may-write',id('LABEL::file')],
    [12,'may-write',id('LABEL::file')],[13,'may-read'],[14,'may-write'],
    [15,'may-write',id('BASE::directory')],[17,'may-write',id('BASE::directory')],
    [18,'may-read',id('BASE::directory')]
  ])
  assert.deepEqual(accesses[0].evidence.argumentSite,{file,line:11,column:18,end:11})
  assert(accesses.every(u=>u.evidence.argumentSite))
}))

test('file identity is separate from a path field, a directory root and an open handle',()=>inspect(`
import os
class Bundle:
    def __init__(s, path, directory):
        s.path = path
        s.folder = directory
        s.stream = open(path, 'rb')
    def commit(s, key):
        name = os.path.join(s.folder, key)
        open(name, 'a').close()
        s._send(s.path)
        s.stream.read()
        s.stream.write(data)
    def _send(s, path):
        return open(path, 'w')
`,async ({facts,accesses},{ask})=>{
  assert.deepEqual(facts.resources.map(r=>r.location),[
    {kind:'file',via:id('Bundle.path')},{kind:'directory',via:id('Bundle.folder')}])
  assert.deepEqual(targets(writes(accesses)),[id('Bundle.folder::directory'),id('Bundle.path::file')])
  assert.deepEqual(targets(expression(accesses,'s.stream.read()')),[id('Bundle.stream')])
  const possible = await ask('effects',{start:'Bundle.commit',kind:'write',view:'possible'})
  assert.deepEqual(possible.items.map(v=>v.binding).sort(),targets(writes(accesses)).sort())
}))

test('directory derivation survives results and parameter forwarding across files',()=>{
  const constants = 'src/roots.py'
  return inspect(`
from roots import ROOT
from os.path import join as child
def derive(folder, key): return child(folder, key)
def sink(path): open(path, 'a')
def main(name): sink(derive(ROOT, name))
`,async (first,{scan,write})=>{
    const [op] = first.accesses
    assert.deepEqual(op.evidence.flow.targets,[constants+'#ROOT::directory'])
    assert.deepEqual(op.evidence.flow.steps.map(s=>s.kind),['argument','result','argument'])
    write({[constants]:"ROOT='second'\n"})
    const next = await scan()
    assert.notEqual(next.accesses[0].evidence.flow.digest,op.evidence.flow.digest)
    assert.equal(next.factsSha,(await scan(true)).factsSha)
  },{[constants]:"ROOT='first'\n"})
})

test('shadowing, rewrites, foreign overloads and lookalike factories never supply a protocol',()=>inspect(`
import collections as c
import builtins as b
from custom import overload, defaultdict
c.defaultdict = something
setattr(b, 'open', other)
PATH = 'demo'
class Mixed:
    def __init__(s, list):
        s.one = c.defaultdict(set)
        s.two = defaultdict(set)
        s.three = list()
        s.four = []
        s.four = dynamic
    @overload
    def _save(s, x): ...
    def _save(s, x): pass
    def use(s, key):
        s.one[key].add(1)
        s.two[key].add(1)
        s.three.append(3)
        s.four.append(4)
        s._save(key)
        open(PATH, 'w')
def shadow(open, path):
    open(PATH, 'w')
    path.write_text('x')
`,({facts,accesses,calls})=>{
  assert.deepEqual(facts.resources,[])
  assert.deepEqual(calls,[])
  assert(writes(accesses).every(u=>u.enclosing===id('Mixed.__init__')))
  assert(facts.symbols.filter(s=>s.slot).every(s=>s.slot.kind==='value' && !s.operations))
}))

test('a dynamic mode leaves open() unresolved while explicit handle actions remain visible',()=>inspect(`
from io import open as acquire
class Stream:
    def __init__(s, path, mode):
        s.out = acquire(path, mode)
    def apply(s, data):
        s.out.write(data)
        s.out.truncate()
        return s.out.read()
    def local(s, name, mode):
        with open(name, mode) as stream:
            stream.write('x')
`,({facts,accesses})=>{
  assert.deepEqual(facts.accesses,[])
  assert.deepEqual(accesses.map(u=>[u.reason.expression,u.subject.effectBound,...u.evidence.flow.targets]),[
    ['s.out.write(data)','may-write',id('Stream.out')],
    ['s.out.truncate()','may-write',id('Stream.out')],
    ['s.out.read()','may-read',id('Stream.out')],
    ["stream.write('x')",'may-write']
  ])
}))

test('JSON stream operations require the imported API and the correct file argument',()=>inspect(`
from json import load as decode
import json as wire
class Codec:
    def __init__(c, path, mode):
        c.stream = open(path, mode)
        c.path = path
        c.items = {}
    def save(c, obj):
        ref = c.stream
        wire.dump(obj, fp=ref)
        return decode(ref)
    def other(c, obj):
        wire.dumps(c.stream)
        wire.loads(c.stream)
        wire.dump(c.stream, c.path)
        decode(c.path)
        wire.dump(obj, c.items)
    def custom(c, wire, decode):
        wire.dump({}, c.stream)
        decode(c.stream)
    def local(c, mode):
        with open(c.path, mode) as out:
            wire.dump({}, out)
`,({facts,accesses})=>{
  assert.deepEqual(facts.accesses,[])
  const operations = accesses.filter(u=>u.evidence.argumentSite)
  assert.deepEqual(operations.map(u=>[u.reason.expression,u.subject.effectBound,...u.evidence.flow.targets]),[
    ['wire.dump(obj, fp=ref)','may-write',id('Codec.stream')],
    ['decode(ref)','may-read',id('Codec.stream')],
    ['wire.dump({}, out)','may-write',id('Codec.path::file')]
  ])
  assert.deepEqual(operations[0].evidence.argumentSite,{file,line:11,column:27,end:11})
}))

test('a source module with the same name as a standard library does not acquire its contracts',()=>inspect(`
import json
import collections as c
class Unknown:
    def __init__(s, path):
        s.stream = open(path)
        s.table = c.defaultdict(set)
    def apply(s, value):
        json.load(s.stream)
        s.table[value].add(1)
`,({accesses,facts})=>{
  assert.deepEqual(writes(accesses),[])
  assert.equal(expression(accesses,'json.load(s.stream)').length,0)
  assert(!facts.symbols.find(s=>s.name==='Unknown.table').operations)
},{'src/json.py':'def load(stream): pass','src/collections.py':'def defaultdict(arg): pass'}))

test('cross-file descriptors and containers stay evidence without acquiring a file identity',()=>inspect(`
from config import fd, log, path, backup, flag, empty, raw
def consume(arg): return open(arg, 'r')
def start():
    consume(fd)
    consume(log)
    consume(path)
    consume(backup)
    consume(flag)
    consume(empty)
    consume(raw)
    return open(fd, 'r')
`,async ({facts,accesses},{write,scan})=>{
  const config = 'src/config.py'
  const names = entries=>entries.map(x=>config+'#'+x+'::file').sort()
  assert.deepEqual(facts.resources.map(x=>x.id).sort(),names(['path','backup','raw']))
  const [forwarded] = expression(accesses,"open(arg, 'r')")
  assert.deepEqual(forwarded.evidence.flow.targets,names(['path','backup','raw']))
  assert(forwarded.evidence.flow.origins.includes(config+'#fd'))
  const [direct] = expression(accesses,"open(fd, 'r')")
  assert.deepEqual(direct.evidence.flow.targets,[])
  assert.deepEqual(direct.evidence.flow.origins,[config+'#fd'])
  write({[config]:"fd = 'file'\nlog = []\npath = 'a'\nbackup = make_path()\nflag = False\nempty = None\nraw = b'b'\n"})
  const next = await scan()
  assert.deepEqual(targets(expression(next.accesses,"open(fd, 'r')")),names(['fd']))
  assert.notEqual(next.accesses.find(u=>u.id===direct.id).evidence.flow.digest,direct.evidence.flow.digest)
  assert.equal(next.factsSha,(await scan(true)).factsSha)
},{'src/config.py':"fd = 1\nlog = []\npath = 'a'\nbackup = make_path()\nflag = False\nempty = None\nraw = b'b'\n"}))
