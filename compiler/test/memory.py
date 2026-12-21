"""Linux per-process peak resident memory for independent C++ translation units."""
import argparse
import hashlib
import json
from pathlib import Path
import resource
import subprocess
import sys
import time

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[2],
                    help='trusted Invaria tool directory to benchmark')
parser.add_argument('--units', type=int, default=24)
args=parser.parse_args()
count=args.units
if not 1 <= count <= 200:
    parser.error('units must be between 1 and 200')
data={}
for i in range(count):
    result = f'next{i+1}(n)' if i<count-1 else 'n'
    data[f'src/api/f{i}.cpp']=(
        '#include <vector>\n#include <map>\n'
        f'extern int next{i+1}(int n);\n'
        f'int next{i}(int n){{std::vector<int> x; x.push_back(n);return {result};}}\n'
    )
payload=json.dumps(data).encode()
start=time.monotonic()
p=subprocess.run([sys.executable,'-ISB',args.root/'compiler/adapters/extra/adapter.py','clang'],
                 input=payload,stdout=subprocess.PIPE,check=True,timeout=180)
graph=json.loads(p.stdout)
assert not graph['problems'],graph['problems'][:1]
assert len(graph['calls'])==count-1
print(json.dumps(dict(units=count,calls=len(graph['calls']),input=hashlib.sha256(payload).hexdigest(),
                      sha256=hashlib.sha256(p.stdout).hexdigest(),
                      maxRSSKiB=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss,
                      seconds=round(time.monotonic()-start,3))))
