"""Supplementary blinded spot review. This does not change any frozen denominator."""

import sys
from common import ROOTS, dump, git, locate, sha
from participants import home
from score import reference


def prepare(path):
    origins = {r['rev']: r for r in ROOTS[:44]}
    candidates = []
    for (rev, file), (lang, h, n, rows) in reference(path).items():
        if rev not in origins or n > 1600 or rows is None or len(rows) > 6:
            continue
        candidates.append((sha(('M1-spot\n' + rev + ':' + file).encode()), lang, h, rev, file, rows))
    selected = []
    seen = set()
    for group in ['js', 'ts', 'py']:
        for nonempty, num in [(True, 5), (False, 1)]:
            for repeat, (_, lang, h, rev, file, rows) in [(i, c) for i in (0, 1) for c in sorted(candidates)]:
                if num == 0:
                    break
                if (
                    lang != group
                    or bool(rows) != nonempty
                    or (not repeat and (lang, rev, nonempty) in seen)
                    or h in seen
                ):
                    continue
                b = git(locate(origins[rev]), 'show', rev + ':' + file)
                assert sha(b) == h
                lines = b.decode().splitlines()
                if len(lines) > 40 or max(map(len, lines), default=0) > 180:
                    continue
                selected.append((rev, file, lang, h, lines, rows))
                seen.add((lang, rev, nonempty))
                seen.add(h)
                num -= 1
            assert not num, (lang, num)
    cases = {}
    raw = []
    for i, (rev, path, lang, digest, lines, rows) in enumerate(selected):
        label = f'F{i + 1:02}'
        raw.extend(['\n' + label + ' ' + path, *[f'{k + 1:02} |' + s for k, s in enumerate(lines)]])
        cases[label] = dict(rev=rev, path=path, lang=lang, sha=digest, rows=rows)
    (home / 'declarations.txt').write_text('\n'.join(raw) + '\n')
    dump(home / 'declarations.json', cases)
    print(len(cases), sum(len(c['rows']) for c in cases.values()))


if __name__ == '__main__':
    prepare(sys.argv[1])
