// Parse a virtual snapshot only. Never read a tsconfig, package, plugin or a
// source file through TypeScript's filesystem host. The Python launcher checks
// the compiler digest and passes the source strings over stdin.
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {posix as path} from 'node:path';

const ts = createRequire(import.meta.url)(process.argv[2]);
const sources = JSON.parse(readFileSync(0, 'utf8'));
const files = new Map(), diagnostics = [], languages = new Set();
const output = {engine:'typescript-compiler-' + ts.version, versions:{typescript:ts.version}, diagnostics, functions:[], findings:[]};
const lang = file => /\.[cm]?tsx?$/i.test(file) ? 'typescript' : 'javascript';
const short = file => file.slice('/snapshot/'.length);
// Keep physical source lines even for JavaScript's additional U+2028/U+2029
// line terminators. The snapshot index counts LF after newline normalization.
const physicalLines = new WeakMap();
function line(source, offset) {
  const lines = physicalLines.get(source);
  if (!lines) return source.getLineAndCharacterOfPosition(Math.max(0, offset)).line + 1;
  let low = 0, high = lines.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (lines[mid] < offset) low = mid + 1;
    else high = mid;
  }
  return low + 1;
}
const start = n => line(n.getSourceFile(), n.getStart());
const end = n => line(n.getSourceFile(), n.end - 1);
const text = n => n.getText().slice(0, 500).toWellFormed();
const location = n => ({line:start(n), end:end(n), text:text(n)});
const has = (n, flag) => !!n.modifiers?.some(m => m.kind === ts.SyntaxKind[flag]);
const warn = (n, message) => diagnostics.push({file:short(n.getSourceFile().fileName), line:start(n), message});

for (const [name, source] of Object.entries(sources)) {
  const file = '/snapshot/' + name;
  languages.add(lang(file));
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  if (/[\u2028\u2029]/.test(source)) physicalLines.set(tree, [...source.matchAll(/\n/g)].map(m => m.index));
  // Do not merge unrelated script globals across files.
  tree.externalModuleIndicator ??= true;
  for (const err of tree.parseDiagnostics) {
    const offset = Math.min(err.start ?? 0, Math.max(source.trimEnd().length - 1, 0));
    diagnostics.push({file:name, line:line(tree, offset),
      message:'TS' + err.code + ' ' + ts.flattenDiagnosticMessageText(err.messageText, ' ')});
  }
  if (!tree.parseDiagnostics.length) files.set(file, tree);
}
output.language = languages.size === 1 ? [...languages][0] : 'mixed';

function resolve(name, from) {
  if (!name.startsWith('.')) return;
  const base = path.join(path.dirname(from), name);
  if (files.has(base)) return base;
  const alternate = base.replace(/\.([cm]?)js(x?)$/, '.$1ts$2');
  if (files.has(alternate)) return alternate;
  const possible = ['.ts','.tsx','.js','.jsx','.mjs','.mts','.cjs','.cts']
    .flatMap(ext => [base + ext, base + '/index' + ext]).filter(p => files.has(p));
  if (possible.length === 1) return possible[0];
}

