"""Generate the declaration key before running M1. Exact one-based UTF-16, end exclusive."""
import ast
import gzip
import io
import json
import os
import subprocess
import sys
import tokenize
import unicodedata
import warnings
from collections import Counter
from pathlib import Path
from corpus import HERE, ROOTS, contents, encoded, language, listing, locate, sha

warnings.filterwarnings('ignore', category=SyntaxWarning)
assert sys.version_info[:2] == (3, 12)


def python_rows(text):
    text = text.replace('\r\n','\n').replace('\r','\n')
    try:
        tree = ast.parse(text)
        tokens = [x for x in tokenize.generate_tokens(io.StringIO(text).readline) if x.type == tokenize.NAME]
    except (ValueError, SyntaxError, tokenize.TokenError):
        return None
    lines = text.split('\n')
    pos = {(x.start[0],len(lines[x.start[0]-1][:x.start[1]].encode())): i for i,x in enumerate(tokens)}
    rows = []

    def walk(n, owner):
        kind = None
        if isinstance(n,(ast.FunctionDef, ast.ClassDef, ast.AsyncFunctionDef)):
            name = n.name
            tok = tokens[pos[n.lineno,n.col_offset] + (2 if isinstance(n,ast.AsyncFunctionDef) else 1)]
            kind = 'class' if isinstance(n,ast.ClassDef) else 'function'
        if isinstance(n,(ast.Assign,ast.AnnAssign)) and isinstance(n.value,ast.Lambda):
            targets = n.targets if isinstance(n,ast.Assign) else [n.target]
            if len(targets) == 1 and isinstance(targets[0],ast.Name):
                t = targets[0]
                name, tok, kind = t.id, tokens[pos[t.lineno,t.col_offset]], 'function'
        if kind:
            assert unicodedata.normalize('NFKC',tok.string) == name
            line, col = tok.start
            a = len(lines[line-1][:col].encode('utf-16-le'))//2 + 1
            rows.append([kind, owner, tok.string, line,a,line,a+len(tok.string.encode('utf-16-le'))//2])
            owner = owner + [tok.string]
        for child in ast.iter_child_nodes(n):
            walk(child,owner)

    walk(tree,[])
    return rows


def references(row):
    rev, root = row['rev'], locate(row)
    files = {p:f for p,f in listing(root, rev).items() if language(p) and f[0] in ['100644','100755']}
    data = dict(contents(root, files))
    labels, ts = {}, []
    for p, blob in data.items():
        try:
            source = blob.decode()
        except UnicodeDecodeError:
            labels[p] = None
            continue
        if language(p) == 'py':
            labels[p] = python_rows(source)
        else:
            ts.append(json.dumps([p,source]))
    if ts:
        module = Path(os.environ['MAIN']) / 'node_modules/typescript'
        cmd = ['node',HERE/'ts-reference.cjs',module]
        result = subprocess.check_output(cmd,text=True,input='\n'.join(ts))
        labels.update(map(json.loads,result.splitlines()))
    assert set(labels) == set(files)
    for file, b in data.items():
        yield [rev, file, language(file), sha(b), len(b), labels[file]]


def export(path):
    counts = Counter()
    with gzip.GzipFile(filename='',mode='wb',fileobj=path.open('wb'),mtime=0) as out:
        for r in ROOTS:
            for row in references(r):
                lang, symbols = row[2], row[-1]
                counts[lang+'.files'] += 1
                counts[lang+'.valid'] += int(symbols is not None)
                counts[lang+'.symbols'] += len(symbols or [])
                out.write(encoded(row)+b'\n')
    counts['uncompressed_sha256'] = sha(gzip.decompress(path.read_bytes()))
    print(json.dumps(counts,indent=2,sort_keys=True))


if __name__ == '__main__':
    export(Path(sys.argv[1]))
