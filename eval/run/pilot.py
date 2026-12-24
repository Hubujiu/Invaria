"""Temporary operator policies, test-only local identities, deterministic fixture builders."""

import json
import subprocess as sp
from common import ROOTS, SPEC, PROJECT, dump, locate, materialize


def issue(folder, name, role):
    key = folder / (name + '.pem')
    script = """
const {generateKeyPairSync}=require('node:crypto')
const {privateKey,publicKey}=generateKeyPairSync('ed25519')
require('node:fs').writeFileSync(process.argv[1],privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600,flag:'wx'})
console.log(publicKey.export({format:'der',type:'spki'}).toString('base64'))
"""
    public = sp.check_output(['node', '-e', script, key], text=True).strip()
    return {'role': role, 'publicKey': public}


def market(folder, inject=True):
    dest = folder / 'work'
    materialize(PROJECT, ROOTS[-1]['rev'] + ':examples/market', dest)
    if inject:
        (dest / SPEC['market']['path']).write_text(SPEC['market']['injection'])
    policy = json.loads((PROJECT / 'examples/market.policy.json').read_bytes())
    assert policy['entities']['stock']['binding'] == SPEC['market']['entity']
    return dest, policy


def lowdb(ref):
    return locate(next(r for r in ROOTS if r['repo'] == SPEC['lowdb']['repo']), True), {
        'schema': 4,
        'domain': 'src/**',
        'modules': {
            'core': 'src/core',
            'adapters': 'src/adapters',
            'examples': 'src/examples',
            'presets': 'src/presets',
            'api': ['src/index.ts', 'src/node.ts', 'src/browser.ts'],
        },
        'entities': {'fileAdapter': {'binding': SPEC['lowdb']['binding'], 'owner': 'core'}},
        'rules': [{'id': 'adapterOwner', 'kind': 'ownerWrite', 'entity': 'fileAdapter'}],
    }


def setup(folder, case, *, inject=True, dual=True):
    folder.mkdir(parents=True, exist_ok=True)
    ref = SPEC['lowdb']['start'] if case == 'lowdb' else None
    root, policy = lowdb(ref) if ref else market(folder, inject)
    policy['principals'] = {
        name: issue(folder, name, role)
        for name, role in [('author', 'both' if dual else 'analyst'), ('reviewer', 'reviewer')]
    }
    dump(folder / 'trusted.json', policy)
    return root, policy, ref


def proposal(client, case):
    spec = SPEC[case]
    candidates = client.run('queue', '--path', spec['path'], '--limit', 50)
    matches = []
    for t in candidates['items']:
        if t['name'] != spec['source']:
            continue
        item = client.run('task', t['id'], '--view', candidates['view'])['template']
        e = item['evidence'][0]
        if not client.ref:
            b = (client.root / e['file']).read_bytes()
        else:
            b = sp.check_output(['git', '-C', client.root, 'show', client.ref + ':' + e['file']])
        a, z = e['bytes']
        if b[a:z].decode() == spec['reviewedWrite']:
            matches.append(item)
    assert len(matches) == 1, (spec['source'], candidates)
    c = matches[0]
    c['condition'] = 'Only on reaching the operation with arguments evaluated successfully'
    c['reason'] = 'Controlled mechanism test of the witnessed write request, no durability claim'
    return c


def arguments(folder, view, action, request, identifier=None, person=None):
    person = person or ('author' if action == 'submit' else 'reviewer')
    args = ['claim', action, '--expect-view', view, '--key', folder / (person + '.pem'), '--request', request]
    if action == 'submit':
        return [*args, '--input', '-']
    return [*args, identifier, '--reason', 'Controlled independent permission check on frozen evidence']
