"""Convert a parser graph into per-file, framework-independent IR."""
from collections import defaultdict


def site(row):
    return {key: row[key] for key in ('file','line','column','end') if key in row}


def parse(data, profile):
    if profile == 'clang':
        from clang_facts import extract
        graph = extract(data)
    else:
        from syntax import extract
        graph = extract(profile, data['files'], data['options'])
    by_file = {f: dict(engine=graph['engine'], symbols=[], imports=[], calls=[], accesses=[], references=[],
                       anchors=[], exports={}, dependencies=[], providers=[], consumers=[], uncertainties=[],
                       skipped=[], parseErrors=[]) for f in graph['files']}
    for file, scopes in graph['scopes'].items():
        if scopes:
            by_file[file]['syntax'] = {'scopes': scopes}
    for field in ('flow', 'guards', 'actuals'):
        for row in graph.get(field, ()):
            by_file[row['file']]['syntax'].setdefault(field, []).append(row)
    for owner, targets in graph['dependencies'].items():
        syntax = by_file[owner.split('#',1)[0]].get('syntax')
        if syntax and owner in syntax['scopes']:
            syntax.setdefault('dependencies', {})[owner] = sorted(targets)
    symbols = {s['id']:s for s in graph['symbols']}
    positions = {(s['file'],s['line'],s['column']):s for s in graph['symbols']}
    scopes = defaultdict(list)
    for s in graph['symbols']:
        if s['kind'] == 'function':
            scopes[s['file']].append(s)

    def enclosing(row):
        if row.get('from'):
            return row['from']
        choices = [s for s in scopes[row['file']] if s['line'] <= row['line'] <= s['end']
                   and (s['line'] < row['line'] or s['column'] <= row['column'])]
        if not choices:
            return row['file'] + '#<module>'
        return min(choices,key=lambda s:(s['end']-s['line'],-s['line'],-s['column']))['id']

    def issue(row, kind, summary, target=None):
        proof = row.get('proof',{})
        evidence = {k:site(proof[k]) for k in ('origin','spelling') if k in proof}
        if 'dispatchWindows' in proof:
            evidence['dispatchWindows'] = proof['dispatchWindows']
        if proof.get('dispatchBlocked'):
            evidence['dispatchBlocked'] = True
        if 'expansionDigest' in proof:
            evidence['expansionDigest'] = proof['expansionDigest']
        candidates, targets = [], []
        for c in proof.get('candidates',[]):
            sym = positions.get((c['file'],c['line'],c['column']))
            if sym:
                targets.append(sym['id'])
            if len(candidates)<16:
                candidates.append({**c,**({'symbolId':sym['id']} if sym else {})})
        evidence.update(candidates=candidates,candidateSetClosed=False)
        subject = dict(kind='call',effectBound='may-call')
        if len(targets)>16:
            subject['possibleTargets'] = list(dict.fromkeys(targets))
        if target:
            subject.update(targetSymbol=target,kind='symbol' if kind=='callback-escape' else 'access',effectBound='may-escape')
        if kind == 'conditional-inactive':
            subject = dict(kind='range',effectBound='unknown-effect')
        reason = dict(code=kind.replace('-','_').upper(), summary=summary)
        if 'expressionHash' in row:
            reason['expressionHash'] = row['expressionHash']
        by_file[row['file']]['uncertainties'].append(dict(site=site(row),kind=kind,enclosing=enclosing(row),
            subject=subject, reason=reason, evidence=evidence))

    for field in ('symbols','imports','calls','accesses','references','skipped','anchors'):
        for row in graph.get(field,[]):
            ir = by_file[row['file']]
            if field == 'accesses' and row['kind'] == 'unknown':
                issue(row,'mutable-alias','Unproven access via ' + (row.get('method') or 'reference'),row['binding'])
                continue
            ir[field].append(row)
            if field == 'skipped':
                issue(row,'conditional-inactive','Inactive source range in this build')
            if field == 'references':
                issue(row,'callback-escape','Function address escapes static invocation',row['to'])
            if field in ('calls','accesses','references'):
                target = symbols.get(row.get('to',row.get('binding')))
                if target and target['file'] != row['file']:
                    ir['dependencies'].append(target['file'])
            if field == 'symbols':
                ir['anchors'].append({**site(row),'kind':'decl-anchor','symbolId':row['id'],'name':row['name'],
                                      'from':row['file']+'#<module>'})
    for key,value in graph['exports'].items():
        by_file[key.split('#')[0]]['exports'][key] = value
    for provider in graph['provides']:
        s = symbols[provider['id']]
        by_file[s['file']]['providers'].append({**site(s),**provider,'kind':s['kind'],'key':'abi:'+provider['name']})
    for request in graph['requires']:
        by_file[request['file']]['consumers'].append({**request,'key':'abi:'+request['name']})
    for p in graph['problems']:
        issue(p,p.get('kind','ambiguous-link'),p['message'])
    for p in graph['parseErrors']:
        by_file[p['file']]['parseErrors'].append(dict(site=site(p),code=p['code'],message=p['message']))
    for file,item in by_file.items():
        for i,a in enumerate(item['anchors']):
            a['id'] = file+':'+str(i)+':'+a['kind']
        item['dependencies'] = sorted(set(item['dependencies']))
    return dict(byFile=by_file)
