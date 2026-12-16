import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const check = (title, code) => test(title, {skip:python ? false : '需要 Python 3.12'}, () => {
  const result=execFileSync(python,['-I','-B','-X','utf8','-c',setup+code,root],{
    cwd:tmpdir(),encoding:'utf8',timeout:90000
  });
  assert.match(result,/VERIFIED/);
});
const setup = String.raw`
import io, json, os, re, runpy, stat, subprocess, sys, tempfile, zipfile
from html.parser import HTMLParser
from pathlib import Path, PurePosixPath
root=Path(sys.argv[1]).resolve()
release=runpy.run_path(str(root/'scripts/package-atlas.py'))
skill='skills/invaria-flow'
pack='scripts/package-atlas.py'

def cli(*args,ok=True):
    p=subprocess.run([sys.executable,'-B','-X','utf8',*args],capture_output=True,encoding='utf8',timeout=30)
    assert (p.returncode==0)==ok, (args,p.returncode,p.stdout,p.stderr)
    return p.stdout if ok else p.stderr

def unpack(raw, folder, prefix):
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        assert z.testzip() is None
        assert z.namelist()==sorted(set(z.namelist()))
        for member in z.infolist():
            path=PurePosixPath(member.filename)
            assert not path.is_absolute() and path.parts[0]==prefix
            assert not any(part.startswith('.') for part in path.parts)
            assert not set(path.parts).intersection({'node_modules','__pycache__','output','venv','dist','target'})
            assert stat.S_ISREG(member.external_attr >> 16)
            assert member.date_time==(1980,1,1,0,0,0)
            if path.suffix!='.bundle':
                assert b'\r\n' not in z.read(member)
        z.extractall(folder)
    return folder/prefix

class Offline(HTMLParser):
    def handle_starttag(self,tag,attrs):
        if tag in {'link','script','iframe','img','source'}:
            for k,v in attrs:
                if k in {'src','href'}: assert v.startswith('data:'), (tag,v)
`;

check('portable archives rebuild identically after extraction and the standalone Skill analyzes offline',String.raw`
with tempfile.TemporaryDirectory() as d:
    work=Path(d)/'移动目录 containing spaces'
    dist=work/'archives'
    cli(root/pack,'--out',dist)
    first=(dist/'Invaria-skill.zip').read_bytes()
    second=(dist/'Invaria-atlas.zip').read_bytes()
    tool=unpack(first,work,'invaria-flow')
    atlas=unpack(second,work,'Invaria-atlas')
    assert (tool/'SKILL.md').is_file() and (atlas/'README.md').is_file()
    assert 'atlas.html' in (atlas/'README.md').read_text('utf8')
    assert 'invaria-gallery/1' in (atlas/'atlas.html').read_text('utf8')
    assert '口袋图书馆' in (atlas/'examples/pocket-library/index.html').read_text('utf8')
    for html in ['atlas.html','examples/pocket-library/index.html']:
        Offline().feed((atlas/html).read_text('utf8'))
    for path in tool.rglob('*'):
        if path.is_file():
            assert path.read_bytes()==(atlas/skill/path.relative_to(tool)).read_bytes()
    for bundle in (tool,atlas):
        for path in bundle.rglob('*.md'):
            content=path.read_text('utf8')
            for link in re.findall(r'\]\(([^) ]+)\)',content):
                if '://' in link or link.startswith('#'): continue
                doc=(path.parent/link.split('#')[0].split('?')[0]).resolve()
                assert doc.is_relative_to(bundle.resolve()) and doc.exists(), (path,link)
            if bundle==atlas:
                for test in re.findall(r'\btests/[A-Za-z0-9_.-]+\.mjs\b',content):
                    assert (atlas/test).is_file(), (path,test)
    args=(tool/'scripts/analyze.py',atlas/'examples/rough-python','--engine','native')
    result=work/'local run'
    assert json.loads(cli(*args,'--out',result))['proven']==1
    assert json.loads(cli(*args,'--verify',result))['verified']
    assert json.loads((result/'analysis.json').read_bytes())['findings'][0]['value']=='REVIEW'
    # Both Git bundles and the model inputs are needed for this offline rebuild.
    cli(atlas/'scripts/build-atlas.py','--core')
    cli(atlas/'scripts/build-atlas.py','--core','--verify')
    cli(atlas/pack,'--out',dist,'--verify')
    assert (dist/'Invaria-skill.zip').read_bytes()==first
    assert (dist/'Invaria-atlas.zip').read_bytes()==second
    print('VERIFIED')
`);

