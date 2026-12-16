// Keep the Python-only suite independent of the optional parser wheels.
import {spawnSync} from 'node:child_process';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
export const python=[
  process.env.INVARIA_TEST_PYTHON,
  join(root,'output/saleor-runtime/Scripts/python.exe'),
  join(root,'output/saleor-runtime/bin/python'),
  'python3.12','python3','python'
].filter(Boolean).find(p=>spawnSync(p,['-B','-c','import sys;sys.exit(sys.version_info[:2] != (3,12))'],
  {timeout:5000,windowsHide:true}).status===0);

// Probe the two wheels directly so a regression in the scanner cannot turn
// a failing Java test into a skipped test. Isolated Python ignores PYTHONPATH.
const javaProbe = `
import sys
if sys.version_info[:2] != (3, 12):
    sys.exit(1)
from importlib.metadata import version
from pathlib import Path
import tree_sitter, tree_sitter_java
pins = Path("skills/invaria-flow/requirements-universal.txt").read_text("utf8").split()
for name in ("tree-sitter", "tree-sitter-java"):
    if name+"=="+version(name) not in pins:
        sys.exit(1)
tree_sitter.Parser(tree_sitter.Language(tree_sitter_java.language()))
`;
export const javaPython = [
  process.env.INVARIA_UNIVERSAL_PYTHON,
  join(root, 'output/universal/venv/bin/python'),
  join(root, 'output/universal/venv/Scripts/python.exe'),
  'python3.12', 'python3', 'python',
].filter(Boolean).map(p => /[\\/]/.test(p) ? resolve(p) : p)
  .find(p => spawnSync(p, ['-I', '-B', '-X', 'utf8', '-c', javaProbe],
    {cwd:root, timeout:5000, windowsHide:true}).status === 0);
export const javaPythonReason =
  '需要 Python 3.12 和 requirements-universal.txt 锁定的 tree-sitter、tree-sitter-java，可指定 INVARIA_UNIVERSAL_PYTHON';
