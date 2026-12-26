"""Prepare anonymous packets from sealed results, and verify independent scores."""

import re
import secrets
import shutil
import sys

from panel import HERE, LAB, PUBLIC, ARMS, TREES, dump, paths, read

JUDGES = ('westwind', 'eastwind')
WIDTH = dict(records=8, reader=8, probes=2, blind=8)


def mask(text):
    return re.sub(r'\b(?:c|v|q|s|agent)_[A-Za-z0-9_-]{43}', '[ID]', text)


def packet(arm):
    project, _ = ARMS[arm]
    label = read(PUBLIC / 'final-labels' / (project + '.json'))
    _, out = paths(arm)
    blind = read(out / 'seats/reviewer/blind.json')['answer']['answer']
    reader = read(out / 'seats/reader/read.json')['answer']
    facts = [x for x in read(out / 'read.json')['observed']['claims']['items'] if x['active']]
    facts.sort(key=lambda f: (f['predicate'] == 'summary', f['from'] != label['from'], f['from'], f['to']))
    records = []
    for f in facts:
        title = f['from'] + ' → ' + f['to'] + ' (' + f['predicate'] + ')'
        records.extend(
            [
                title,
                f['condition'],
                f['reason'],
                *[n['text'] for n in f.get('notes', [])],
                *f.get('unknowns', []),
            ]
        )
    return dict(
        project=project,
        label=label,
        blind=mask(blind),
        records=mask('\n'.join(records)),
        reader=mask(reader['answer']),
        probes=[mask(reader[k]) for k in ('first', 'second')],
    )


def prepare(judge):
    folder = LAB / 'judging' / judge
    path = LAB / 'judging' / (judge + '.json')
    if path.exists():
        assert all(
            read(folder / 'cases' / (code + '.json')) == packet(arm) for code, arm in read(path).items()
        )
        return
    mapping = {}
    order = list(ARMS)
    secrets.SystemRandom().shuffle(order)
    for arm in order:
        code = secrets.token_hex(4)
        assert code not in mapping
        mapping[code] = arm
        dump(folder / 'cases' / (code + '.json'), packet(arm))
    dump(path, mapping)
    (folder / 'scores').mkdir()
    (folder / 'source').mkdir()
    for project in TREES:
        loc = read(PUBLIC / 'final-labels' / (project + '.json'))['from'].split('#')[0]
        # Both arms share the union of cited sources, including auxiliary declarations.
        manifest = read(PUBLIC / 'sources/manifest.json')[project]['files']
        parts = []
        for name in [loc, *sorted(set(manifest) - {loc, 'LICENSE'})]:
            source = (PUBLIC / 'sources' / project / (name + '.txt')).read_text()
            parts.append('File ' + name)
            parts.extend(f'{i} {line}' for i, line in enumerate(source.splitlines(), 1))
        (folder / 'source' / (project + '.txt')).write_text('\n'.join(parts) + '\n')
    shutil.copyfile(HERE / 'judges.md', folder / 'protocol.md')
    print(judge, folder)


def check(paper, result):
    assert result.keys() == set(WIDTH) | {'misses', 'errors', 'reference'}
    missing = set()
    for k, n in WIDTH.items():
        assert type(result[k]) is str and len(result[k]) == n and set(result[k]) <= {'0', '1'}
        missing.update(k + '.' + str(i + 1) for i, v in enumerate(result[k]) if v == '0')
    assert set(result['misses']) == missing and all(s.strip() for s in result['misses'].values()), (
        missing ^ set(result['misses'])
    )
    assert isinstance(result['reference'], str) and isinstance(result['errors'], list)
    for e in result['errors']:
        assert set(e) == {'area', 'quote', 'reason'} and e['area'] in ('reader', 'records', 'probes')
        text = paper[e['area']]
        assert (
            e['quote'].strip()
            and e['quote'] in ('\n'.join(text) if isinstance(text, list) else text)
            and e['reason'].strip()
        ), e['quote']


def collect(judge):
    path = LAB / 'judging'
    mapping = read(path / (judge + '.json'))
    assert sorted(mapping.values()) == sorted(ARMS)
    folder = path / judge
    for code, arm in mapping.items():
        result = read(folder / 'scores' / (code + '.json'))
        paper = read(folder / 'cases' / (code + '.json'))
        assert paper == packet(arm)
        print(judge, code, flush=True)
        check(paper, result)
        dump(PUBLIC / 'marks' / judge / (code + '.json'), dict(arm=arm, paper=paper, result=result))


if __name__ == '__main__':
    for judge in sys.argv[2:] or JUDGES:
        {'prepare': prepare, 'collect': collect}[sys.argv[1]](judge)