const host = {
  getSourceFile:name => files.get(name), fileExists:name => files.has(name),
  readFile:name => files.get(name)?.text, writeFile:() => {throw Error('Unexpected compiler write');},
  getDefaultLibFileName:() => '', getCurrentDirectory:() => '/snapshot', getDirectories:() => [],
  useCaseSensitiveFileNames:() => true, getCanonicalFileName:s => s, getNewLine:() => '\n',
  resolveModuleNames(names, from) {
    return names.map(name => {
      const file = resolve(name, from);
      return file && {resolvedFileName:file, extension:path.extname(file)};
    });
  }
};
const program = ts.createProgram([...files.keys()], {
  allowJs:true, checkJs:true, allowImportingTsExtensions:true, noEmit:true,
  noLib:true, types:[], skipLibCheck:true, module:ts.ModuleKind.ESNext, target:ts.ScriptTarget.Latest,
  moduleResolution:ts.ModuleResolutionKind.Bundler, jsx:ts.JsxEmit.Preserve
}, host);
const checker = program.getTypeChecker();
const declared = new Map(), methods = new Map(), units = [], ids = new Set();
function register(node, owners = [], exported = false) {
  const file = short(node.getSourceFile().fileName);
  exported ||= has(node, 'ExportKeyword') || ts.isExportAssignment(node);
  const parent = node.parent;
  if (ts.isClassLike(node) || ts.isModuleDeclaration(node)) {
    owners = [...owners, node.name?.getText() ?? 'default'];
  } else if (ts.isObjectLiteralExpression(node) && ts.isVariableDeclaration(parent)) {
    owners = [...owners, text(parent.name)];
  } else if (ts.isFunctionLike(node) && node.body) {
    const assigned = ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) ||
      ts.isPropertyAssignment(parent) || ts.isBinaryExpression(parent) && parent.right === node;
    const bound = assigned ? parent.name ?? parent.left : node.name;
    const name = bound ? text(bound) : ts.isConstructorDeclaration(node) ? 'constructor'
      : ts.isExportAssignment(parent) || has(node, 'DefaultKeyword') ? 'default'
      : '<callback@' + start(node) + ':' + node.getStart() + '>';
    owners = [...owners, name];
    const symbol = owners.join('.');
    const base = file + '::' + symbol;
    let id = base, i = 1;
    while (ids.has(id)) id = base + '#' + (++i);
    ids.add(id);
    const isPublic = (exported || /^(module\.)?exports\b/.test(name)) &&
      !has(node, 'PrivateKeyword') && !has(node, 'ProtectedKeyword') && !name.startsWith('#');
    const fn = {id,file,symbol,language:lang(file),line:start(node),end:end(node),public:isPublic,
      params:node.parameters.map(p => text(p.name)), assertions:[]};
    if (name.startsWith('<callback@')) fn.anonymous = true;
    if (has(node,'AsyncKeyword')) fn.async = true;
    if (node.asteriskToken) fn.unsupported = '生成器的暂停与恢复';
    if (ts.canHaveDecorators(node) && ts.getDecorators(node)?.length) fn.unsupported = '装饰器可改变调用结果';
    if (/(?:^|[/._-])(?:spec|tests?|__tests__)(?:[./_-]|$)/i.test(file)) fn.test = true;
    declared.set(node, fn);
    if (assigned) declared.set(parent, fn);
    if (assigned && ts.isBinaryExpression(parent)) declared.set(parent.left, fn);
    if (ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent)) {
      if (!methods.has(name)) methods.set(name, []);
      methods.get(name).push(fn.id);
    }
    units.push([node, fn]);
    output.functions.push(fn);
    exported = false;
  } else if (ts.isImportDeclaration(node) && node.moduleSpecifier.text?.startsWith('.') &&
             !resolve(node.moduleSpecifier.text, node.getSourceFile().fileName)) {
    warn(node, '相对导入缺失或存在多个候选 ' + node.moduleSpecifier.text);
  }
  ts.forEachChild(node, child => register(child, owners, exported));
}
for (const tree of files.values()) if (!tree.isDeclarationFile) register(tree);
for (const tree of files.values()) {
  const module = checker.getSymbolAtLocation(tree);
  if (!module) continue;
  for (let exported of checker.getExportsOfModule(module)) {
    if (exported.flags & ts.SymbolFlags.Alias) exported = checker.getAliasedSymbol(exported);
    for (const d of exported.declarations || []) {
      if (declared.has(d)) declared.get(d).public = true;
    }
  }
}

