import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {python} from './python.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const check = (title, fn) => test(title, {skip: python ? false : '需要 Python 3.12'}, fn);
const driver = `
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, str(Path("skills/invaria-flow/scripts").resolve()))
from facts_graphene import analyze
from facts_python import analyze as facts
request=json.load(sys.stdin)
with tempfile.TemporaryDirectory() as temp:
    root=Path(temp)
    for name,text in request["files"].items():
        dest=root/name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(text, encoding="utf8")
    def snapshot():
        return {p.relative_to(root):p.read_bytes() for p in root.rglob("*") if p.is_file()}
    before=snapshot()
    files=request["paths"]
    options={"python_roots":request["roots"]}
    rows=analyze(root,files,**options)
    assert rows==analyze(root,list(reversed(files)),**options)
    methods={f["id"]:f for f in facts(root,files,**options)["functions"]}
    for row in rows:
        assert row["origin"]=="graphene"
        assert row["schema"]=={k:row["evidence"][0][k] for k in ("file","line")}
        assert row["evidence"][0]["kind"]=="schema-site"
        assert any(e["kind"]=="field" and e["file"]==row["file"] and e["line"]==row["line"] for e in row["evidence"])
        for step in row["evidence"]:
            assert set(step)=={"file","line","kind"}
            assert step["file"] in files and 0<step["line"]<=len(request["files"][step["file"]].splitlines())
        if row["target"]:
            fn=methods[row["target"]]
            assert any(e["file"]==fn["file"] and e["line"]==fn["line"] for e in row["evidence"])
        assert row.get("wrapped",False)==any(e["kind"] in ("decorator","field-wrapper") for e in row["evidence"])
    assert before==snapshot()
    print(json.dumps(rows, ensure_ascii=False, allow_nan=False))
`;

function analyze(files, roots = [], paths = Object.keys(files)) {
  return JSON.parse(execFileSync(python, ['-I', '-B', '-X', 'utf8', '-c', driver],
    {cwd, input: JSON.stringify({files, roots, paths}), encoding: 'utf8', timeout: 15000}));
}

const select = rows => rows.map(({kind, name, role, target}) => [kind, name, role, target]);
const byName = rows => Object.fromEntries(rows.map(row => [row.name, row]));

check('Graphene separates schemas and follows mixins, aliases, conventional and explicit resolvers', () => {
  const files = {
    'src/hub/__init__.py': 'from .parts import Shelf as Records\n',
    'src/hub/parts.py': `import graphene as g
from .read import current as handler
class Shelf(g.ObjectType):
    in_stock = g.Int(name="units")
    waiting_for = g.Field(g.Int, resolver=handler)
    extra_info = g.Field(g.String, source="label")
    def resolve_in_stock(parent, info): return -1
    def resolve_waiting_for(parent, info): return -1
    def resolve_extra_info(parent, info): return -1
class Ignored(g.ObjectType):
    never_served = g.String()
`,
    'src/hub/read.py': 'def current(parent, info): return 3\n',
    'src/entry.py': `from graphene import Schema as Api
from hub import Records
from pathlib import Path
Path(__file__).with_name("side-effect").touch()
class Live(Records):
    def resolve_in_stock(parent, info): return 1
primary = Api(query=Live)
secondary = Api(query=Records, auto_camelcase=False)
`,
    'tests/test_api.py': 'from graphene import Schema\nfrom hub import Records\ncopy=Schema(query=Records)\n'
  };
  const rows = analyze(files);
  assert.deepEqual(rows.map(r => r.schema.line), [7, 7, 7, 8, 8, 8]);
  assert.ok(rows.every(r => r.schema.file === 'src/entry.py' && r.file === 'src/hub/parts.py'));
  assert.deepEqual(select(rows), [
    ['query', 'extraInfo', 'unresolved', ''],
    ['query', 'units', 'resolver', 'src/entry.py::Live.resolve_in_stock'],
    ['query', 'waitingFor', 'resolver', 'src/hub/read.py::current'],
    ['query', 'extra_info', 'unresolved', ''],
    ['query', 'units', 'resolver', 'src/hub/parts.py::Shelf.resolve_in_stock'],
    ['query', 'waiting_for', 'resolver', 'src/hub/read.py::current']
  ]);
  assert.ok(rows[2].evidence.some(e => e.kind === 'import' && e.file === 'src/hub/__init__.py'));
  assert.deepEqual(analyze(files, [], ['src/entry.py']), []);
});

check('Graphene records a hook only when an inherited class method explicitly returns its result', () => {
  const rows = analyze({'change.py': `import graphene as g
class Base(g.Mutation):
    @classmethod
    @audit()
    def mutate(cls, root, info):
        try:
            answer = cls.store(root, info)
            return answer
        except Exception:
            raise
class Save(Base):
    @classmethod
    def store(cls, root, info): return cls()
    @classmethod
    def perform_mutation(cls, root, info): return None
class Discard(g.Mutation):
    @classmethod
    def mutate(cls, root, info):
        answer = cls.store(root, info)
        answer = None
        return answer
class Update(Discard):
    @classmethod
    def store(cls, root, info): return cls()
class Changes(g.ObjectType):
    save_item = Save.Field()
    old_item = Update.Field()
    def resolve_save_item(parent, info): return None
schema = g.Schema(mutation=Changes)
`});
  assert.deepEqual(select(rows), [
    ['mutation', 'oldItem', 'mutate', 'change.py::Discard.mutate'],
    ['mutation', 'saveItem', 'hook', 'change.py::Save.store']
  ]);
  assert.deepEqual(rows[1].evidence.filter(s =>
    ['mutate', 'class-bound-call', 'hook', 'decorator'].includes(s.kind)).map(s => [s.kind, s.line]),
    [['decorator', 4], ['mutate', 5], ['class-bound-call', 7], ['hook', 13]]);
  assert.equal(rows[1].wrapped, true);
});

