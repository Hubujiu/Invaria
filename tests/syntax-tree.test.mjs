import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {javaPython, javaPythonReason, python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const complete = javaPython && spawnSync(javaPython, ['-I', '-B', '-c',
  'import tree_sitter_c_sharp, tree_sitter_go, tree_sitter_javascript, tree_sitter_python, tree_sitter_rust, tree_sitter_typescript'],
  {cwd: root, timeout: 5000, windowsHide: true}).status === 0;
const optional = (title, fn) => test(title, {skip: javaPython ? false : javaPythonReason}, fn);

function run(script, interpreter = javaPython, extra = []) {
  const setup = `
import json, sys
from pathlib import Path
def offline(event, args):
    if event.startswith(("socket.", "subprocess.", "os.system")):
        raise AssertionError(event)
sys.addaudithook(offline)
sys.path.insert(0, str(Path("skills/invaria-flow/scripts").resolve()))
import syntax_tree as st
`;
  return JSON.parse(execFileSync(interpreter, ['-I', '-B', '-X', 'utf8', ...extra, '-c', setup + script],
    {cwd: root, encoding: 'utf8', timeout: 15000}));
}

test('syntax layer loads without wheels and refuses unknown plugins and invalid source encodings offline',
  {skip: python ? false : '需要 Python 3.12'}, () => {
    const outcome = run(`
failures = []
for grammar, raw in [("java", b""), ("java.plugin", b""), ("java", "text"), ("java", b"\\xff")]:
    try:
        st.parse_source(grammar, raw)
    except RuntimeError as exc:
        assert "requirements-universal.txt" in str(exc)
        failures.append(type(exc.__cause__).__name__)
    except (TypeError, UnicodeError) as exc:
        failures.append(type(exc).__name__)
assert not any(k.startswith("tree_sitter") for k in sys.modules)
print(json.dumps(failures))
`, python, ['-S']);
    assert.deepEqual(outcome, ['PackageNotFoundError', 'KeyError', 'TypeError', 'UnicodeDecodeError']);
  });

test('syntax layer pins each grammar and distinguishes TypeScript from TSX',
  {skip: complete ? false : '需要 requirements-universal.txt 中的所有语法解析器'}, () => {
  const versions = run(`
examples = {
    'java': 'class Shelf {}',
    'csharp': 'class Shelf {}',
    'go': 'package shelf\\n',
    'python': 'raise RuntimeError("never run")',
    'rust': 'pub fn run() {}',
    'javascript': 'export const run = () => 1',
    'typescript': 'const size = <number>x;',
    'tsx': 'export const Tags = (p:Props) => <b>{p.count}</b>;',
}
versions = {}
for grammar, source in examples.items():
    parser = st.parser_for(grammar, versions)
    assert not parser.parse(source.encode()).root_node.has_error, grammar
assert st.parse_source('typescript', examples['tsx'].encode()).root_node.has_error
assert all(st.pinned_versions()[k] == v for k, v in versions.items())
print(json.dumps(sorted(versions)))
`);
  assert.deepEqual(versions, ['tree-sitter', 'tree-sitter-c-sharp', 'tree-sitter-go', 'tree-sitter-java',
    'tree-sitter-javascript', 'tree-sitter-python', 'tree-sitter-rust', 'tree-sitter-typescript']);
});

optional('the Java adapter checks only its two dependencies and identifies a missing Java wheel', () => {
  const result = run(`
from importlib.metadata import distribution, PackageNotFoundError
from unittest.mock import patch
versions = {}
with patch.object(st, "distribution", wraps=distribution) as probe:
    st.parser_for("java", versions)
    requested = [call.args[0] for call in probe.call_args_list]
def no_java(name):
    if name == "tree-sitter-java":
        raise PackageNotFoundError(name)
    return distribution(name)
with patch.object(st, "distribution", side_effect=no_java):
    try:
        st.parser_for("java", {})
    except RuntimeError as exc:
        assert "tree-sitter-java" in str(exc) and "requirements-universal.txt" in str(exc)
    else:
        raise AssertionError("unavailable grammar accepted")
print(json.dumps([requested, list(versions)]))
`);
  const pair = ['tree-sitter', 'tree-sitter-java'];
  assert.deepEqual(result, [pair, pair]);
});

optional('version mismatch and a project module shadowing a real pinned wheel both fail before import', () => {
  const outcome = run(`
import tempfile
from unittest.mock import patch
errors = []
def rejected():
    try:
        st.parser_for("java", {})
    except RuntimeError as exc:
        errors.append(type(exc.__cause__).__name__)
    assert 'tree_sitter_java' not in sys.modules
with patch.object(st, "pinned_versions", return_value={**st.pinned_versions(), "tree-sitter-java": "0.0"}):
    rejected()
with tempfile.TemporaryDirectory() as temp:
    path = Path(temp)
    module = path / "tree_sitter_java"
    module.mkdir()
    (module/"__init__.py").write_text('raise AssertionError("target plugin executed")')
    sys.path.insert(0, temp)
    rejected()
print(json.dumps(errors))
`);
  assert.deepEqual(outcome, ['ValueError', 'ImportError']);
});

optional('UTF-8 byte coordinates, inclusive line ranges and comment-free traversal remain consistent', () => {
  const result = run(`
source = 'class 书 { // 忽略\\r\\n    int 查询(int 数){ /* 隐藏 */ return (数); }\\r\\n}\\r\\n'.encode()
root = st.parse_source("java", source).root_node
nodes = list(st.walk(root))
method = next(n for n in nodes if n.type == "method_declaration")
name = st.field(method, "unknown", "name")
statement = next(n for n in nodes if n.type == "return_statement")
arg = st.unwrap(st.children(statement)[0])
assert root.text == source and name.text == source[name.start_byte:name.end_byte]
assert not any(n.type in st.COMMENT for n in nodes)
assert statement not in list(st.walk(root, {"method_declaration"}))
long_class = st.parse_source("java", ("class " + "字" * 400 + " {}").encode()).root_node
long_value = st.field(st.children(long_class)[0], "name")
assert st.text(long_value) == "字" * 341 + "…"
print(json.dumps([st.text(name), name.start_point.column, name.end_point.column,
                  st.text(arg), st.line(statement), st.span(method), st.span(root)]))
`);
  assert.deepEqual(result, ['查询', 8, 14, '数', 2, {line: 2, end: 2}, {line: 1, end: 3}]);
});

optional('a missing token and an error node remain inspectable beside intact declarations', () => {
  const recovered = run(`
cases = []
for body in ["return 2", "!!"]:
    raw = ("class A { int a(){ " + body + " } int b(){ return 3; } }").encode()
    root = st.parse_source('java', raw).root_node
    a, b = [n for n in st.walk(root) if n.type == 'method_declaration']
    assert root.has_error and a.has_error and not b.has_error
    assert st.text(st.field(b, 'name')) == 'b'
    cases.append([any(x.is_missing for n in st.walk(a) for x in n.children),
                  any(n.is_error for n in st.walk(a))])
print(json.dumps(cases))
`);
  assert.deepEqual(recovered, [[true, false], [false, true]]);
});

optional('a warm grammar rechecks pins and import origins, while threads get independent parsers', () => {
  const values = run(`
import os, tempfile
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

def parse(i):
    versions = {}
    parser = st.parser_for("java", versions)
    raw = ("class C%d {}" % i).encode()
    root = parser.parse(raw).root_node
    assert not root.has_error and root.text == raw
    return parser, versions

def rejected():
    try:
        parse(0)
    except RuntimeError as exc:
        assert "tree-sitter-java" in str(exc) or "tree_sitter_java" in str(exc)
        return
    raise AssertionError("accepted a stale grammar")

with tempfile.TemporaryDirectory() as tmp:
    lock = Path(tmp)/"requirements-universal.txt"
    original = st._LOCK.read_bytes()
    lock.write_bytes(original)
    with patch.object(st, "_LOCK", lock):
        first, versions = parse(0)
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(parse, range(32)))
        assert all(data == versions for _,data in results)
        assert len({id(parser) for parser,_ in results} | {id(first)}) == 33
        version = versions["tree-sitter-java"]
        stamp = lock.stat()
        lock.write_bytes(original.replace(("tree-sitter-java=="+version).encode(),
                                          ("tree-sitter-java==9"+version[1:]).encode()))
        os.utime(lock, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        rejected()
        lock.write_bytes(original)
        assert parse(0)[1] == versions
        (Path(tmp)/"tree_sitter_java.py").write_text("raise AssertionError('project import')")
        sys.path.insert(0, tmp)
        rejected()
        sys.path.pop(0)
        assert parse(0)[1] == versions
        print(json.dumps(sorted(versions)))
`);
  assert.deepEqual(values, ['tree-sitter', 'tree-sitter-java']);
});