function unwrap(n) {
  while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) ||
      ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n) || ts.isSatisfiesExpression(n))) n = n.expression;
  return n;
}
function callTarget(expr) {
  expr = unwrap(expr);
  const prop = ts.isPropertyAccessExpression(expr);
  let symbol = checker.getSymbolAtLocation(prop ? expr.name : expr);
  if (symbol?.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)) return {candidates:[]};
  if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const definitions = [...new Set((symbol?.declarations || []).map(d => declared.get(d)?.id).filter(Boolean))];
  if (definitions.length === 1) return {target:definitions[0], candidates:[]};
  if (definitions.length > 1) return {candidates:definitions};
  // An unknown receiver cannot be bound even if there is only one namesake.
  const candidates = prop ? methods.get(expr.name.text) ?? [] : [];
  return {candidates};
}
function literal(node, allowConst = true) {
  node = unwrap(node);
  let value;
  if (!node) return {value:'undefined'};
  if (ts.isStringLiteralLike(node)) value = node.text;
  else if (ts.isNumericLiteral(node)) value = Number(node.text);
  else if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand) &&
      node.operator === ts.SyntaxKind.MinusToken) value = -Number(node.operand.text);
  else if (allowConst && ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.isIdentifier(decl.name) &&
        (decl.parent.flags & ts.NodeFlags.Const)) {
      const bound = literal(decl.initializer, false);
      if (bound.key) return bound;
    }
  }
  else if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword)
    value = node.kind === ts.SyntaxKind.TrueKeyword;
  else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
    value = checker.getConstantValue(node);
  if (value === undefined || (typeof value === 'string' && !value.isWellFormed())) return {value:text(node)};
  return {value:String(value), key:typeof value + ':' + value};
}
function constant(node) {
  const kind = unwrap(node)?.kind;
  if (kind === ts.SyntaxKind.TrueKeyword) return true;
  if (kind === ts.SyntaxKind.FalseKeyword) return false;
}
function binding(node) {
  node = unwrap(node);
  if (ts.isAwaitExpression(node)) node = unwrap(node.expression);
  if (ts.isCallExpression(node)) return 'call:' + node.getStart();
  if (!ts.isIdentifier(node)) return;
  const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
  if (decl && ts.isVariableDeclaration(decl)) return 'var:' + decl.getStart();
}
function equality(expr) {
  expr = unwrap(expr);
  if (!ts.isBinaryExpression(expr)) return;
  const op = expr.operatorToken.kind;
  if (op === ts.SyntaxKind.BarBarToken) {
    const left = equality(expr.left), right = equality(expr.right);
    if (left?.selector && left.selector === right?.selector)
      return {selector:left.selector, keys:[...left.keys, ...right.keys], coercive:left.coercive || right.coercive};
  }
  if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.EqualsEqualsToken) return;
  for (const [ref, test] of [[expr.left,expr.right], [expr.right,expr.left]]) {
    const selector = binding(ref), key = literal(test).key;
    if (selector && key) return {selector, keys:[key], coercive:op === ts.SyntaxKind.EqualsEqualsToken};
  }
}

// Keep object keys tied to actual declarations. The Python projection handles
// the same small set of table operations for all supported front ends.
function tableLiteral(expr) {
  expr = unwrap(expr);
  if (!expr || !ts.isObjectLiteralExpression(expr)) return;
  const keys = [];
  let dynamic = false;
  for (const field of expr.properties) {
    if (!ts.isPropertyAssignment(field) ||
        !(ts.isStringLiteralLike(field.name) || ts.isIdentifier(field.name)) ||
        field.name.text === '__proto__' || !field.name.text.isWellFormed()) {
      dynamic = true;
      continue;
    }
    keys.push(field.name.text);
    if (!literal(field.initializer).key) dynamic = true;
  }
  return {line:start(expr), keys, dynamic};
}

function tableAction(stmt) {
  if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1) {
    const decl = stmt.declarationList.declarations[0];
    if (!decl.initializer || !ts.isIdentifier(decl.name)) return;
    const name = binding(decl.name), value = unwrap(decl.initializer);
    if (ts.isObjectLiteralExpression(value)) return {name, ...tableLiteral(value)};
    if (ts.isIdentifier(value)) return {name, alias:binding(value)};
  }
  if (!ts.isExpressionStatement(stmt)) return;
  const expr = unwrap(stmt.expression);
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const lhs = unwrap(expr.left);
    if (ts.isElementAccessExpression(lhs)) {
      const key = ts.isStringLiteralLike(lhs.argumentExpression) && lhs.argumentExpression.text.isWellFormed()
        ? lhs.argumentExpression.text : undefined;
      return {write:binding(lhs.expression), key, dynamic:key == null || key === '__proto__' || !literal(expr.right).key};
    }
    if (ts.isPropertyAccessExpression(lhs)) return {write:binding(lhs.expression), key:lhs.name.text,
      dynamic:lhs.name.text === '__proto__' || !literal(expr.right).key};
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) &&
      text(expr.expression) === 'Object.assign' && expr.arguments.length) {
    const patch = expr.arguments.length === 2 ? tableLiteral(expr.arguments[1]) : undefined;
    return {write:binding(expr.arguments[0]), patch:patch?.keys, dynamic:patch?.dynamic ?? true};
  }
}

