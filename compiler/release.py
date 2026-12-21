"""Build the private CLI and reproducible offline archives from a trusted tree only.

No package scripts or downloads. The full edition uses an isolated cache
populated only from verified archives. Its inputs include the acceptance run
and the HTML verified in Chromium. A CLI-only build can use a warm npm cache.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'compiler'))
from assets import inputs, npm_locks, npm_packs, sources

PACKAGE = json.loads((ROOT/'package.json').read_text())
VERSION = PACKAGE['version']
REPORT_FILES = ['index.html','model.json','verdict.json','manifest.json','summary.md','results.sarif']
PY = ['facts_python','facts_dispatch','facts_python_flow','facts_python_outcomes','facts_python_routes']


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def put(src, dest):
    if src.is_symlink():
        raise ValueError('Refusing symlink '+str(src))
    if src.is_dir():
        for f in sorted(src.iterdir()):
            if f.name not in ('.git','__pycache__','.invaria','.DS_Store','node_modules') and f.suffix!='.pyc':
                put(f, dest/f.name)
    elif src.is_file():
        dest.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(src,dest)
        if src.name in ('cli.mjs','gate.sh','workflow.sh','distribution.sh'):
            dest.chmod(0o755)
    else:
        raise ValueError('Expected a regular file '+str(src))


def copy_set(dest, entries):
    for rel in entries:
        put(ROOT/rel, dest/rel)


def js(dest, *args):
    subprocess.run(['npm',*args,'--offline','--ignore-scripts','--no-audit','--no-fund'],
                   cwd=dest,check=True,timeout=180)


def runtime(dest):
    copy_set(dest,['vendor/icons.json','vendor/LUCIDE-LICENSE','examples/polyglot','examples/boundaries','package-lock.json','package.json']+
             ['skills/invaria-flow/scripts/'+name+'.py' for name in PY])


def cli(stage):
    runtime(stage)
    copy_set(stage,['compiler/adapters','compiler/web','compiler/setup.py']+
             ['compiler/'+f.name for f in sorted((ROOT/'compiler').glob('*.mjs'))])
    js(stage,'ci','--omit=dev')
    # npm pack includes only the production dependency closure. No npm hooks,
    # UI prototype, tests, candidate models, analyzer caches or mutable index.
    p = {key: PACKAGE[key] for key in ('version','private','description','type','bin','engines','dependencies')}
    p.update(name='invaria',bundleDependencies=sorted(PACKAGE['dependencies']))
    (stage/'package.json').write_text(json.dumps(p,ensure_ascii=False,indent=2)+'\n')
    put(ROOT/'docs/gate/cli.md',stage/'README.md')
    js(stage,'pack','--silent')
    return stage/('invaria-'+VERSION+'.tgz')


def vendor(dest,assets):
    for name,lock in sources().items():
        for src in inputs(assets/name,lock):
            put(src,dest/'vendor'/name/src.name)
    for name,locks in npm_locks().items():
        for src in npm_packs(assets/name,locks):
            put(src,dest/'vendor'/name/src.name)


def bootstrap(stage,assets,only):
    # An offline edition must rebuild even with an empty npm cache.
    # Source-only CLI builds may use the trusted builder's warmed cache.
    if only and not (assets/'npm').is_dir():
        return
    files=[]
    for name,locks in npm_locks().items():
        if not only or name=='npm':
            files.extend(npm_packs(assets/name,locks))
    os.environ.update(npm_config_cache=str((stage/'empty-cache').resolve()),npm_config_offline='true')
    js(stage,'cache','add',*map(str,files))


def outputs():
    for folder,name in [('accept','report'),('polyglot','multi-report'),('polyglot/mixed','mixed-report'),
                        ('extended','extended-report'),('extended/warehouse','warehouse-report'),('boundary','boundary-report')]:
        base=ROOT/'output'/folder
        stamp=ROOT/'docs/gate/evidence'/(name+'.json')
        if digest(base/'report.json')!=digest(stamp):
            raise ValueError('Stale evidence '+str(stamp))
        report=json.loads(stamp.read_text())
        cases=report.get('languages',{('market' if folder=='accept' else base.name):report})
        for key,r in cases.items():
            path=base/key if 'languages' in report else base
            yield key,path,r


def verified_routes(project, folder, report):
    """Only include text emitted by a recorded route, never scratch files."""
    names={route:route for route in report.get('routes',{'route':{}})}
    if project=='market':
        names.update(release='release',repair='route-blocked')
    expected={row['name']:row['stdout'] for row in report['results']}
    for name,key in sorted(names.items()):
        if not re.fullmatch('[a-zA-Z][a-zA-Z0-9_-]*',name):
            raise ValueError('Invalid route file name')
        file=folder/(name+'.txt')
        if file.is_symlink() or digest(file)!=expected[key]:
            raise ValueError('Unverified navigation output '+str(file))
        yield file


def verify_measurements(path, models):
    """A token count is only evidence for the actual input that produced it."""
    measured=json.loads(path.read_bytes())
    samples=measured.get('samples',{})
    required={'warehouse','market','hybrid','cgo','sqlite','typescript','native','dispatch','sqlalchemy','jdbc'}
    if measured.get('encoding')!='o200k_base' or set(samples)!=required:
        raise ValueError('Incomplete MCP evidence. Run npm run test:mcp:tokens.')
    for name,row in samples.items():
        if row.get('modelSha256')!=models.get(name) or not models.get(name):
            raise ValueError('Stale MCP evidence for '+name+'. Run npm run test:mcp:tokens.')
        for mode in ('default','compact'):
            profile=row[mode]
            catalog=profile.get('catalog',measured[mode])
            for metrics in [profile,*profile.get('variants',{}).values()]:
                for query in ('locations','route'):
                    cost=metrics[query]
                    total=catalog['tools']+catalog['instructions']+cost['request']+cost['response']
                    if cost['firstKnownRequest']!=total:
                        raise ValueError('Inconsistent MCP cost for '+name)
    return len(samples)


def warehouse_copy(folder, dest):
    # A developer's output directory can contain scratch data. Only distribute
    # files from the source manifest and validate their snapshot using the CLI.
    model=folder/'good/model.json'
    files=json.loads(model.read_bytes())['sources']
    for name in ['invaria.json','guide.json',*files]:
        if name not in ('invaria.json','guide.json') and (
                not name.startswith('src/') or '..' in name.split('/') or '\\' in name):
            raise ValueError('Invalid fixture source path')
        file=folder/'repo'/name
        if not file.is_file():
            raise ValueError('Missing fixture file '+name)
        put(file,dest/name)
    check=subprocess.run(['node',ROOT/'compiler/cli.mjs','route','bulk','ReserveBulk',
                          '--root',dest,'--model',model],stdout=subprocess.PIPE,timeout=60,check=True)
    if check.stdout!=(folder/'bulk.txt').read_bytes():
        raise ValueError('Warehouse route is stale')


def check_showcase():
    subprocess.run(['node', ROOT/'compiler/test/showcase.mjs', '--check'],
                   check=True,timeout=180,stdout=subprocess.PIPE)


def check_database_reports():
    subprocess.run(['node', ROOT/'compiler/test/database-reports.mjs', '--verify'],
                   check=True, timeout=60, stdout=subprocess.PIPE)


def reports(dest):
    check_showcase()
    check_database_reports()
    count=total=0
    good={}
    for name,folder,report in outputs():
        count+=1
        for row in report['results']:
            if 'model.json' not in row or row['name']=='map':
                continue
            if row['name']=='good':
                good[name]=row['model.json']
            for f in REPORT_FILES:
                src=folder/row['name']/f
                if digest(src)!=row[f]:
                    raise ValueError('Unverified report '+str(src))
                put(src,dest/'reports'/name/row['name']/f)
            total+=1
        for file in verified_routes(name,folder,report):
            put(file,dest/'reports'/name/file.name)
    if (count,total)!=(29,195):
        raise ValueError(f'Unexpected acceptance set {count}/{total}')
    verify_measurements(dest/'docs/gate/evidence/mcp-tokens.json',good)
    warehouse_copy(ROOT/'output/extended/warehouse',dest/'reports/warehouse/repo')
    html=ROOT/'output/Invaria-16.html'
    if digest(html)!=json.loads((ROOT/'output/showcase-browser.json').read_text())['sha256']:
        raise ValueError('Run the end-to-end browser checks before distribution')
    put(html,dest/html.name)


def full(dest,assets,tarball):
    runtime(dest)
    copy_set(dest,['compiler','docs/gate','examples/market','.github/workflows/invaria.yml',
                   '.gitattributes','.gitignore','integrations/mcp','integrations/verifier'])
    p=PACKAGE.copy()
    keys=list(p['scripts'])
    p['scripts']={k:p['scripts'][k] for k in keys[keys.index('invaria'):]}
    p['scripts']['test']='npm run test:gate'
    (dest/'package.json').write_text(json.dumps(p,ensure_ascii=False,indent=2)+'\n')
    js(dest,'ci')
    js(dest/'integrations/mcp','ci')
    vendor(dest,assets)
    reports(dest)
    put(tarball,dest/tarball.name)
    # Keep links relative to docs/gate in source. Make paths to generated HTML
    # clickable only in the distribution where these files exist.
    guide=(ROOT/'docs/gate/offline.md').read_text()
    def rebase(link):
        href=link.group(1)
        if '://' in href or href.startswith('#'):
            return link.group()
        # A Markdown section fragment is not part of a filesystem path.
        file,marker,section=href.partition('#')
        path=(dest/'docs/gate'/file).resolve().relative_to(dest.resolve())
        if not (dest/path).is_file():
            raise ValueError('Broken release link '+href)
        return ']('+path.as_posix()+marker+section+')'
    guide=re.sub(r'\]\(([^ )]+)\)',rebase,guide)
    def linked(match):
        name=match.group(1)
        if not (dest/name).is_file():
            raise ValueError('Missing HTML '+name)
        return '['+name+']('+name+')'
    guide=re.sub(r'`([A-Za-z0-9./_-]+\.html)`',linked,guide)
    (dest/'README.md').write_text(guide)


def reader(dest,dist):
    for f in ('cli','query','search','text-index','graph','dependencies','contracts','snapshot','route','verdict'):
        put(ROOT/'compiler'/(f+'.mjs'),dest/(f+'.mjs'))
    for name in ('warehouse','interop','bridge','hybrid','django','sqlite','cgo','native','dispatch','sqlalchemy','jdbc'):
        for state in ('good','pr'):
            base=name+('-pr' if state=='pr' else '')
            base={'warehouse':'model','warehouse-pr':'pr','interop-pr':'bypass'}.get(base,base)
            put(dist/'reports'/name/state/'model.json',dest/(base+'.json'))
        if name in ('native','dispatch','sqlalchemy','jdbc'):
            put(dist/'reports'/name/'unknown/model.json',dest/(name+'-unknown.json'))
    put(ROOT/'docs/gate/reader.md',dest/'README.md')


def pack(folder):
    archive=folder.parent/(folder.name+'.zip')
    def store(file,data,mode=0o644):
        info=zipfile.ZipInfo(folder.name+'/'+file,(2026,1,1,0,0,0))
        info.create_system=3
        info.external_attr=(stat.S_IFREG|mode)<<16
        z.writestr(info,data,compress_type=zipfile.ZIP_DEFLATED,compresslevel=6)
    checks=[]
    with zipfile.ZipFile(archive,'w') as z:
        for f in sorted(folder.rglob('*')):
            if f.is_symlink():
                if f.parent.name!='.bin':
                    raise ValueError('Unexpected release symlink '+str(f))
                continue
            if not f.is_file():
                continue
            name=f.relative_to(folder).as_posix()
            data=f.read_bytes()
            checks.append(hashlib.sha256(data).hexdigest()+'  '+name+'\n')
            store(name,data,0o755 if f.name in ('gate.sh','cli.mjs','workflow.sh','distribution.sh') else 0o644)
        store('SHA256SUMS',''.join(checks).encode())
    return archive


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--assets',type=Path,default=ROOT/'vendor' if (ROOT/'vendor/wheels').is_dir() else ROOT/'.invaria/assets')
    parser.add_argument('--out',type=Path,default=ROOT/'output')
    parser.add_argument('--cli-only',action='store_true')
    args=parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='package-',dir=args.out) as tmp:
        stage=Path(tmp)
        args.assets=args.assets.resolve()
        bootstrap(stage,args.assets,args.cli_only)
        tgz=cli(stage/'cli')
        artifacts=[tgz]
        if not args.cli_only:
            dist=stage/'Invaria'
            full(dist,args.assets,tgz)
            mini=stage/'Invaria-16-reader'
            reader(mini,dist)
            artifacts.extend([pack(mini),pack(dist).rename(stage/'Invaria-16.zip'),dist/'Invaria-16.html'])
        checks=[]
        for artifact in artifacts:
            line=digest(artifact)+'  '+artifact.name+'\n'
            checks.append(line)
            checksum=stage/(artifact.name+'.sha256')
            checksum.write_text(line)
            print(artifact.stat().st_size,line.strip())
            for f in (artifact,checksum):
                os.replace(f,args.out/f.name)
        if not args.cli_only:
            index=stage/'Invaria-16.sha256'
            index.write_text(''.join(checks))
            os.replace(index,args.out/index.name)


if __name__=='__main__':
    main()
