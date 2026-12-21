"""Exercise the actual snapshot limit with a synthetic TypeScript fan-in on Linux."""
import json
import os
from pathlib import Path
import resource
import shutil
import subprocess
import tempfile
import time

root = Path(__file__).resolve().parents[2]
out = root / 'output/prod'
out.mkdir(exist_ok=True,parents=True)
report = {'sample':'synthetic TypeScript fan-in at snapshot file limit','commands':{}}


def run(cwd, *args, status=0):
    p=subprocess.run(args, cwd=cwd, env=env, capture_output=True, timeout=240)
    if p.returncode!=status:
        raise RuntimeError((args,p.returncode,p.stderr[-512:],p.stdout[-512:]))
    return (p.stderr if status==2 else p.stdout).decode().strip()


with tempfile.TemporaryDirectory(prefix='invaria-capacity-') as temp:
    folder=Path(temp)
    env=dict(os.environ,GIT_CONFIG_GLOBAL='/dev/null',GIT_CONFIG_NOSYSTEM='1',GIT_AUTHOR_DATE='2026-01-01T00:00:00Z',
             GIT_COMMITTER_DATE='2026-01-01T00:00:00Z',HOME=temp)
    repo=folder/'repo'
    shutil.copytree(root/'examples/polyglot/typescript',repo)
    report['node']=run(root,'node','-v')
    limit=int(run(root,'node','--input-type=module','-e',
                  "import {limits} from './compiler/snapshot.mjs'; console.log(limits.files)"))
    original=sum(f.is_file() for f in repo.rglob('*'))
    count=limit-original
    assert count>9000
    for i in range(count):
        target=repo/'src/orders'/f'branch{i:05d}.ts'
        target.write_text("import { Reserve } from '../inventory/api.ts'\n"
                          f"export function Request{i}() {{ return Reserve('tea',1) }}\n")
    selected=target.relative_to(repo).as_posix()
    report.update(snapshotFiles=limit,sourceFiles=sum(f.is_file() for f in (repo/'src').rglob('*')),
                  generatedCallers=count,selected=selected)
    def git(*args):
        return run(repo,'git',*args)
    git('init','-q','-b','main','--object-format=sha1')
    git('config','user.name','Invaria')
    git('config','user.email','test@example.invalid')
    git('config','gc.auto','0')

    def commit(name):
        git('add','.')
        git('commit','-qm',name)
        git('tag',name)

    def cli(name,*args,status=0,text=False):
        before=time.monotonic()
        result=run(root,'node','compiler/cli.mjs',*args,status=status)
        row={'ms':round((time.monotonic()-before)*1000),'exit':status}
        report['commands'][name]=row
        print(name,row,flush=True)
        return result if text else json.loads(result)

    commit('good')
    good,bad=folder/'good',folder/'pr'
    v=cli('check','check','--root',repo,'--head','good','--out',good)
    assert v['counts']['files']==report['sourceFiles'] and not v['diagnostics']
    report['counts']=v['counts']
    receipt=cli('verify','verify',good)
    report['modelSha256']=receipt['sha256']['model.json']
    report['modelBytes']=(good/'model.json').stat().st_size
    report['mapBytes']=(good/'index.html').stat().st_size
    snippet=cli('route','route','stock','Reserve','--model',good/'model.json','--caller',selected,text=True)
    assert f'CALL {selected}:2' in snippet and 'WRITE via Reserve → Hold' in snippet
    (folder/'route.txt').write_text(snippet+'\n')
    offset=count-4
    impact=cli('impact','impact','stock','--model',good/'model.json','--depth','4','--offset',str(offset),'--limit','20')
    assert not impact.get('next') and any(s['from'].startswith(selected+'#') for s in impact['rows']),impact
    report['upstreamSymbols']=impact['total']
    target.write_text("import { Stock } from '../ledger/data.ts'\n"+target.read_text().replace('return Reserve','Stock.clear(); return Reserve'))
    commit('bad')
    pr=cli('pr','pr','--root',repo,'--base','good','--head','bad','--out',bad,status=1)
    assert [(d['rule'],d['file'],d['line']) for d in pr['diagnostics']]==[('OWNER_WRITE',selected,3)]
    report['diagnostic']=pr['diagnostics'][0]
    assert cli('verifyPr','verify',bad,status=1)['status']=='blocked'
    (repo/'src/orders/oneMore.ts').write_text('export const oneMore=1')
    commit('large')
    for key,args in [('overLimitDisk',()),('overLimitGit',('--head','large'))]:
        error=cli(key,'check','--root',repo,*args,'--out',folder/'forbidden',status=2)
        assert '10,000' in error['message'] and not (folder/'forbidden').exists(),error
    report['maxCliRSSKiB']=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    result=run(root,'node','compiler/test/capacity-browser.mjs',folder)
    report.update(json.loads(result.splitlines()[-1]))
    print(*result.splitlines()[:-1],sep='\n')
    assert report['observedCallers']==count+1
    assert report['routeFiles']==2 and report['routeTokens']<200
    print('PASS', report['sourceFiles'], 'sources, exact last caller and write, Git and disk overflow blocked, no truncation')
    (out/'capacity.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