function tableLookup(expr) {
  if (!expr) return;
  const fallback = ts.isBinaryExpression(expr) && ['??','||'].includes(expr.operatorToken.getText());
  if (fallback) expr = unwrap(expr.left);
  if (!ts.isElementAccessExpression(expr) || expr.questionDotToken) return;
  const selector = binding(expr.argumentExpression);
  if (!selector) return;
  return {selector, table:binding(expr.expression), inline:tableLiteral(expr.expression),
    line:start(expr), condition:text(expr), missing:'undefined', default:fallback};
}

function analyze(node, fn) {
  const calls = new Map();
  fn._defaults = node.parameters.map(p => p.initializer ? literal(p.initializer).key || '?' : '?');
  function parameter(expr) {
    expr = unwrap(expr);
    if (!ts.isIdentifier(expr)) return;
    const decl = checker.getSymbolAtLocation(expr)?.valueDeclaration;
    if (decl && ts.isParameter(decl) && decl.parent === node && !decl.dotDotDotToken) return text(expr);
  }
  function predicate(expr) {
    expr = unwrap(expr);
    if (!ts.isBinaryExpression(expr)) return;
    const op = expr.operatorToken.getText();
    if (!['===','!==','==','!=','<','<=','>','>='].includes(op)) return;
    const opposite = {'<':'>','<=':'>=','>':'<','>=':'<='};
    const left = parameter(expr.left);
    const param = left ?? parameter(expr.right);
    const key = literal(left ? expr.right : expr.left).key;
    if (param && key) return {param, op:left ? op : opposite[op] ?? op, key};
  }
  function capture(expr) {
    const found = [], extraBranches = [];
    function visit(n, condition = '') {
      if (!n || ts.isFunctionLike(n) || ts.isTypeNode(n)) return;
      const under = c => condition ? '(' + condition + ') && (' + c + ')' : c;
      if (ts.isConditionalExpression(n)) {
        const test = text(n.condition);
        extraBranches.push({line:start(n), kind:'ternary', condition:test});
        visit(n.condition,condition);
        visit(n.whenTrue,under(test));
        visit(n.whenFalse,under('!(' + test + ')'));
        return;
      }
      if (ts.isBinaryExpression(n) && ['&&','||','??'].includes(n.operatorToken.getText())) {
        const op = n.operatorToken.getText(), left = text(n.left);
        const test = op === '&&' ? left : op === '||' ? '!(' + left + ')' : left + ' == null';
        extraBranches.push({line:start(n),kind:op,condition:test});
        visit(n.left,condition);
        visit(n.right,under(test));
        return;
      }
      ts.forEachChild(n, child => visit(child, condition));
      if (!ts.isCallExpression(n) && !ts.isNewExpression(n)) return;
      const name = text(n.expression);
      const call = {name, line:start(n), ...callTarget(n.expression), _bind:'call:' + n.getStart()};
      if (fn.declarations && ts.isCallExpression(n)) call._response = expressResponse(node, n);
      if (call.target) {
        call._arguments = (n.arguments ?? []).map(arg => literal(arg).key || (parameter(arg) ? '' : '?'));
      }
      if (condition) call.condition = condition;
      if (ts.isAwaitExpression(n.parent)) call.awaited = true;
      if (n.questionDotToken || n.expression.questionDotToken) {
        delete call._bind;
        call.optional = true;
      }
      if (/^(?:assert(?:\.|$)|expect$|strictEqual$)/.test(name)) fn.assertions.push(location(n));
      calls.set(n, call);
      found.push(call);
    }
    visit(expr);
    return {calls:found, extraBranches};
  }
  function step(n) {
    const result = {kind:'step', ...location(n), ...capture(n), _table:tableAction(n)};
    if (ts.isVariableStatement(n) && n.declarationList.declarations.length === 1) {
      const decl = n.declarationList.declarations[0];
      let init = unwrap(decl.initializer);
      if (init && ts.isAwaitExpression(init)) init = unwrap(init.expression);
      if (calls.get(init)?._bind && ts.isIdentifier(decl.name))
        calls.get(init)._bind = binding(decl.name);
    }
    return result;
  }
  function outcome(n, expr, kind) {
    expr = unwrap(expr);
    if (expr && ts.isConditionalExpression(expr)) {
      return {kind:'if', branch:'ternary', ...location(expr.condition), condition:text(expr.condition), constant:constant(expr.condition),
        ...capture(expr.condition), _predicate:predicate(expr.condition), yes:[outcome(expr.whenTrue, expr.whenTrue, kind)],
        no:[outcome(expr.whenFalse, expr.whenFalse, kind)]};
    }
    return {kind, ...location(n), ...capture(expr), ...literal(expr),
      _lookup:kind === 'return' ? tableLookup(expr) : undefined};
  }
  const block = n => !n ? [] : ts.isBlock(n) ? n.statements.flatMap(statement) : statement(n);
  function statement(n) {
    if (ts.isBlock(n)) return block(n);
    if (ts.isFunctionDeclaration(n) || ts.isEmptyStatement(n)) return [];
    if (ts.isReturnStatement(n) || ts.isThrowStatement(n))
      return [outcome(n, n.expression, ts.isReturnStatement(n) ? 'return' : 'raise')];
    if (ts.isIfStatement(n)) {
      return [{kind:'if', ...location(n.expression), line:start(n), condition:text(n.expression),
        ...capture(n.expression), ...equality(n.expression), constant:constant(n.expression), _predicate:predicate(n.expression),
        yes:block(n.thenStatement), no:block(n.elseStatement),
        fallback:!!n.elseStatement && !ts.isIfStatement(n.elseStatement)}];
    }
    if (ts.isSwitchStatement(n)) {
      const result = {kind:'switch', ...location(n.expression), line:start(n), condition:text(n.expression),
        ...capture(n.expression), selector:binding(n.expression), _parameter:parameter(n.expression), arms:[]};
      for (const clause of n.caseBlock.clauses) {
        const label = clause.expression, value = literal(label);
        if (label) {
          const info = capture(label);
          if (info.calls.length) fn.unsupported = '含调用的 case 表达式';
          result.calls.push(...info.calls);
        }
        result.arms.push({default:!label, labels:label ? [text(label)] : [], values:label ? [value.value] : [],
          keys:label ? [value.key || ''] : [], body:clause.statements.flatMap(statement), fallthrough:true, operator:'==='});
      }
      return [result];
    }
    if (ts.isIterationStatement(n, false)) {
      const range = ts.isForOfStatement(n) || ts.isForInStatement(n);
      const test = n.condition ?? n.expression;
      const condition = range ? text(n.initializer) + (ts.isForOfStatement(n) ? ' of ' : ' in ') + text(test)
        : test ? text(test) : 'true';
      const info = capture(test);
      const doWhile = ts.isDoStatement(n);
      const result = {kind:'loop', branch:doWhile ? 'do-while' : ts.isWhileStatement(n) ? 'while' : 'for',
        ...location(test ?? n), line:doWhile ? start(test) : start(n), condition,
        infinite:!test, constant:range ? undefined : constant(test), doWhile,
        ...info, yes:block(n.statement), post:n.incrementor ? [step(n.incrementor)] : []};
      return !range && n.initializer ? [step(n.initializer), result] : [result];
    }
    if (ts.isContinueStatement(n) || ts.isBreakStatement(n)) {
      if (n.label) fn.unsupported = '带标签的控制流';
      return [{kind:ts.isContinueStatement(n) ? 'continue' : 'break', ...location(n)}];
    }
    if (ts.isTryStatement(n)) {
      fn.unsupported = '异常捕获或 finally';
      const items = [{kind:'try', ...location(n.tryBlock), yes:block(n.tryBlock)}];
      if (n.catchClause) items.push({kind:'catch', ...location(n.catchClause),
        condition:n.catchClause.variableDeclaration?.getText() || 'catch', yes:block(n.catchClause.block)});
      if (n.finallyBlock) items.push({kind:'finally', ...location(n.finallyBlock), yes:block(n.finallyBlock)});
      return items;
    }
    if (ts.isLabeledStatement(n) || ts.isWithStatement(n)) {
      fn.unsupported = '带标签的控制流或 with 语句';
      return block(n.statement);
    }
    return [step(n)];
  }
  fn.body = ts.isBlock(node.body) ? block(node.body) : [outcome(node.body, node.body, 'return')];
}

