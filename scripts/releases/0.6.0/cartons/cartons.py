"""Independent carton dispatch example. Only builds the fixed sources in this script.
Run with python3 -I cartons.py /absolute/path/to/compiler/cli.mjs
The supplied CLI must be trusted and configured for C, C++, Rust and Python.
"""
import hashlib, json, os, subprocess, sys, tempfile
from pathlib import Path as P

if len(sys.argv)!=2 or not __debug__:
    raise SystemExit('Run python3 -I cartons.py path/to/compiler/cli.mjs')
cli=P(sys.argv[1]).resolve(strict=True)
files={
'src/counters/onhand.h':'''#pragma once
extern int OnHand[4];
''',
'src/counters/onhand.c':'''#include "onhand.h"

int OnHand[4] = {11, 49, 28, 5};
''',
'src/pick/debit.c':'''#include "../counters/onhand.h"

int TakeEaches(int bin, int units) {
    if (units <= 0 || OnHand[bin] < units) return 0;
    OnHand[bin] -= units;
    return 1;
}
''',
'src/pick/convert.cpp':'''extern "C" int TakeEaches(int bin, int units);

extern "C" int DispatchFullCases(int bin, int cartons) {
    if (bin < 0 || bin >= 4) return 0;
    return TakeEaches(bin, cartons * 6);
}
''',
'src/pick/approve.rs':'''extern "C" {
    fn DispatchFullCases(bin: i32, cartons: i32) -> i32;
}

#[no_mangle]
pub extern "C" fn RequestCartons(bin: i32, cartons: i32) -> i32 {
    if cartons < 1 || cartons > 20 { return 0; }
    unsafe { DispatchFullCases(bin, cartons) }
}
'''}
ticket='src/tickets/issue.py'
def channel(case):
    code='''import ctypes as ct

cart = ct.CDLL("./libpicking.so")
submit = cart.RequestCartons
submit.argtypes = (ct.c_int32, ct.c_int32)
submit.restype = ct.c_int32
'''
    if case in ['direct','escaped']:
        code+='racks = (ct.c_int32 * 4).in_dll(cart, "OnHand")\n'
    code+='''
def issue(bin_id, count):
    if submit(bin_id, count) == 0:
        return False
'''
    if case=='direct':
        code+='    racks[bin_id] -= 1\n'
    elif case=='escaped':
        code+='    view = memoryview(racks).cast("B").cast("i")\n    view[bin_id] -= 1\n'
    return code+'    return True\n'

def policy(merged):
    modules={'tickets':'src/tickets','pick':'src/pick','counters':'src/counters'}
    if merged:
        modules['pick']=[modules['pick'],modules.pop('tickets')]
    return {'modules':modules,'entities':{'units':{'binding':'counters#OnHand','owner':'pick','public':['RequestCartons']}}}

def write_json(v):
    return json.dumps(v,indent=2,ensure_ascii=False)+'\n'
def sha(data):
    return hashlib.sha256(data).hexdigest()

