import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/files.py'
const id = name=>file+'#'+name
const inspect = (code,check,extra={})=>fixture({[file]:code,...extra},async (root,write)=>{
  const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  async function scan(full=false) {
    const {factsSha} = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    assert.deepEqual(facts.accesses,[])
    const paths = facts.uncertainties.filter(u=>u.evidence.flow?.resourceKind)
    assert(paths.every(u=>u.evidence.flow.open && !u.evidence.candidateSetClosed && u.evidence.argumentSite))
    return {facts,factsSha,paths}
  }
  await check(await scan(),{ask,scan,write})
})
const summary = paths=>paths.toSorted((a,b)=>a.site.line-b.site.line ||
  a.evidence.argumentSite.column-b.evidence.argumentSite.column)
  .map(u=>[u.reason.expression,u.subject.effectBound.slice(4),...u.evidence.flow.targets])
const at = (paths,call)=>paths.filter(u=>u.reason.expression===call)

test('imported predicates and path members distinguish files, directory roots and ambiguous metadata',()=>inspect(`
from os.path import isfile as regular
from os import path as fs
import os
from pathlib import Path as P
DOCUMENT = P("config")
ROOT = P("work")
OTHER = P("unknown")
def inspect(name):
    alias = DOCUMENT
    regular(path=alias)
    os.stat(DOCUMENT)
    DOCUMENT.exists()
    alias.is_file()
    probe = fs.isdir
    probe(ROOT)
    ROOT.is_dir()
    ROOT.stat()
    fs.lexists(ROOT)
    (ROOT / name).is_file()
    (ROOT / name).exists()
    OTHER.exists()
    os.stat(OTHER)
    os.path.exists(name)
def conflicting():
    OTHER.is_file()
    OTHER.is_dir()
    OTHER.stat()
`,({paths,facts})=>{
  const doc = id('DOCUMENT::file'), root = id('ROOT::directory')
  assert.deepEqual(summary(paths),[
    ['regular(path=alias)','read',doc],['os.stat(DOCUMENT)','read',doc],
    ['DOCUMENT.exists()','read',doc],['alias.is_file()','read',doc],
    ['probe(ROOT)','read',root],['ROOT.is_dir()','read',root],
    ['ROOT.stat()','read',root],['fs.lexists(ROOT)','read',root],
    ['(ROOT / name).is_file()','read',root],['(ROOT / name).exists()','read',root],
    ['OTHER.is_file()','read',id('OTHER::file')],['OTHER.is_dir()','read',id('OTHER::directory')]
  ])
  assert(!facts.resources.some(s=>s.id===id('DOCUMENT::directory') || s.id===id('ROOT::file')))
  assert(facts.uncertainties.some(u=>u.reason.expression==='os.stat(OTHER)' && !u.evidence.candidateSetClosed))
}))

test('file creation requires an actual creation or truncation flag rather than permission alone',()=>inspect(`
from os import O_CREAT as CREATE, O_TRUNC, O_WRONLY as W, open as make
from pathlib import Path
import os
OUTPUT = Path('out')
def create(flags):
    OUTPUT.touch(exist_ok=False)
    mode = CREATE | W
    fd = make(OUTPUT, flags=mode)
    make(OUTPUT, W | O_TRUNC)
    os.truncate(path=OUTPUT, length=4)
    os.path.isfile(fd)
    os.stat(1)
    os.path.isfile(-2)
    os.path.isdir([])
    make(OUTPUT, W)
    make(OUTPUT, flags)
    make(OUTPUT, os.O_APPEND)
    open(OUTPUT, 'w', opener=custom)
`,({paths})=>{
  const target = id('OUTPUT::file')
  assert.deepEqual(summary(paths),[
    ['OUTPUT.touch(exist_ok=False)','write',target],['make(OUTPUT, flags=mode)','write',target],
    ['make(OUTPUT, W | O_TRUNC)','write',target],['os.truncate(path=OUTPUT, length=4)','write',target]
  ])
}))

