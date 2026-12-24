// Only the compiler parser. Never load a project configuration or evaluate source code.
const ts = require(process.argv[2])
require('node:assert/strict').equal(ts.version, '5.9.3')
const input = require('node:readline').createInterface({ input: process.stdin })
input.on('line', line => {
  const [file, text] = JSON.parse(line)
  const kind = file.endsWith('.jsx') ? ts.ScriptKind.JSX : file.endsWith('.tsx') ? ts.ScriptKind.TSX :
    /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  if (source.parseDiagnostics.length) return console.log(JSON.stringify([file, null]))
  const rows = []
  function point(i) {
    const {line, character} = source.getLineAndCharacterOfPosition(i)
    return [line + 1, character + 1]
  }
  function walk(node, scope) {
    let name = node.name, type
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isMethodSignature(node) ||
        ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) type = 'function'
    if (ts.isConstructorDeclaration(node)) {
      name = node.getChildren(source).find(x => x.kind === ts.SyntaxKind.ConstructorKeyword)
      type = 'function'
    }
    if (ts.isClassDeclaration(node)) type = 'class'
    if (ts.isEnumDeclaration(node)) type = 'enum'
    if (ts.isInterfaceDeclaration(node)) type = 'interface'
    if (ts.isTypeAliasDeclaration(node)) type = 'type'
    if (ts.isVariableDeclaration(node) && node.initializer &&
        (ts.isFunctionExpression(node.initializer) || ts.isArrowFunction(node.initializer))) type = 'function'
    if (type && name && (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || name.kind === ts.SyntaxKind.ConstructorKeyword)) {
      const label = name.getText(source)
      rows.push([type, scope, label, ...point(name.getStart(source)), ...point(name.getEnd())])
      scope = [...scope, label]
    }
    ts.forEachChild(node, child => walk(child, scope))
  }
  walk(source, [])
  console.log(JSON.stringify([file, rows]))
})
