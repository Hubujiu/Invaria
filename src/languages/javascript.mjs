import { ensure, hash } from '../util.mjs'

const digest = value => hash(JSON.stringify(value),'base64url')
const declarations = new Map(Object.entries({
  FunctionDeclaration:'function', TSDeclareFunction:'function', TSDeclareMethod:'function',
  ObjectMethod:'function', ClassMethod:'function', ClassPrivateMethod:'function', TSMethodSignature:'function',
  ClassDeclaration:'class', TSTypeAliasDeclaration:'type', TSInterfaceDeclaration:'interface',
  TSEnumDeclaration:'enum', VariableDeclarator:'binding', ClassProperty:'field',
  ClassPrivateProperty:'field', TSPropertySignature:'field'
}))
const roles = new Map(Object.entries({
  ImportDeclaration:'import', TSImportEqualsDeclaration:'import', ExportNamedDeclaration:'export',
  ExportDefaultDeclaration:'export',ExportAllDeclaration:'export', Decorator:'decorator',
  NewExpression:'new', CallExpression:'call', OptionalCallExpression:'call',
  MemberExpression:'member', OptionalMemberExpression:'member', AssignmentExpression:'assignment',
  UpdateExpression:'assignment', IfStatement:'branch', ConditionalExpression:'branch', SwitchCase:'branch'
}))
const span = (a,b=a) => [a.loc.start.line,a.loc.start.column+1,b.loc.end.line,b.loc.end.column+1]
const callable = n => ['FunctionExpression','ArrowFunctionExpression'].includes(n?.type)

// A finite syntax certificate for the *body* of an already selected function.
// No arguments, implicit conversions, variable reads, callees or alternate branches.
// Other shapes, even apparently pure expressions, have no such certificate.
function literalBody(node) {
  if (node.type!=='FunctionDeclaration' || node.async || node.generator || node.params.length ||
      node.body?.directives.length || node.body?.body.length!==1) return false
  const [stmt] = node.body.body
  return stmt.type==='ReturnStatement' && ['StringLiteral','BooleanLiteral','NullLiteral','NumericLiteral'].includes(stmt.argument?.type)
}