test('moves preserve distinct argument sites and domains for both endpoints, copies read only the source',()=>inspect(`
from pathlib import Path
from os import replace as publish, rename
import shutil
INPUT = Path('input')
OUTPUT = Path('out')
ROOT = Path('root')
BACKUP = Path('backup')
def move():
    INPUT.touch()
    publish(dst=OUTPUT, src=INPUT)
    INPUT.replace(target=OUTPUT)
    ROOT.mkdir()
    ROOT.rename(BACKUP)
    shutil.move(INPUT, ROOT)
    shutil.copyfile(INPUT, OUTPUT)
def ambiguous():
    rename(INPUT, OUTPUT)
    ROOT.replace(BACKUP)
`,({paths})=>{
  const input = id('INPUT::file'), out = id('OUTPUT::file')
  const root = id('ROOT::directory'), backup = id('BACKUP::directory')
  const publish = 'publish(dst=OUTPUT, src=INPUT)', replace = 'INPUT.replace(target=OUTPUT)'
  assert.deepEqual(summary(paths),[
    ['INPUT.touch()','write',input],[publish,'write',out],[publish,'write',input],
    [replace,'write',input],[replace,'write',out],['ROOT.mkdir()','write',root],
    ['ROOT.rename(BACKUP)','write',root],['ROOT.rename(BACKUP)','write',backup],
    ['shutil.move(INPUT, ROOT)','write',input],['shutil.move(INPUT, ROOT)','write',root],
    ['shutil.copyfile(INPUT, OUTPUT)','read',input],['shutil.copyfile(INPUT, OUTPUT)','write',out]
  ])
  assert.deepEqual(at(paths,publish).map(u=>u.evidence.argumentSite.column),[17,29])
  assert.equal(new Set(paths.map(u=>u.id)).size,paths.length)
}))

test('a constructor can retain a path after a branch without retroactively changing earlier uses',()=>inspect(`
import os
class Folder:
    def __init__(self, name, create):
        os.remove(name)
        if create:
            name = make_path()
        if os.path.exists(name):
            os.remove(name)
        self.local = name
class Changed:
    def __init__(self, name):
        os.remove(name)
        name = replacement()
        self.local = name
class Ambiguous:
    def __init__(self, name):
        os.remove(name)
        self.first = name
        self.second = name
`,({paths,facts})=>{
  const target = id('Folder.local::file')
  assert.deepEqual(summary(paths),[
    ['os.remove(name)','write'],['os.path.exists(name)','read',target],
    ['os.remove(name)','write',target],['os.remove(name)','write'],['os.remove(name)','write']
  ])
  assert.deepEqual(facts.resources.map(s=>s.id),[target])
}))

test('a path shared with a future handle flows through helpers without conferring stream capabilities',()=>inspect(`
from helper import forward
class Journal:
    def __init__(self, path, mode):
        name = path
        forward(value=name)
        self.stream = open(path, mode)
    def close(self):
        self.stream.close()
`,async ({paths,facts},{ask,scan,write})=>{
  const stream = id('Journal.stream')
  const [create] = at(paths,"open(path, 'a')")
  assert.deepEqual(create.evidence.flow.targets,[stream])
  assert(create.evidence.flow.steps.some(s=>s.kind==='argument' && s.source===stream && s.index==='value'))
  assert(!facts.uncertainties.some(u=>u.evidence.flow?.effects?.some(e=>e.target===stream)))
  assert.deepEqual(at(paths,'os.listdir(path)')[0].evidence.flow.targets,[])
  assert.deepEqual(at(paths,'os.remove(os.path.join(path, "entry"))')[0].evidence.flow.targets,[])
  assert.deepEqual(facts.resources,[])
  const query = view=>ask('effects',{start:'Journal.__init__',view})
  assert.equal((await query('confirmed')).total,0)
  assert.deepEqual((await query('possible')).items.map(x=>[x.kind,x.binding]),[['write',stream]])
  write({[file]:`from helper import forward
class Journal:
    def __init__(self, path, mode):
        forward(value=path)
        path = select_another()
        self.stream = open(path, mode)
`})
  const next = await scan()
  assert.deepEqual(at(next.paths,"open(path, 'a')")[0].evidence.flow.targets,[])
  assert.equal(next.factsSha,(await scan(true)).factsSha)
},{'src/helper.py':`
import json, os
def forward(value):
    prepare(value)
def prepare(path):
    with open(path, 'a'):
        pass
    path.write("not a handle")
    json.dump({}, path)
    os.listdir(path)
    os.remove(os.path.join(path, "entry"))
`}))

