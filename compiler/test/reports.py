"""Audit the acceptance run. --record updates tracked examples only after verification."""
from collections import Counter
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from release import ROOT,digest,REPORT_FILES,PACKAGE,verified_routes,verify_measurements,check_showcase,check_database_reports

out=ROOT/'output'
dest=ROOT/'docs/gate/evidence'
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--record',action='store_true')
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
    if target in records or not path.is_file():
        raise ValueError(str(path))
    records[target]=path


totals=Counter()
matrix={}
good={}
cli=0
for folder,name in [('accept','report'),('polyglot','multi-report'),('polyglot/mixed','mixed-report'),
                    ('extended','extended-report'),('extended/warehouse','warehouse-report'),('boundary','boundary-report')]:
    base=out/folder
    add(base/'report.json',name+'.json')
    report=read(base/'report.json')
    cases=report.get('languages',{('market' if folder=='accept' else base.name):report})
    for key,r in cases.items():
        assert r['isolated'],key
        path=base/key if 'languages' in report else base
        bundle=path/(key+'.bundle')
        add(bundle)
        cli+=len(r['results'])
        statuses={}
        for row in r['results']:
            if 'model.json' not in row or row['name']=='map':
                continue
            statuses[row['name']]=verify(path/row['name'],row)
            if row['name']=='good':
                good[key]=row['model.json']
        totals.update(statuses.values())
        matrix[key]={'bundleSha256':digest(bundle),'statuses':statuses}
        for txt in verified_routes(key,path,r):
            if key in ('market','mixed','warehouse','hybrid','bridge','interop','sqlite','django','cgo','native','dispatch','sqlalchemy','jdbc'):
                add(txt,('' if key=='market' else key+'-')+txt.name)
assert (len(matrix),sum(totals.values()),cli)==(29,195,284),(len(matrix),totals,cli)
views='hybrid hidden scope huge policy branches sqlite changeset corrected'.split()
for folder in views:
    verify(out/'prod/views'/folder)
extra=len(views)
browser_checks=0
for folder,name,shots in [
        ('accept','browser','map source pr policy mobile'),
        ('polyglot','multi-browser','python-pr mixed-map mixed-source mixed-pr'),
        ('extended','extended-browser','interop-map interop-abi bridge-abi hybrid-abi cgo-abi bridge-pr cgo-pr interop-pr warehouse-map'),
        ('prod/views','production-browser','hybrid-path hybrid-pr scope path-mobile sqlite-write branches branches-mobile'),
        ('boundary','boundary-browser','native-map native-path native-pr native-mobile native-policy dispatch-path dispatch-pr dispatch-options orm-path orm-pr jdbc-path jdbc-pr'),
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
           mcpSamplePins=samples,
           renderedViews=sum(totals.values()),statuses=dict(totals),browserChecks=browser_checks,
           showcaseSha256=html,additionalReports=extra,verifiedReportFiles=6*(sum(totals.values())+extra),
           sarifValidated=sum(totals.values())+extra if schema else 0,sarifSchemaSha256=schema)
print(json.dumps(audit,indent=2))
if options.record:
    dest.mkdir(parents=True,exist_ok=True)
    for name,f in sorted(records.items()):
        shutil.copyfile(f,dest/name)
    (dest/'run.json').write_text(json.dumps(dict(**audit,projects=matrix),indent=2)+'\n')