check('Graphene follows only the returned schema and literal fields installed on its known root type', () => {
  const rows = analyze({
    'factory.py': `from graphene import Schema
from graphql import GraphQLField
def bind():
    def serve(parent, info): return None
    return serve
def assemble(root):
    schema = Schema(query=root)
    sibling = Schema(query=root)
    q = schema.get_type("Books")
    q.fields["inPrint"] = GraphQLField(Text, resolve=bind())
    other = sibling.get_type("Books")
    other.fields["outside"] = GraphQLField(Text, resolve=bind())
    unknown = schema.get_type("Wrong")
    unknown.fields["missing"] = GraphQLField(Text, resolve=bind())
    return schema
def dynamic(root, flag):
    if flag: return None
    return Schema(query=root)
def masked(root, Schema):
    return Schema(query=root)
`,
    'entry.py': `from factory import assemble, dynamic, masked
import graphene
class Public(graphene.ObjectType):
    class Meta:
        name = "Books"
    title = graphene.String()
api = assemble(Public)
maybe = dynamic(Public, flag)
other = masked(Public, choose())
`
  });
  assert.deepEqual(select(rows), [
    ['query', 'inPrint', 'resolver', 'factory.py::bind.<locals>.serve'],
    ['query', 'title', 'unresolved', '']
  ]);
  assert.deepEqual(rows[0].schema, {file:'entry.py', line:7});
  for (const kind of ['schema-factory', 'schema', 'root-lookup', 'resolver-factory', 'factory-return']) {
    assert.ok(rows[0].evidence.some(e => e.kind === kind && e.file === 'factory.py'));
  }
});

check('Graphene imports require a unique module path and an external framework', () => {
  const files = {
    'cmd/main.py': `import sessions.inbox
import sessions.audit
from graphene import Schema
class Public(sessions.inbox.Reader, sessions.audit.Log): pass
api = Schema(query=Public)
`,
    'cmd/sessions/inbox.py': `from graphene import ObjectType, Node
class Reader(ObjectType):
    detail = Node.Field(Book)
`,
    'cmd/sessions/audit.py': `import graphene
from graphene_django.filter import DjangoFilterConnectionField as Search
class Log(graphene.ObjectType):
    history = Search(Record)
`
  };
  assert.deepEqual(analyze(files), []);
  assert.deepEqual(select(analyze(files, ['cmd'])), [
    ['query', 'detail', 'unresolved', ''], ['query', 'history', 'unresolved', '']
  ]);
  assert.deepEqual(analyze({...files, 'sessions/extra.py': ''}, ['cmd']), []);
  assert.deepEqual(analyze({...files, 'cmd/graphene.py': 'raise Exception()'}, ['cmd']), []);
});

check('Graphene leaves namespace collisions, unknown field types, and resolver factories unproved', () => {
  const rows = byName(analyze({'sample.py': `import graphene
class Custom(graphene.Field):
    def wrap_resolve(self, parent): return parent
class Another:
    def Field(): return None
class Messages(graphene.ObjectType):
    unread = Custom(graphene.Int)
    collision = graphene.Int(name="same")
    another = graphene.Boolean(name="same")
    fake = Another.Field()
    active = graphene.Field(graphene.Int, resolver=choose())
    dynamic_name = graphene.String(name=pick())
    def resolve_unread(parent, info): return 2
    def resolve_collision(parent, info): return 1
    def resolve_another(parent, info): return True
    def resolve_active(parent, info): return False
api = graphene.Schema(subscription=Messages)
`}));
  assert.deepEqual(Object.keys(rows), ['active', 'same', 'unread']);
  assert.equal(rows.active.target, '');
  assert.equal(rows.same.role, 'unresolved');
  assert.equal(rows.same.target, '');
  assert.ok(rows.same.evidence.some(e => e.kind === 'conflicting-field'));
  assert.equal(rows.unread.wrapped, true);
  assert.equal(rows.unread.target, 'sample.py::Messages.resolve_unread');
});

check('Graphene respects class-local names, post-import substitutions and opaque earlier mixins', () => {
  const source = `import graphene as g
def read(parent, info): return 2
class Public(g.ObjectType):
    read = choose()
    stock = g.Field(g.Int, resolver=read)
    current = g.Int()
    def resolve_current(parent, info): return 1
class Unknown(plug_in(), Public): pass
one = g.Schema(query=Public)
two = g.Schema(query=Unknown)
`;
  const rows = analyze({'public.py': source});
  assert.deepEqual(rows.map(row => row.target), ['public.py::Public.resolve_current', '', '', '']);
  assert.deepEqual(analyze({'public.py': source.replace('one =', 'g.Schema = fake\none =')}), []);
});

check('Graphene anchors a multiline resolver argument separately from its function definition', () => {
  const rows = byName(analyze({'api.py': `import graphene as g
from graphql import GraphQLField
def read(parent, info): return 1
class Books(g.ObjectType):
    count = g.Field(
        g.Int,
        resolver=read,
    )
    total = g.Field(g.Int, resolver=read)
api = g.Schema(query=Books)
q = api.get_type("Books")
q.fields["extra"] = GraphQLField(
    Text, resolver=read,
)
`}));
  const argumentsAt = row => row.evidence.filter(e => e.kind === 'resolver-argument').map(e => e.line);
  assert.deepEqual(argumentsAt(rows.count), [7]);
  assert.deepEqual(argumentsAt(rows.extra), [13]);
  assert.deepEqual(argumentsAt(rows.total), []);
  assert.ok(rows.count.evidence.some(e => e.kind === 'explicit-resolver' && e.line === 3));
});