// Preserve literal spelling and restricted line breaks. Comments that can affect
// compilation are tokens. Source offsets stay separate from change fingerprints.
function lexical(tokens, text) {
  const positions = [], values = []
  let last
  for (const t of tokens) {
    if (t.type.label === 'eof') break
    const word = text.slice(t.start,t.end).replaceAll('\r\n','\n')
    if (typeof t.type === 'string' && !/^(?:\/\/[#!/]|\/\*!)|@[\w-]+|pragma|#__PURE__/i.test(word)) continue
    const line = last && last.loc.end.line !== t.loc.start.line
    const significant = line && /^(?:return|throw|break|continue|yield|async|\+\+|--)$/.test(last.type.label)
    positions.push(t.start)
    values.push(significant ? ['\n',word] : word)
    last = t
  }
  function lower(key) {
    let a = 0, b = positions.length
    while (a < b) {
      const mid = (a+b)>>>1
      if (positions[mid] < key) a = mid+1
      else b = mid
    }
    return a
  }
  return (start, end) => start === undefined ? values : values.slice(lower(start),lower(end))
}

export function javascript(text, file, lang, dependency) {
  const plugins = ['decorators-legacy','importAttributes','explicitResourceManagement']
  if (lang === 'ts') plugins.push(['typescript',{dts:/\.d\.[cm]?ts$/.test(file)}])
  if (lang === 'js' || file.endsWith('x')) plugins.push('jsx')
  const parser = dependency('@babel/parser')
  let tree
  try {
    tree = parser.parse(text,{sourceType:'unambiguous',plugins,tokens:true,attachComment:false,
      createImportExpressions:true,createParenthesizedExpressions:true,allowReturnOutsideFunction:lang === 'js'})
  } catch (err) {
    if (err instanceof RangeError && /call stack/.test(err.message)) return {issue:'depth'}
    throw err
  }
  if (tree.tokens.length > 50000) return {issue:'size'}
  const tokens = lexical(tree.tokens,text), symbols = [], anchors = [], imports = []
  const structure = []
  function addImport(n, literal, kind = 'import', uncertain = false) {
    imports.push({kind,request:literal?.type === 'StringLiteral' ? literal.value : null,
      span:span(n),digest:hash(text.slice(n.start,n.end)),...(uncertain && {uncertain})})
  }
  function delimit(n, role, from, end) {
    // Only use punctuation tokens, never a parenthesis inside a string or comment.
    const all = tree.tokens
    let lo = 0, hi = all.length
    while (lo < hi) {
      const mid = (lo+hi)>>>1
      if (all[mid].start < from) lo = mid+1
      else hi = mid
    }
    let start, depth = 0
    for (let i=lo; i<all.length && all[i].start<end; i++) {
      const token = all[i]
      if (token.type.label === '(' && !depth++) start = token
      if (token.type.label === ')' && start && !--depth) {
        anchors.push([role,...span(start,token)])
        return
      }
    }
    if (n.type === 'ArrowFunctionExpression' && n.params.length === 1) anchors.push([role,...span(n.params[0])])
  }

  function walk(n, owner, depth, parent, exported = false) {
    ensure(depth <= 256, 'PARSE_DEPTH', 'Index depth exceeded')
    const {type} = n
    structure.push(type)
    const role = type === 'UnaryExpression' && n.operator === 'delete' ? 'delete' : roles.get(type)
    if (role) anchors.push([role,...span(n)])
    if (type === 'ImportDeclaration') addImport(n,n.source)
    if (role === 'export' && n.source) addImport(n,n.source,'reexport')
    if (type === 'ImportExpression') addImport(n,n.source)
    if (type === 'TSExternalModuleReference') addImport(n,n.expression)
    if (type === 'TSImportType') addImport(n,n.argument)
    if (role === 'call' && n.callee.name === 'require') addImport(n,n.arguments[0],'import',true)
    if (n.superClass) anchors.push(['extends',...span(n.superClass)])
    if (n.implements?.length) anchors.push(['implements',...span(n.implements[0],n.implements.at(-1))])
    const typeEnd = n.typeParameters?.end ?? n.typeArguments?.end
    if (n.arguments && n.callee) delimit(n,'arguments',typeEnd ?? n.callee.end,n.end)
    if (n.params || type === 'TSMethodSignature') {
      delimit(n,'parameters',typeEnd ?? n.id?.end ?? n.key?.end ?? n.start,
        n.returnType?.start ?? n.typeAnnotation?.start ?? n.body?.start ?? n.end)
    }

    let kind = declarations.get(type)
    const name = n.id ?? n.key
    const value = kind === 'binding' && callable(n.init) ? n.init : n
    if (value !== n) kind = 'function'
    if (kind && !n.computed && ['Identifier','PrivateName'].includes(name?.type)) {
      const raw = name.type === 'PrivateName' ? '#'+name.id.name : name.name
      const end = name.typeAnnotation?.start ?? name.end
      const token = text.slice(name.start,end).match(/^#?(?:[$_\p{ID_Continue}]|\\u(?:[0-9a-fA-F]{4}|\{[a-fA-F0-9]+\}))+/u)?.[0] ?? raw
      const own = [name.loc.start.line,name.loc.start.column+1,name.loc.start.line,name.loc.start.column+1+token.length]
      const body = value.body?.start
      const prefix = [exported, parent?.kind]
      const syntax = digest([prefix,tokens(n.start,n.end)])
      symbols.push({name:token,kind,owner,span:span(n),nameSpan:own,from:n.start,to:n.end,body,
        ...(literalBody(n) && {literalBody:true}),syntax,signature:body === undefined ? syntax : digest([prefix,tokens(n.start,body)])})
      if (kind !== 'field' && kind !== 'binding') owner = [...owner,token]
    }
    const out = role === 'export' || type === 'VariableDeclaration' && exported
    for (const [key, child] of Object.entries(n)) {
      if (['loc','extra','errors','comments','tokens'].includes(key)) continue
      if (Array.isArray(child)) {
        for (const t of child) if (t?.type) walk(t,owner,depth+1,n,out)
      } else if (child?.type) {
        // Count a chained member call as a single nesting step. Its receiver
        // and all arguments are still visited and bounded independently.
        const receiver = key === 'callee' && roles.get(child.type) === 'member'
        walk(child,owner,depth+Number(!receiver),n,out)
      }
    }
    structure.push(null)
  }

  walk(tree.program,[],0)
  return {syntax:digest([tokens(),structure]),symbols,anchors,imports}
}