// A call named get or post is not evidence by itself. Trace the receiver to a
// specific Express import and constructor using lexical symbols. Keep the path
// local to this registration, never guess the URL at which a router is mounted.
function expressDeclarations() {
  const verbs = new Set(['get','post','put','patch','delete','head','options','all']);
  const testFile = /(?:^|[/._-])(?:spec|tests?|__tests__)(?:[./_-]|$)/i;
  const handlers = new Map(units.map(([node, fn]) => [fn.id, {node,fn}]));
  const assigned = new Set(), aliases = new Map();
  const symbol = n => checker.getSymbolAtLocation(n);
  const variable = n => n && ts.isVariableDeclaration(n) && (n.parent.flags & ts.NodeFlags.Const);
  const site = n => ({file:short(n.getSourceFile().fileName), line:start(n)});
  function origin(ref) {
    const local = symbol(ts.isPropertyAccessExpression(ref) ? ref.name : ref);
    if (local?.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)) return;
    return local?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(local) : local;
  }
  function written(lhs) {
    lhs = unwrap(lhs);
    assigned.add(symbol(lhs));
    assigned.add(origin(lhs));
    if (ts.isPropertyAccessExpression(lhs) || ts.isElementAccessExpression(lhs)) {
      assigned.add(origin(lhs.expression));
    } else if (ts.isObjectLiteralExpression(lhs)) {
      for (const prop of lhs.properties) {
        if (ts.isPropertyAssignment(prop)) written(prop.initializer);
        if (ts.isSpreadAssignment(prop)) written(prop.expression);
        if (ts.isShorthandPropertyAssignment(prop)) assigned.add(checker.getShorthandAssignmentValueSymbol(prop));
      }
    } else if (ts.isArrayLiteralExpression(lhs)) {
      lhs.elements.forEach(written);
    } else if (ts.isSpreadElement(lhs)) {
      written(lhs.expression);
    }
  }
  const mutators = new Set(['push','pop','splice','shift','unshift','sort','reverse','fill','copyWithin']);
  function scanWrites(n) {
    if (variable(n) && ts.isIdentifier(n.name) && n.initializer && ts.isIdentifier(unwrap(n.initializer))) {
      aliases.set(symbol(n.name), symbol(unwrap(n.initializer)));
    } else if (ts.isBinaryExpression(n) && ts.isAssignmentOperator(n.operatorToken.kind)) {
      written(n.left);
    } else if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
      if (!ts.isVariableDeclarationList(n.initializer)) written(n.initializer);
    } else if (ts.isDeleteExpression(n)) {
      written(n.expression);
    } else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
        [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(n.operator)) {
      written(n.operand);
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
        mutators.has(n.expression.name.text)) {
      written(n.expression.expression);
    } else if (ts.isCallExpression(n) && n.arguments.length && ts.isPropertyAccessExpression(n.expression) &&
        ['Object.assign','Object.defineProperty','Object.defineProperties','Reflect.set'].includes(text(n.expression))) {
      written(n.arguments[0]);
    }
    ts.forEachChild(n, scanWrites);
  }
  function required(expr) {
    return expr && ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) &&
      expr.expression.text === 'require' && !symbol(expr.expression)?.declarations?.length &&
      expr.arguments.length === 1 && ts.isStringLiteral(expr.arguments[0]) && expr.arguments[0].text === 'express';
  }
  function factory(expr) {
    expr = unwrap(expr);
    if (required(expr)) return 'app';
    if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'Router' &&
        factory(expr.expression) === 'app') return 'router';
    if (!ts.isIdentifier(expr)) return;
    const ref = symbol(expr);
    if (!ref || assigned.has(ref) || ref.declarations?.length !== 1) return;
    const d = ref.declarations[0];
    if (ts.isTypeOnlyImportOrExportDeclaration(d)) return;
    const source = ts.findAncestor(d, ts.isImportDeclaration);
    if (source?.moduleSpecifier.text === 'express') {
      if (ts.isImportClause(d) || ts.isNamespaceImport(d)) return 'app';
      if (ts.isImportSpecifier(d) && (d.propertyName ?? d.name).text === 'Router') return 'router';
    }
    if (variable(d) && required(unwrap(d.initializer))) return 'app';
    if (ts.isBindingElement(d) && (d.propertyName ?? d.name).text === 'Router') {
      const decl = d.parent.parent;
      if (variable(decl) && required(unwrap(decl.initializer))) return 'router';
    }
  }
  function receiver(ref) {
    if (!ts.isIdentifier(ref)) return;
    const value = symbol(ref), decl = value?.valueDeclaration;
    if (!variable(decl) || assigned.has(value) || decl.getStart() >= ref.getStart()) return;
    const init = unwrap(decl.initializer);
    return init && ts.isCallExpression(init) && factory(init.expression) && decl;
  }
  function handler(expr) {
    expr = unwrap(expr);
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return declared.get(expr);
    if (ts.isPropertyAccessExpression(expr)) {
      if (!symbol(expr.expression)?.declarations?.some(ts.isNamespaceImport)) return;
    } else if (!ts.isIdentifier(expr) || assigned.has(symbol(expr))) return;
    const target = handlers.get(callTarget(expr).target);
    if (!target) return;
    const {node,fn} = target;
    if (ts.isFunctionDeclaration(node) && (!node.name || !assigned.has(symbol(node.name)))) return fn;
    if (variable(node.parent) && !assigned.has(symbol(node.parent.name))) return fn;
  }
  // Preserve the literal order and source of a middleware list. The order of
  // callbacks at runtime depends on next(), errors and effects of middleware.
  // No element, even a final inline function, is a sole registered handler.
  function chain(args) {
    const handlers = [];
    let source;
    if (args.length === 1) {
      let expr = unwrap(args[0]);
      if (!ts.isArrayLiteralExpression(expr)) {
        if (ts.isPropertyAccessExpression(expr)) {
          if (!symbol(expr.expression)?.declarations?.some(ts.isNamespaceImport)) return;
        } else if (!ts.isIdentifier(expr)) return;
        const ref = origin(expr);
        if (!ref || assigned.has(ref) || ref.declarations?.length !== 1) return;
        const d = ref.declarations[0];
        if (!variable(d) || !d.initializer || !ts.isIdentifier(d.name)) return;
        expr = unwrap(d.initializer);
        if (!ts.isArrayLiteralExpression(expr)) return;
        source = {...site(d), name:text(d.name)};
      }
      args = expr.elements;
    }
    if (!args.length || args.length > 128) return;
    for (const element of args) {
      const expr = unwrap(element);
      if (ts.isOmittedExpression(expr) || ts.isSpreadElement(expr) || ts.isArrayLiteralExpression(expr)) return;
      const fn = handler(expr);
      const entry = {...site(expr), name:fn?.symbol ?? text(ts.isCallExpression(expr) ? expr.expression : expr)};
      if (fn) entry.target = fn.id;
      handlers.push(entry);
    }
    return {binding:'middleware-chain', handlers, ...(source && {source})};
  }
  function registration(call) {
    const method = call.expression.name.text;
    if (!verbs.has(method) || call.questionDotToken || call.expression.questionDotToken) return;
    let base = unwrap(call.expression.expression);
    let [route, ...args] = call.arguments;
    if (ts.isCallExpression(base) && ts.isPropertyAccessExpression(base.expression) &&
        base.expression.name.text === 'route' && base.arguments.length === 1) {
      route = base.arguments[0];
      args = [...call.arguments];
      base = unwrap(base.expression.expression);
    } else if (method === 'get' && !args.length) return; // app.get(setting)
    const decl = receiver(base);
    if (!decl) return;
    if (!route || !ts.isStringLiteralLike(route) || !/^\/[^\x00-\x1f]*$/.test(route.text) ||
        !route.text.isWellFormed() || route.text.length > 500) {
      return warn(call, 'Express 路径不是可核对的字面量，未绑定入口');
    }
    const registration = {kind:'http', framework:'express', method:method === 'all' ? '*' : method.toUpperCase(),
      path:route.text, receiver:text(base), receiverSite:site(decl), ...site(call)};
    if (end(call) !== start(call)) registration.end = end(call);
    const fn = args.length === 1 && handler(args[0]);
    if (!fn) {
      const evidence = chain(args);
      if (!evidence) return warn(call, 'Express 处理函数动态绑定或中间件顺序未知，未绑定入口');
      diagnostics.push({...site(call), message:'Express 中间件链有多个处理步骤，需核对 next() 和错误分流',
        registration:{...registration, ...evidence, confidence:'candidate'}});
      return;
    }
    (fn.declarations ??= []).push({...registration, confidence:'declaration'});
  }
  function visit(n) {
    if (ts.isIfStatement(n) && constant(n.expression) !== undefined) {
      const active = constant(n.expression) ? n.thenStatement : n.elseStatement;
      if (active) visit(active);
      return;
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) registration(n);
    ts.forEachChild(n, visit);
  }
  for (const tree of files.values()) scanWrites(tree);
  // A replacement through a const alias also invalidates the original
  // receiver. Aliases never establish a new response receiver by themselves.
  for (const ref of assigned) if (ref && aliases.has(ref)) assigned.add(aliases.get(ref));
  for (const [name,tree] of files) if (!testFile.test(short(name)) && !tree.isDeclarationFile) visit(tree);

  // Only the second runtime parameter of a directly registered, ordinary
  // Express handler is a response. Never guess by the spelling "res".
  const responseParams = new Map();
  for (const [node,fn] of units) {
    if (!fn.declarations?.some(d => d.framework === 'express')) continue;
    const params = node.parameters.filter(p => !(ts.isIdentifier(p.name) && p.name.text === 'this'));
    if (params.length < 2 || params.length > 3 || params.some(p => p.dotDotDotToken)) continue;
    const param = params[1];
    if (!ts.isIdentifier(param.name)) continue;
    const ref = symbol(param.name);
    if (!ref || ref.declarations?.length !== 1 || assigned.has(ref)) continue;
    responseParams.set(node, ref);
  }
  function statusCode(arg) {
    arg = unwrap(arg);
    const n = arg && ts.isNumericLiteral(arg) ? Number(arg.text) : NaN;
    if (Number.isInteger(n) && n >= 100 && n <= 599) return n;
  }
  return (node, call) => {
    const response = responseParams.get(node), prop = call.expression;
    if (!response || !ts.isPropertyAccessExpression(prop) || prop.questionDotToken || call.questionDotToken ||
        call.arguments.some(ts.isSpreadElement)) return;
    const method = prop.name.text, args = call.arguments;
    let receiver = unwrap(prop.expression), code;
    // Only a same-expression status() chain binds the code to a subsequent
    // send. Separate statements can have intervening effects and branches.
    if (ts.isCallExpression(receiver) && !receiver.questionDotToken && receiver.arguments.length === 1 &&
        ts.isPropertyAccessExpression(receiver.expression) && !receiver.expression.questionDotToken &&
        receiver.expression.name.text === 'status') {
      code = receiver.arguments[0];
      receiver = unwrap(receiver.expression.expression);
    }
    if (!ts.isIdentifier(receiver) || symbol(receiver) !== response) return;
    switch (method) {
      case 'status': case 'sendStatus':
        if (args.length !== 1) return;
        code = args[0];
        break;
      case 'render':
        // render(view, callback) produces HTML for that callback instead.
        if (args.length !== 1 && !(args.length === 2 && ts.isObjectLiteralExpression(unwrap(args[1])))) return;
        break;
      case 'redirect':
        if (args.length !== 1 && args.length !== 2) return;
        code = args.length === 2 ? args[0] : undefined;
        break;
      case 'json': case 'send':
        if (args.length > 1) return;
        break;
      case 'end':
        break;
      default:
        return;
    }
    const status = statusCode(code);
    const row = {framework:'express', kind:method === 'status' ? 'status' : 'send', method,
      receiver:text(receiver), line:start(prop.name), end:end(call), text:text(call), status};
    if (status && start(unwrap(code)) > row.line) row.statusLine = start(unwrap(code));
    return row;
  };
}

const expressResponse = expressDeclarations();
for (const [node, fn] of units) analyze(node, fn);
process.stdout.write(JSON.stringify(output));
