// Exhaust the declared entry points for the selected types, independent of inferred effects.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import ts from 'typescript'
import {inputOptions, sources} from '../sources.mjs'

function entries(lang, file, text, subjects) {
  if (lang === 'py' || lang === 'go') {
    const helper = fileURLToPath(new URL('./enumerate.py', import.meta.url))
    return JSON.parse(execFileSync(process.env.INVARIA_PYTHON || 'python3', ['-I', '-B', '-S', helper], {
      input: JSON.stringify({lang, file, text, subjects}),
    }))
  }
  assert(['ts', 'js'].includes(lang))
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  assert.deepEqual(source.parseDiagnostics, [])
  const rows = []
  for (const decl of source.statements) {
    if (!ts.isClassDeclaration(decl) || !subjects.includes(decl.name?.text)) continue
    for (const member of decl.members) {
      const role = ts.isConstructorDeclaration(member) ? 'constructor' :
        ts.isMethodDeclaration(member) ? 'method' :
        ts.isGetAccessorDeclaration(member) ? 'getter' :
        ts.isSetAccessorDeclaration(member) ? 'setter' : null
      if (!role || !member.body) continue
      if (member.name && ts.isPrivateIdentifier(member.name)) continue
      if (ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) continue
      const start = source.getLineAndCharacterOfPosition(member.getStart(source))
      const stop = source.getLineAndCharacterOfPosition(member.getEnd())
      rows.push({
        file, owner: decl.name.text, name: member.name?.getText(source) ?? role, role,
        line: start.line + 1, column: start.character + 1, end: stop.line + 1, endColumn: stop.character + 1,
      })
    }
  }
  return rows
}

export function census(projects, root) {
  return projects.map(project => {
    const {repo, rev, cohort, lang, subjects, focus} = project
    const files = sources(project, root)
    const sites = focus.flatMap(file => {
      const rows = entries(lang, file, files[file], subjects[file])
      assert.deepEqual(new Set(rows.map(s => s.owner)), new Set(subjects[file]), file)
      return rows
    })
    return {repo, rev, cohort, lang, sites}
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {root, out} = inputOptions({}, import.meta.url)
  const projects = JSON.parse(readFileSync(join(out, 'projects.json')))
  console.log(JSON.stringify(census(projects, root), null, 2))
}