check('a relocated Skill renders and verifies a large segmented report with Python alone',String.raw`
from hashlib import sha256
with tempfile.TemporaryDirectory() as d:
    work=Path(d)/'独立工具 with spaces'
    work.mkdir()
    archives=release['build'](root, skill_only=True)
    assert list(archives)==['Invaria-skill.zip']
    tool=unpack(archives['Invaria-skill.zip'],work,'invaria-flow')
    renderer=tool/'scripts/atlas_segments.py'
    loader=tool/'templates/atlas-segments.js'
    assert renderer.is_file() and loader.is_file()
    sample=work/'review'
    sample.mkdir()
    # Keep the fixture light on syntax nodes while exceeding the 8 MiB JSON threshold.
    source=''.join(f'def record_{i}():\n    return "{i}_{"x"*80000}"\n\n' for i in range(48))
    (sample/'records.py').write_text(source,encoding='utf8')
    (sample/'desk.py').write_text('from records import record_0\n\ndef lookup(): return record_0()\n',encoding='utf8')
    os.environ['PATH']=''
    args=('-E','-s','-S',tool/'scripts/analyze.py',sample,'--engine','native')
    output=work/'报告'
    cli(*args,'--out',output)
    assert json.loads(cli(*args,'--verify',output))['verified']
    manifest=json.loads((output/'manifest.json').read_bytes())
    for file in [renderer,loader]:
        assert manifest['tools'][file.name]==sha256(file.read_bytes()).hexdigest()
    report=(output/'analysis.json').read_bytes()
    assert len(report)>8*1024*1024
    page=(output/'index.html').read_bytes()
    Offline().feed(page.decode('utf8'))
    assert b'/*SEGMENT_LOADER*/' not in page
    assert runpy.run_path(str(renderer))['restore'](page)==json.loads(report)
    loader.write_bytes(loader.read_bytes()+b'\n')
    assert 'atlas-segments.js' in cli(*args,'--verify',output,ok=False)
    print('VERIFIED')
`);

check('the release allowlist excludes runtime files and rejects replaced inputs and modified ZIPs',String.raw`
with tempfile.TemporaryDirectory() as d:
    work=Path(d)
    archives=release['build'](root)
    atlas=unpack(archives['Invaria-atlas.zip'],work,'Invaria-atlas')
    for rel in ['.git/config','.env','vendor/private.bundle','examples/rough-python/local.py',
                'examples/rough-python/credentials.json',skill+'/scripts/facts_private.py',
                skill+'/scripts/__pycache__/demo.pyc',skill+'/node_modules/x/tool.mjs',
                skill+'/templates/atlas-segments.dev.js',skill+'/scripts/atlas_segments_experiment.py',
                skill+'/references/passwords.md',skill+'/venv/include/module.py','output/log.py']:
        path=atlas/rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('private',encoding='utf8')
    assert release['build'](atlas)==archives
    dist=work/'zip'
    cli(atlas/pack,'--out',dist)
    damaged=dist/'Invaria-skill.zip'
    damaged.write_bytes(b'modified')
    assert 'modified' in cli(atlas/pack,'--out',dist,'--verify',ok=False)
    assert damaged.read_bytes()==b'modified'
    sample=atlas/'examples/rough-python/policy.py'
    original=sample.read_bytes()
    sample.write_bytes(b'-----BEGIN PRIVATE KEY-----')
    assert 'Private key' in cli(atlas/pack,'--out',dist,ok=False)
    assert damaged.read_bytes()==b'modified'
    sample.write_bytes(original)
    bundle=atlas/'vendor/ticket-office.bundle'
    bundle.write_bytes(b'wrong bundle')
    assert 'Unrecognized Git bundle' in cli(atlas/pack,'--out',dist,ok=False)
    sample.unlink()
    try:
        sample.symlink_to(atlas/'.env')
    except OSError:
        pass  # Windows without permission to create symbolic links still tests a missing input.
    try:
        release['read_input'](atlas,'examples/rough-python/policy.py')
    except ValueError as e:
        assert 'linked' in str(e)
    else:
        raise AssertionError('linked or missing input accepted')
    print('VERIFIED')
`);

