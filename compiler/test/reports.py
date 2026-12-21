"""Audit the acceptance run. --record updates tracked examples only after verification."""
from collections import Counter
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from release import (ROOT,digest,REPORT_FILES,PACKAGE,HISTORIES,outputs,verified_routes,
                     verify_measurements,check_showcase,check_database_reports,check_evaluation)

sys.path.insert(0, str(Path(__file__).resolve().parent))
from git_history import audit as audit_history

if not __debug__:
    raise RuntimeError('Report checks require Python assertions')

out=ROOT/'output'
dest=ROOT/'docs/gate/evidence'
parser=argparse.ArgumentParser(description=__doc__)
mode=parser.add_mutually_exclusive_group()
mode.add_argument('--record',action='store_true')
mode.add_argument('--reviewed',action='store_true',help='Require byte-identical reviewed archives and report inventory')
parser.add_argument('--sarif-schema',type=Path,help='OASIS SARIF 2.1.0 schema, requires jsonschema')
options=parser.parse_args()
schema=None
if options.sarif_schema:
    import jsonschema
    schema=digest(options.sarif_schema)
    if schema!='c3b4bb2d6093897483348925aaa73af03b3e3f4bd4ca38cef26dcb4212a2682e':
        raise ValueError('Unknown SARIF schema')
    validator=jsonschema.Draft4Validator(json.loads(options.sarif_schema.read_bytes()))


def read(path):
    return json.loads(path.read_bytes())


def verify(folder, expected=None):
    manifest=read(folder/'manifest.json')
    checks={f:digest(folder/f) for f in REPORT_FILES}
    if expected:
        assert all(expected[f]==checks[f] for f in REPORT_FILES),folder
        assert expected['stdout']==checks['verdict.json'],folder
        assert expected['exit']==manifest['exit'],folder
    del checks['manifest.json']
    assert manifest['sha256']==checks,folder
    verdict=read(folder/'verdict.json')
    model=read(folder/'model.json')
    assert verdict['compiler']==model['compiler']==PACKAGE['version']
    assert verdict['digest']==manifest['digest']==model['digest'],folder
    assert verdict['status']==manifest['status'],folder
    assert verdict['diagnostics']==model['diagnostics'],folder
    sarif=read(folder/'results.sarif')
    assert sarif['version']=='2.1.0'
    if schema:
        validator.validate(sarif)
    return manifest['status']


records={}
def add(path,name=None):
    target=name or path.name
    if (target in records and records[target]!=path) or not path.is_file() or path.is_symlink():
        raise ValueError(str(path))
    records[target]=path


history=Counter()
totals=Counter()
matrix={}
good={}
cli=0
for key,path,r,states in outputs(add):
    assert key not in matrix and r['isolated'],key
    bundle=path/HISTORIES.get(key,{}).get('bundle',key+'.bundle')
    cli+=len(r['results'])
    statuses={}
    scenarios={}
    for row in r['results']:
        if 'model.json' not in row or row['name']=='map':
            continue
        name=states.get(row['name'],row['name'])
        assert name not in statuses,(key,name)
        scenarios[name]=path/row['name']
        statuses[name]=verify(path/row['name'],row)
        if name=='good':
            good[key]=row['model.json']
    audit_history(key,HISTORIES.get(key),bundle,scenarios,history)
    totals.update(statuses.values())
    matrix[key]={'bundleSha256':digest(bundle),'statuses':statuses}
    for txt in verified_routes(key,path,r):
        if key in HISTORIES:
            add(txt,('contracts-' if not HISTORIES[key].get('key') else key+'-')+txt.name)
        elif key in ('market','mixed','warehouse','hybrid','bridge','interop','sqlite','django','cgo','native','dispatch','sqlalchemy','jdbc'):
            add(txt,('' if key=='market' else key+'-')+txt.name)