run_driver='''import ctypes as ct, sys
sys.path.insert(0,"src")
from tickets.issue import issue
state=(ct.c_int32*4).in_dll(ct.CDLL("./libpicking.so"),"OnHand")
assert list(state)==[11,49,28,5]
assert not issue(1,0) and not issue(4,2) and not issue(3,1)
assert list(state)==[11,49,28,5]
assert issue(1,2)
assert state[0]==11 and state[2]==28 and state[3]==5
print(state[1])
'''
def exercise(root):
    # Ignore a hook's repository, worktree and index, including other Git overrides.
    clean = {k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
    env = dict(clean, HOME=str(root/'home'), TMPDIR=str(root/'tmp'),
        GIT_CONFIG_GLOBAL='/dev/null', GIT_DEFAULT_HASH='sha1',
        GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_COUNT='0',LC_ALL='C.UTF-8',TZ='UTC',
        GIT_AUTHOR_NAME='Carton Test',GIT_AUTHOR_EMAIL='cartons@example.invalid',
        GIT_COMMITTER_NAME='Carton Test',GIT_COMMITTER_EMAIL='cartons@example.invalid',
        GIT_AUTHOR_DATE='2026-01-11T00:00:00Z',GIT_COMMITTER_DATE='2026-01-11T00:00:00Z')
    repo=root/'sample'
    for d in [repo,root/'home',root/'tmp']:d.mkdir()
    def invoke(*cmd,expect=0):
        p=subprocess.run(cmd,cwd=repo,env=env,capture_output=True,timeout=120)
        if p.returncode!=expect:
            raise RuntimeError((cmd,p.returncode,expect,p.stdout.decode()[:600],p.stderr.decode()[:750]))
        return p.stdout
    def git(*args):return invoke('git',*args).decode().strip()
    git('init','--quiet','-b','trunk')
    for f,content in files.items():
        (repo/f).parent.mkdir(parents=True,exist_ok=True)
        (repo/f).write_text(content)
    (repo/ticket).parent.mkdir(parents=True)
    for source,name in [('src/counters/onhand.c','qty'),('src/pick/debit.c','debit')]:
        invoke('cc','-std=c17','-Wall','-Werror','-fPIC','-c',source,'-o',root/(name+'.o'))
    invoke('c++','-std=c++17','-Wall','-Werror','-fPIC','-c','src/pick/convert.cpp','-o',root/'convert.o')
    invoke('rustc','--edition=2021','--crate-type=lib','--emit=obj','-C','panic=abort','-C','relocation-model=pic',
           'src/pick/approve.rs','-o',root/'approve.o')
    invoke('c++','-shared','-Wl,-z,defs',*[root/(x+'.o') for x in ['qty','debit','convert','approve']],'-o','libpicking.so')
    symbols=invoke('nm','-D','-P','libpicking.so').decode().splitlines()
    expected_symbols = {'RequestCartons','OnHand','DispatchFullCases','TakeEaches'}
    export = {parts[0]:parts[1] for parts in map(str.split,symbols) if parts[0] in expected_symbols}
    assert export=={'RequestCartons':'T','OnHand':'D','DispatchFullCases':'T','TakeEaches':'T'}
    commits={}
    scenarios=[
        ('base','good',False,None,0),('overdraw','direct',False,'base',1),
        ('policyOnly','direct',True,'overdraw',1),('repair','good',False,'overdraw',0),
        ('aliased','escaped',False,'repair',1),('reviewOnly','good',True,'repair',3)]
    cases=[]
    for name,variant,merged,base,expected in scenarios:
        if base:
            git('checkout','-q','--detach',commits[base])
        (repo/ticket).write_text(channel(variant))
        (repo/'invaria.json').write_text(write_json(policy(merged)))
        git('add','src','invaria.json')
        git('commit','--quiet','-m',name)
        rev=git('rev-parse','HEAD')
        commits[name]=rev
        changed=git('diff','--name-only',commits[base],rev).splitlines() if base else []
        if base:assert changed==['invaria.json' if merged else ticket],changed
        final=int(invoke(sys.executable,'-I','-S','-B','-c',run_driver))
        assert final==(37 if variant=='good' else 36)
        args=['pr','--base',commits[base]] if base else ['check']
        args+=['--head',rev,'--root',repo,'--format','json']
        before=None
        for i in range(2):
            output=root/(name+'-'+str(i))
            stdout=invoke('node',cli,*args,'--out',output,expect=expected)
            hashes={p.name:sha(p.read_bytes()) for p in sorted(output.iterdir())}
            assert set(hashes)=={'model.json','manifest.json','summary.md','verdict.json','index.html','results.sarif'}
            v=json.loads((output/'verdict.json').read_bytes())
            assert v['revision']==rev and v['exit']==expected
            now={'files':hashes,'stdout':sha(stdout)}
            if before:assert before==now
            before=now
        diags=[{k:d[k] for k in ['rule','file','line','column','id']} for d in v['diagnostics']]
        row={'case':name,'commit':rev,'changed':changed,'balance':final,'exit':expected,'diagnostics':diags,
             'approval':v.get('pr',{}).get('policy',{}).get('requiresApproval',False),'sameBothRuns':now}
        if name=='base':
            route=invoke('node',cli,'route','units','RequestCartons','--model',output/'model.json').decode()
            for file in [ticket,'src/pick/approve.rs','src/pick/convert.cpp','src/pick/debit.c']:assert file in route,route
            row['route']=route
        if name=='policyOnly':
            assert v['pr']['retained']==[cases[1]['diagnostics'][0]['id']] and not v['pr']['fixed']
            row['retained']=v['pr']['retained']
        if name=='repair':
            assert [d['id'] for d in v['pr']['fixed']]==[cases[1]['diagnostics'][0]['id']]
            row['fixed']=[d['id'] for d in v['pr']['fixed']]
        actual = [(d['rule'],d['file'],d['line'],d['column']) for d in diags]
        if variant == 'direct':
            assert actual == [('OWNER_WRITE', ticket, 12, 5)], diags
        elif variant == 'escaped':
            assert actual == [('UNCERTAIN', ticket, 12, 23)], diags
        else:
            assert not actual, diags
        assert row['approval']==merged
        print('PASS',name,'49 ->',final,'exit',expected,diags,'review',row['approval'],file=sys.stderr,flush=True)
        cases.append(row)
    tools = ['cc','c++','rustc','node',sys.executable]
    versions = [invoke(cmd,'--version').decode().splitlines()[0] for cmd in tools]
    return dict(compiler=v['compiler'], engine=v['engine'], toolchains=versions,
                exports=export, initial=49, perCarton=6, cartons=2, cases=cases)

with tempfile.TemporaryDirectory(prefix='invaria-cartons-') as work:
    print(write_json(exercise(P(work))),end='')