check('the atlas lock covers the exact release bytes before build or verification writes anything',String.raw`
with tempfile.TemporaryDirectory() as d:
    work=Path(d)
    archives=release['build'](root)
    atlas=unpack(archives['Invaria-atlas.zip'],work,'Invaria-atlas')
    files={p.relative_to(atlas).as_posix():p.read_bytes() for p in atlas.rglob('*') if p.is_file()}
    lock='model/atlas.lock.json'
    validate=release['validate_atlas_lock']
    assert validate(files) is None
    saved=json.loads(files[lock])
    assert {name for name in files if release['atlas_input'](name)}==set(saved['inputs'])

    def reject(payload, culprit):
        try:
            validate(payload)
        except ValueError as error:
            assert culprit in str(error), error
        else:
            raise AssertionError('accepted a stale release '+culprit)

    def encode(record):
        return (json.dumps(record,sort_keys=True,indent=2,ensure_ascii=False)+'\n').encode()

    for name in (lock,'atlas.html','scripts/build-atlas.py',skill+'/scripts/facts_graphene.py',
                 skill+'/templates/atlas-segments.js','examples/rough-graphql/roastery/desk/catalog.py',
                 'examples/rough-go/go.mod','examples/pocket-library/borrow.flow.json'):
        reject({k:v for k,v in files.items() if k!=name},name)
        reject({**files,name:files[name]+b'\n'},name)
    additional='examples/rough-python/nested/new.py'
    reject({**files,additional:b''},additional)
    reject({**files,lock:b'not json'},lock)
    missing='examples/rough-service/charges/api.ts'
    del saved['inputs'][missing]
    unrecorded={**files,lock:encode(saved)}
    reject(unrecorded,missing)
    del unrecorded[missing]
    reject(unrecorded,missing)
    saved=json.loads(files[lock])
    saved['inputs']['missing.py']='0'*64
    reject({**files,lock:encode(saved)},'missing.py')

    # A checkout validator in the input must never run. Only the release tool is trusted.
    marker=work/'executed'
    (atlas/'scripts/atlas-lock.py').write_bytes(
        ('from pathlib import Path\nPath('+repr(str(marker))+').touch()\n').encode())
    dist=work/'release'
    cli(atlas/pack,'--out',dist)
    assert not marker.exists()
    prior={p.name:p.read_bytes() for p in dist.iterdir()}
    for name in ('atlas.html',skill+'/scripts/analyze.py','examples/rough-python/policy.py'):
        path=atlas/name
        path.write_bytes(files[name]+b'\n')
        for flags in [(),('--verify',)]:
            assert name in cli(atlas/pack,'--out',dist,*flags,ok=False)
            assert prior=={p.name:p.read_bytes() for p in dist.iterdir()}
        assert name in cli(atlas/pack,'--out',work/'absent',ok=False)
        assert not (work/'absent').exists()
        path.write_bytes(files[name])
    (atlas/lock).unlink()
    (atlas/'atlas.html').unlink()
    cli(atlas/pack,'--skill-only','--out',dist,'--verify')
    assert not marker.exists()
    print('VERIFIED')
`);

