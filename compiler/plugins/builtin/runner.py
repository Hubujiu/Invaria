"""Only compiler-owned scripts and dependencies. Repository contents are JSON data."""
import json
from pathlib import Path
import sys

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parents[1]))
from setup import dest

sys.path[:0] = [str(here / 'languages'), str(dest)]
if sys.argv[1] != 'python' and not dest.is_dir():
    sys.exit('Missing static analyzers. Run npm run setup:analysis in the compiler checkout.')

if sys.argv[1] == 'python':
    from python.parser import parse
elif sys.argv[1] == 'native':
    from native import parse
elif sys.argv[1] == 'sql':
    from sql_facts import parse_files as parse
elif sys.argv[1] == 'statements':
    from sql_facts import queries
    def parse(data, name):
        return {'results': queries(data)}
else:
    sys.exit('Unknown static parser')
print(json.dumps(parse(json.load(sys.stdin), sys.argv[2]), ensure_ascii=False))