test('rewrites, shadowed aliases, opaque paths and malformed calls never create a path contract',()=>inspect(`
from pathlib import Path as P
import os
from os.path import isfile as check
from elsewhere import isdir
NAME = 'input'
target = P(NAME)
copy = target
copy.is_dir = replacement
setattr(P, 'touch', replacement)
os.path.isfile = replacement
def inspect(path, os, P):
    check(NAME)
    isdir(NAME)
    os.path.isdir(NAME)
    P(NAME).touch()
    path.is_file()
    path.touch()
    target.touch()
    target.is_dir()
    target.is_file(1)
    target.rename()
    target.replace(name=NAME)
def broken():
    check = other
    check(NAME)
    os.path.isdir(*values)
    os.path.isdir(NAME, s=NAME)
    os.rename(NAME, src=NAME)
    os.truncate(NAME)
    os.open(NAME, flags=os.O_CREAT, **opts)
def fork():
    q = P(NAME)
    q = custom
    q.touch()
`,({paths})=>assert.deepEqual(paths,[])))

test('local modules shadow standard filesystem imports and change incremental path evidence',()=>inspect(`
from pathlib import Path
from os.path import isfile
ROOT = "workspace"
def probe():
    isfile(ROOT)
    Path(ROOT).touch()
`,async (before,{scan,write})=>{
  assert.deepEqual(summary(before.paths),[['isfile(ROOT)','read',id('ROOT::file')],['Path(ROOT).touch()','write',id('ROOT::file')]])
  write({'src/os.py':'path = fake','src/pathlib.py':'def Path(s): return s'})
  const after = await scan()
  assert.deepEqual(after.paths,[])
  assert.equal(after.factsSha,(await scan(true)).factsSha)
}))

test('metadata needs a single type witness from the same path or its own stat result',()=>inspect(`
from stat import S_ISREG as regular, S_ISDIR as directory
from pathlib import Path
import os
FILE = 'input'
FOLDER = 'dir'
OTHER = 'other'
def probe():
    info = os.stat(FILE)
    mode = info.st_mode
    regular(mode)
    directory(Path(FOLDER).lstat().st_mode)
    os.path.exists(OTHER)
    regular(other(OTHER).st_mode)
def wrapper():
    Path(FILE).touch()
    os.lstat(FILE)
    os.path.isdir(FOLDER)
    os.rename(FILE, FOLDER)
def mismatch():
    info = os.stat(OTHER)
    regular(info.st_mode)
    directory(info.st_mode)
    os.path.exists(OTHER)
def shadow(regular):
    regular(os.stat(OTHER).st_mode)
`,({paths})=>{
  const file = id('FILE::file'), folder = id('FOLDER::directory')
  assert.deepEqual(summary(paths),[
    ['os.stat(FILE)','read',file],['Path(FOLDER).lstat()','read',folder],
    ['Path(FILE).touch()','write',file],['os.lstat(FILE)','read',file],
    ['os.path.isdir(FOLDER)','read',folder]
  ])
}))

test('earlier module initializers cannot hide later API replacements or descriptor fields',()=>inspect(`
from pathlib import Path
import os
NAME = Path('input')
api = os.path
api.isfile = other
factory = Path
factory.is_file = other
os.path.isfile(NAME)
NAME.is_file()
class Handles:
    def __init__(self):
        self.number = 2
        self.fd = os.open(NAME, os.O_RDONLY)
        self.console = open(1, 'w')
    def check(self):
        os.path.isdir(self.number)
        os.path.isdir(self.fd)
        os.path.isdir(self.console)
        self.console.write('ignored')
`,({paths,facts})=>{
  assert.deepEqual(paths,[])
  assert.deepEqual(facts.resources,[])
}))