check('legacy demo packaging includes the lightweight inputs and nested parser assets',String.raw`
legacy=runpy.run_path(str(root/'scripts/distribute.py'))
files={path.relative_to(root).as_posix() for path in legacy['demo_files'](root)}
required=set(release['PROJECT_FILES']) | {skill+'/'+name for name in release['SKILL_FILES']}
assert required <= files, sorted(required-files)
assert {'index.html','vendor/orbit-shop.bundle','vendor/saleor-demo.sqlite'} <= files
assert not any(set(PurePosixPath(p).parts).intersection({'node_modules','__pycache__','output','.git'}) for p in files)
snapshot=legacy['project_snapshot'](root)
assert set(snapshot)==files
assert all(raw==(root/name).read_bytes() for name,raw in snapshot.items())
with tempfile.TemporaryDirectory() as d:
    work=Path(d).resolve()
    for name,raw in snapshot.items():
        dest=work/name
        dest.parent.mkdir(parents=True,exist_ok=True)
        dest.write_bytes(raw)
    assert legacy['project_snapshot'](work)==snapshot
    (work/pack).write_bytes(b'raise RuntimeError("executed untrusted package code")')
    name=skill+'/scripts/facts_graphene.py'
    (work/name).write_bytes(snapshot[name]+b'\n')
    try:
        legacy['project_snapshot'](work)
    except ValueError as error:
        assert name in str(error),error
    else:
        raise AssertionError('legacy demo accepted modified analyzer')
print('VERIFIED')
`);

check('Git source verification ignores inherited repository settings and cannot follow project-local commands',String.raw`
with tempfile.TemporaryDirectory() as d:
    work=Path(d)
    repo=work/'offline'
    env={k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_CONFIG_GLOBAL=os.devnull,GIT_CONFIG_NOSYSTEM='1',GIT_ALLOW_PROTOCOL='file')
    subprocess.run(['git','-c','core.hooksPath='+os.devnull,'clone','--quiet','--no-checkout',
                    str(root/'vendor/ticket-office.bundle'),str(repo)],env=env,check=True,timeout=20)
    os.environ.update(GIT_DIR=str(work/'wrong-repo'),GIT_INDEX_FILE=str(work/'wrong-index'),
                      GIT_CONFIG_COUNT='1', GIT_CONFIG_KEY_0='core.hooksPath',
                      GIT_CONFIG_VALUE_0=str(work/'not-used'))
    sys.path.insert(0,str(root/skill/'scripts'))
    from source_snapshot import git, git_args
    from check_graph import read_references
    options=git_args(repo,'rev-parse','HEAD')
    assert options['cwd']==(root/skill/'scripts')
    assert options['env']['GIT_ALLOW_PROTOCOL']==''
    assert options['env']['GIT_NO_LAZY_FETCH']=='1'
    assert 'GIT_DIR' not in options['env'] and 'GIT_CONFIG_COUNT' not in options['env']
    head=git(repo,'rev-parse','HEAD').decode().strip()
    legacy=runpy.run_path(str(root/'scripts/distribute.py'))
    index=work/'isolated-index'
    legacy['git'](repo,'read-tree',head,index=index)
    assert index.is_file() and not (repo/'.git/index').exists()
    assert legacy['git'](repo,'rev-parse','HEAD').decode().strip()==head
    file=next(p for p in git(repo,'ls-tree','--name-only','-r','HEAD').decode().splitlines() if p.endswith('.py'))
    source=git(repo,'cat-file','blob',head+':'+file)
    (repo/file).parent.mkdir(exist_ok=True,parents=True)
    (repo/file).write_bytes(source)
    assert read_references(repo,[dict(file=file,line=1)],head,None)=='git'
    assert not (work/'wrong-index').exists()
    print('VERIFIED')
`);