assert (history['histories'],history['models'])==(len(matrix),sum(totals.values()))
assert (len(matrix),sum(totals.values()),cli)==(34,220,319),(len(matrix),totals,cli)
add(out/'focused/reflect-runtime.json','focused-reflect-runtime.json')
evaluation=check_evaluation()
assert evaluation['release']==PACKAGE['version']
assert digest(out/'eval/index.html')==read(out/'eval/browser.json')['sha256']
views='hybrid hidden scope huge policy branches sqlite changeset corrected'.split()
for folder in views:
    verify(out/'prod/views'/folder)
extra=len(views)
browser_checks=0
for folder,name,shots in [
        ('accept','browser','map source pr policy policy-effects policy-effects-mobile mobile'),
        ('polyglot','multi-browser','python-pr mixed-map mixed-source mixed-pr'),
        ('extended','extended-browser','interop-map interop-abi bridge-abi hybrid-abi cgo-abi bridge-pr cgo-pr interop-pr warehouse-map'),
        ('prod/views','production-browser','hybrid-path hybrid-pr scope path-mobile sqlite-write branches branches-mobile'),
        ('boundary','boundary-browser','native-map native-path native-pr native-mobile native-policy dispatch-path dispatch-pr dispatch-options orm-path orm-pr jdbc-path jdbc-pr'),
        ('focused','focused-browser','cpp-review knex-review reflect-review'),
        ('contracts','contracts-browser','contract-map contract-mobile contract-order_read contract-signature contract-retry contract-helper contract-pending contract-relaxed contract-fast'),
        ('eval','eval-browser','eval eval-mobile eval-jvm eval-program eval-javascript eval-typescript eval-csharp eval-python eval-cpp eval-drizzle eval-go eval-database eval-database-mobile'),
        ('','showcase-browser','showcase showcase-route showcase-pr showcase-mobile showcase-locations')]:
    path=out/folder
    log=path/('browser.json' if folder else 'showcase-browser.json')
    report=read(log)
    assert report['offline'] and report['checks'] and not report.get('errors'),log
    browser_checks+=len(report['checks'])
    add(log,name+'.json')
    for f in shots.split():
        add(path/(f+'.png'))
add(out/'prod/views/scale.json')
add(out/'prod/views/scale-route.txt')
html=digest(out/'Invaria-16.html')
assert html==read(out/'showcase-browser.json')['sha256']
check_showcase()
check_database_reports()
# Only a maintenance run replaces the reviewed measurements. A clean
# consumer can validate the checked-in pins without installing the MCP SDK.
measurement=(out/'prod' if options.record else dest)/'mcp-tokens.json'
samples=verify_measurements(measurement,good)
if options.record:
    add(measurement)
audit=dict(compiler=PACKAGE['version'],repositories=len(matrix),isolatedCliPairs=cli,
           history=dict(sorted(history.items())),mcpSamplePins=samples,evalCases=evaluation['passed'],evalSha256=evaluation['sha256'],
           evalPageSha256=digest(out/'eval/index.html'),
           renderedViews=sum(totals.values()),statuses=dict(totals),browserChecks=browser_checks,
           showcaseSha256=html,additionalReports=extra,verifiedReportFiles=6*(sum(totals.values())+extra),
           sarifValidated=sum(totals.values())+extra if schema else 0,sarifSchemaSha256=schema)
if options.reviewed:
    subprocess.run(['node','compiler/test/eval-docs.mjs'],cwd=ROOT,check=True,timeout=30)
    stored=read(dest/'run.json')
    for key,value in dict(**audit,projects=matrix).items():
        if key in ('sarifValidated','sarifSchemaSha256') and not schema:
            continue
        if stored.get(key)!=value:
            raise ValueError('Stale acceptance inventory '+key)
    for name,f in records.items():
        # Screenshots and browser versions depend on the machine. Check the
        # actual page hashes and successful browser probes above instead.
        if name.endswith(('.png','browser.json')):
            continue
        if digest(f)!=digest(dest/name):
            raise ValueError('Stale record '+name)
print(json.dumps(audit,indent=2))
if options.record:
    dest.mkdir(parents=True,exist_ok=True)
    for name,f in sorted(records.items()):
        shutil.copyfile(f,dest/name)
    (dest/'run.json').write_text(json.dumps(dict(**audit,projects=matrix),indent=2)+'\n')
