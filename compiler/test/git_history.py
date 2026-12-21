"""Check Invaria acceptance maps against bare Git objects, independently of the analyzer.

Use only trusted test archives. No build, checkout, or code from a fixture runs.
This module checks all distributed scenarios, including the approved base,
the source and test diffs, and the inputs of each per-build receipt.
"""
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile


def check(ok, *message):
    if not ok:
        raise ValueError('Invalid history ' + ' '.join(map(str, message)))


def digest(data):
    return sha256(data).hexdigest() if data is not None else None


def history(bundle, tmp):
    # Bare clone, no working tree, attributes, filters or application builds.
    db = Path(tmp, 'repo')
    env = dict(HOME=str(tmp), PATH=os.environ['PATH'], GIT_CONFIG_NOSYSTEM='1',
               GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0', LC_ALL='C')

    def git(*args, cwd=db, data=None):
        return subprocess.run(['git', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', *args], check=True,
                              stdout=subprocess.PIPE, cwd=cwd, env=env, timeout=30, input=data).stdout

    git('clone', '--quiet', '--bare', str(bundle.resolve()), str(db), cwd=tmp)
    git('fsck', '--strict', '--no-dangling')
    refs = {line.split()[1]: line.split()[0] for line in
            git('for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/tags').decode().splitlines()}
    trees = {}
    ids = {}
    for ref, oid in refs.items():
        entries = {}
        for entry in git('ls-tree', '-rz', '--full-tree', oid).split(b'\0'):
            if not entry:
                continue
            info, path = entry.split(b'\t', 1)
            mode, kind, blob = info.decode().split()
            check(kind == 'blob' and mode in {'100644', '100755'}, ref, path)
            ids[blob] = None
            entries[path.decode()] = blob
        trees[ref] = entries
    raw = git('cat-file', '--batch', data=(''.join(oid+'\n' for oid in ids)).encode())
    pos = 0
    for oid in ids:
        stop = raw.index(b'\n', pos)
        actual, kind, length = raw[pos:stop].decode().split()
        pos = stop + 1
        check(actual == oid and kind == 'blob', bundle.name, oid)
        ids[oid] = raw[pos:pos+int(length)]
        pos += int(length)
        check(raw[pos] == 10, oid)
        pos += 1
    check(pos == len(raw), bundle.name, 'objects')
    return refs, {ref: {k: ids[v] for k, v in entries.items()} for ref, entries in trees.items()}


def positions(item, lines, total, label):
    if isinstance(item, list):
        for sub in item:
            positions(sub, lines, total, label)
    if not isinstance(item, dict):
        return
    if 'file' in item and 'line' in item:
        name, start = item['file'], item['line']
        end = item.get('end', start)
        check(name in lines and 1 <= start <= end <= len(lines[name]), 'file or lines', name, start, end)
        column = item.get('column', 1)
        limit = len(lines[name][start-1].encode('utf-16-le')) // 2 + 1
        check(1 <= column <= limit, 'column', name, start, column)
        total[label] += 1
    for value in item.values():
        if isinstance(value, (dict, list)):
            positions(value, lines, total, label)


def reconstruct(key, patch, path, before, current, total, category):
    """Verify all lines and offsets on both sides, including unchanged gaps."""
    original = before.get(path, b'')
    expected = current.get(path, b'')
    check(not patch.get('omitted'), key, 'diff omitted', path)
    base = original.splitlines(keepends=True)
    pos = 0
    output = []
    for hunk in patch['hunks']:
        start = hunk['oldStart'] - 1
        check(pos <= start <= len(base), key, 'hunk start', path)
        output.extend(base[pos:start])
        check(len(output) == hunk['newStart'] - 1, key, 'new hunk start', path)
        old, new = [], []
        for line in hunk['lines']:
            prefix = line[:1]
            check(prefix in {'-', ' ', '+'}, key, 'diff prefix', path)
            data = (line[1:] + '\n').encode('utf-8')
            if prefix != '+':
                old.append(data)
            if prefix != '-':
                new.append(data)
        check((len(old), len(new)) == (hunk['oldLines'], hunk['newLines']), key, 'hunk sizes', path)
        pos = start + len(old)
        check(old == base[start:pos], key, 'deleted diff bytes', path)
        output.extend(new)
        total[category] += 1
    output.extend(base[pos:])
    check(b''.join(output) == expected, key, 'reconstructed diff bytes', path)



def identity(value):
    return digest(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode())


def fingerprint(tree, prefix):
    return identity([[p, digest(tree[p])] for p in sorted(tree) if p.startswith(prefix)])


def check_receipts(key, tree, trusted, view, total):
    policy = json.loads(trusted['invaria.json'])
    declared = {k: c['verify'] for k, c in policy.get('contracts', {}).items() if 'verify' in c}
    observed = [c for c in view.get('contracts', []) if 'verification' in c]
    check(sorted(c['id'] for c in observed) == sorted(declared), key, 'verifier inventory')
    if not declared:
        check('verificationInputs' not in view, key, 'unexpected verifier')
        return
    # PR analysis must use the trusted tests but the proposed source.
    inputs = dict(sources=fingerprint(tree, 'src/'), roots=['src'],
                  policy=digest(trusted['invaria.json']),
                  analysis=digest(trusted.get('invaria.analysis.json')),
                  tests=fingerprint(trusted, 'invaria.tests/'))
    if 'variant' in view:
        inputs['variant'] = view['variant']
    check(view['verificationInputs'] == inputs, key, 'verification inputs')
    proofs = json.loads(tree.get('invaria.proofs.json', b'{}'))
    for contract in observed:
        name = contract['id']
        spec, result = declared[name], contract['verification']
        subject = identity(['invaria.subject/v1', name, inputs])
        check(subject == result['subject'], key, 'receipt subject')
        check(result.get('variant') == view.get('variant'), key, 'receipt build')
        check(spec['key'] == result['authority'], key, 'verifier authority')
        for field in ('test', 'intent', 'assertions'):
            check(spec[field] == result[field], key, field)
        total['verificationSubjects'] += 1
        if result['state'] in ('passed', 'failed'):
            proof = proofs[subject]
            values = proof['results']
            check(result['results'] == values and result.get('measurements') == proof.get('measurements'),
                  key, 'receipt observations')
            check(result['state'] == ('passed' if all(v == 'pass' for v in values) else 'failed'),
                  key, 'receipt outcome')
            total['observations'] += 1
        else:
            reason = 'missing-proof' if subject not in proofs else 'invalid-proof'
            check(result['state'] == 'required' and result['reason'] == reason, key, 'unverified observation')
            check('results' not in result and 'measurements' not in result, key, 'unverified values')
            total['pending'] += 1


def lines_of(tree):
    return {p: re.split(r'\r\n?|\n', data.decode()) for p, data in tree.items() if p.startswith('src/')}


def check_pr(key, pr, trusted, tree, total):
    total['prModels'] += 1
    policy = pr['policy']
    check(policy['baseHash'] == digest(trusted['invaria.json']), key, 'policy pin')
    changed = sorted(k for k in set(tree) | set(trusted) if tree.get(k) != trusted.get(k))
    cfg = 'invaria.analysis.json'
    tests = [k for k in changed if k.startswith('invaria.tests/')]
    review = bool(tests or 'invaria.json' in changed or cfg in changed)
    check(policy['changed'] == policy['requiresApproval'] == review, key, 'approval')
    check(('analysis' in policy) == (cfg in changed), key, 'analysis diff')
    if review:
        total['policyChanges'] += 1
        check(policy['proposedHash'] == digest(tree.get('invaria.json')), key, 'candidate')
        reconstruct(key, policy, 'invaria.json', trusted, tree, total, 'policyHunks')
    if cfg in changed:
        build = policy['analysis']
        check(build['file'] == cfg and build['baseHash'] == digest(trusted.get(cfg)), key, 'build base')
        check(build['proposedHash'] == digest(tree.get(cfg)), key, 'build head')
        reconstruct(key, build, cfg, trusted, tree, total, 'buildOptionHunks')
    for patches, expected, label in [(policy.get('tests', []), tests, 'testHunks'),
                                     (pr['patches'], [p for p in changed if p.startswith('src/')], 'sourceHunks')]:
        check([patch['file'] for patch in patches] == expected, key, 'changed files', label)
        for patch in patches:
            reconstruct(key, patch, patch['file'], trusted, tree, total, label)
    positions(pr['fixed'], lines_of(trusted), total, 'fixedPositionsInBase')


def revisions(case, h):
    if h:
        prefix = h.get('prefix', '')
        target = prefix + h.get('heads', {}).get(case, case)
        base = prefix + h.get('bases', {}).get(case, 'good') if case != 'good' else None
    else:
        target = {'private': 'hidden', 'pr': 'bad'}.get(case, case)
        base = {'pr': 'good', 'relaxed': 'bad', 'fixed': 'bad', 'review': 'good'}.get(case)
    return target, base


def audit(name, config, bundle, scenarios, total):
    with tempfile.TemporaryDirectory() as tmp:
        refs, trees = history(bundle, tmp)
    total['histories'] += 1
    total['taggedSnapshots'] += len(refs)
    for case, folder in scenarios.items():
        key = name + '/' + case
        model = json.loads((folder / 'model.json').read_bytes())
        target, base = revisions(case, config)
        check(model['revision'] == refs[target], key, 'commit')
        tree = trees[target]
        trusted = trees[base] if base else tree
        check(('pr' in model) == bool(base), key, 'comparison')
        check(model['policyHash'] == digest(trusted['invaria.json']), key, 'policy')
        check(model.get('analysisHash') == digest(trusted.get('invaria.analysis.json')), key, 'build options')
        source = {p: data for p, data in tree.items() if p.startswith('src/')}
        check(source == {p: s.encode() for p, s in model['sources'].items()}, key, 'source bytes')
        total['sourceOccurrences'] += len(source)
        total['models'] += 1
        lines = lines_of(tree)
        for view in [model, *model.get('variants', [])]:
            positions(view['facts'], lines, total, 'factPositions')
            check_receipts(key, tree, trusted, view, total)
        positions(model['diagnostics'], lines, total, 'diagnosticAndProofPositions')
        if base:
            pr = model['pr']
            check((pr['base'], pr['head']) == (refs[base], refs[target]), key, 'PR commits')
            check_pr(key, pr, trusted, tree, total)


def shipped(root):
    """Audit the actual unpacked models with the archived bundles and reviewed inventory."""
    archive = root / 'docs/gate/evidence'
    inventory = json.loads((archive / 'run.json').read_bytes())
    configs = json.loads((root / 'compiler/test/histories.json').read_bytes())
    total = Counter()
    reports = root / 'reports'
    found = {(p.parent.parent.name, p.parent.name) for p in reports.glob('*/*/model.json')}
    expected = {(name, case) for name, data in inventory['projects'].items() for case in data['statuses']}
    check(found == expected and len(found) == inventory['renderedViews'], 'shipped scenarios')
    for name, data in inventory['projects'].items():
        config = configs.get(name, {})
        bundle = archive / (name + '.bundle' if 'key' in config else config.get('bundle', name + '.bundle'))
        check(digest(bundle.read_bytes()) == data['bundleSha256'], name, 'bundle digest')
        cases = {case: reports / name / case for case in data['statuses']}
        audit(name, config, bundle, cases, total)
    check(dict(total) == inventory['history'], 'archived history totals')
    return dict(sorted(total.items()))


if __name__ == '__main__':
    print(json.dumps(shipped(Path(__file__).resolve().parents[2]), indent=2))
