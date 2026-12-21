// Static front end, adapted from the repository's facts_go.go virtual importer.
// The project exists only in memory. Only the trusted SDK can supply other types.
package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/build"
	"go/importer"
	"go/parser"
	"go/scanner"
	"go/token"
	"go/types"
	"io/fs"
	"os"
	"path"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
)

type row map[string]any
type group struct {
	files    []*ast.File
	pkg      *types.Package
	checking bool
	info     *types.Info
}
type snapshot map[string]*group

var (
	sources                                     map[string]string
	positions                                   = token.NewFileSet()
	groups                                      = snapshot{}
	sdk                                         = importer.Default()
	symbols, calls, imports, accesses, problems = []row{}, []row{}, []row{}, []row{}, []row{}
	queries                                     = []row{}
	exports                                     = map[string]string{}
	states, functions                           = map[types.Object]string{}, map[types.Object]string{}
	receiverTypes                               = map[types.Object]bool{}
)

func coord(p token.Pos) token.Position {
	// Ignore //line directives supplied by a pull request.
	return positions.PositionFor(p, false)
}
func loc(p token.Position) row {
	lineStart := p.Offset - p.Column + 1
	before := sources[p.Filename][lineStart:p.Offset]
	return row{"file": p.Filename, "line": p.Line, "column": len(utf16.Encode([]rune(before))) + 1}
}
func at(n ast.Node, fields ...any) row {
	item := loc(coord(n.Pos()))
	item["end"] = coord(n.End() - 1).Line
	for i := 0; i < len(fields); i += 2 {
		item[fields[i].(string)] = fields[i+1]
	}
	return item
}
func issue(p token.Position, message string) {
	item := loc(p)
	item["message"] = message
	problems = append(problems, item)
}
func (s snapshot) Import(key string) (*types.Package, error) {
	if key == "C" {
		if cModule != nil {
			return cModule, nil
		}
		return nil, fmt.Errorf("missing or unsupported cgo preamble")
	}
	g := s[key]
	// An empty, sealed package models only the conventional side-effect
	// import. No symbols, driver code or target dependencies are loaded.
	if g == nil && key == sqliteDriver.Path() {
		return sqliteDriver, nil
	}
	if g == nil && key != "." && fs.ValidPath(key) && !strings.ContainsAny(key, "\\:") {
		ctx := build.Default
		ctx.GOPATH = ""
		if pkg, err := ctx.Import(key, "", build.FindOnly); err == nil && pkg.Goroot {
			return sdk.Import(key)
		}
	}
	if g == nil || g.checking {
		return nil, fmt.Errorf("unresolved or cyclic snapshot package %q", key)
	}
	if g.pkg == nil {
		g.checking = true
		g.info = &types.Info{Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{},
			Types:      map[ast.Expr]types.TypeAndValue{},
			Selections: map[*ast.SelectorExpr]*types.Selection{}, Instances: map[*ast.Ident]types.Instance{}}
		c := types.Config{Importer: s, Error: func(err error) {
			e := err.(types.Error)
			if !e.Pos.IsValid() {
				e.Pos = g.files[0].Pos()
			}
			issue(coord(e.Pos), e.Msg)
		}}
		g.pkg, _ = c.Check(key, positions, g.files, g.info)
		g.checking = false
	}
	return g.pkg, nil
}

func (g *group) object(x ast.Expr) types.Object {
	switch n := ast.Unparen(x).(type) {
	case *ast.Ident:
		return g.info.ObjectOf(n)
	case *ast.SelectorExpr:
		return g.info.ObjectOf(n.Sel)
	}
	return nil
}

// Use type-checker identity, including promoted methods on embedded types and
// instantiated generic receivers. Never resolve interface dispatch by spelling.
func receiver(fn *types.Func) types.Type {
	sig, ok := fn.Type().(*types.Signature)
	if !ok || sig.Recv() == nil {
		return nil
	}
	t := types.Unalias(sig.Recv().Type())
	if p, ok := t.(*types.Pointer); ok {
		t = types.Unalias(p.Elem())
	}
	return t
}

func (g *group) declare(n ast.Node, name *ast.Ident, doc *ast.CommentGroup, kind string, table map[types.Object]string) {
	obj := g.info.Defs[name]
	if obj == nil || name.Name == "_" {
		return
	}
	label := name.Name
	if fn, ok := obj.(*types.Func); ok {
		if recv := receiver(fn); recv != nil {
			named, ok := recv.(*types.Named)
			if !ok {
				issue(coord(n.Pos()), "Unresolved Go method receiver")
				return
			}
			receiverTypes[named.Obj()] = true
			label = named.Obj().Name() + "." + label
		}
	}
	id := coord(name.Pos()).Filename + "#" + label
	if label == "init" {
		p := coord(name.Pos())
		id += fmt.Sprintf("@%d.%d", p.Line, p.Column)
	}
	table[obj] = id
	if obj.Exported() {
		exports[id] = id
	}
	declaration := at(n, "id", id, "kind", kind, "name", label, "doc", strings.TrimSpace(doc.Text()))
	if fn, ok := obj.(*types.Func); ok {
		s := types.TypeString(fn.Type(), nil)
		if recv := fn.Type().(*types.Signature).Recv(); recv != nil {
			s = types.TypeString(recv.Type(), nil) + "." + s
		}
		declaration["signature"] = s
		declaration["signatureKind"] = "typed"
	}
	symbols = append(symbols, declaration)
}
func (g *group) collect(file *ast.File) {
	for _, decl := range file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			if d.Body == nil {
				issue(coord(d.Pos()), "Missing Go function implementation")
			}
			g.declare(d, d.Name, d.Doc, "function", functions)
			g.collectDispatch(d)
		case *ast.GenDecl:
			if d.Tok != token.VAR {
				continue
			}
			for _, spec := range d.Specs {
				v := spec.(*ast.ValueSpec)
				for i, name := range v.Names {
					obj := g.info.Defs[name]
					if obj == nil {
						continue
					}
					t, ok := obj.Type().Underlying().(*types.Map)
					if !ok {
						continue
					}
					if _, ok := t.Elem().Underlying().(*types.Basic); !ok {
						continue
					}
					if _, ok := t.Key().Underlying().(*types.Basic); !ok {
						continue
					}
					if i < len(v.Values) {
						expr := v.Values[i]
						if _, lit := expr.(*ast.CompositeLit); !lit {
							call, isCall := expr.(*ast.CallExpr)
							if !isCall || g.object(call.Fun) != types.Universe.Lookup("make") {
								continue
							}
						}
					}
					g.declare(v, name, d.Doc, "state", states)
				}
			}
		}
	}
}

func dependency(n ast.Node, target string) {
	dependencyWithProof(n, target, nil)
}
func dependencyWithProof(n ast.Node, target string, proof row) {
	file, name, _ := strings.Cut(target, "#")
	if file != coord(n.Pos()).Filename {
		imports = append(imports, annotate(at(n, "target", file, "names", []string{name}), proof))
	}
}
func (g *group) analyze(file *ast.File) {
	parents := map[ast.Node]ast.Node{}
	var stack []ast.Node
	type alias struct{ lhs, rhs ast.Expr }
	var aliases []alias
	reassigned := map[types.Object]bool{}
	for _, imp := range file.Imports {
		key, _ := strconv.Unquote(imp.Path.Value)
		if key == "unsafe" || key == "reflect" && groups[key] != nil {
			issue(coord(imp.Pos()), "Unsafe or reflective access requires review")
		}
		if (key == "database/sql" || key == sqliteDriver.Path()) && groups[key] != nil {
			issue(coord(imp.Pos()), "Shadowed database/sql or sqlite3 driver requires review")
		}
		if pkg := groups[key]; pkg != nil && imp.Name != nil && imp.Name.Name == "_" {
			imports = append(imports, at(imp, "target", coord(pkg.files[0].Pos()).Filename, "names", []string{"*"}))
		}
	}
	ast.Inspect(file, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return true
		}
		if len(stack) > 0 {
			parents[n] = stack[len(stack)-1]
		}
		stack = append(stack, n)
		if id, ok := n.(*ast.Ident); ok && id.Name == "C" && allowedC[coord(id.Pos()).Filename] != nil && g.info.Defs[id] != nil {
			issue(coord(id.Pos()), "Shadowed cgo namespace requires review")
		}
		if a, ok := n.(*ast.AssignStmt); ok {
			for _, lhs := range a.Lhs {
				if name, ok := ast.Unparen(lhs).(*ast.Ident); ok && g.info.Uses[name] != nil {
					reassigned[g.info.Uses[name]] = true
				}
			}
			if a.Tok == token.DEFINE && len(a.Lhs) == 1 && len(a.Rhs) == 1 {
				aliases = append(aliases, alias{a.Lhs[0], a.Rhs[0]})
			}
		}
		if p, ok := n.(*ast.UnaryExpr); ok && p.Op == token.AND {
			reassigned[g.object(p.X)] = true
		}
		if r, ok := n.(*ast.RangeStmt); ok && r.Tok == token.ASSIGN {
			for _, x := range []ast.Expr{r.Key, r.Value} {
				if x != nil {
					reassigned[g.object(x)] = true
				}
			}
		}
		if v, ok := n.(*ast.ValueSpec); ok && len(v.Names) == 1 && len(v.Values) == 1 {
			if def := g.info.Defs[v.Names[0]]; def != nil && def.Parent() != g.pkg.Scope() {
				aliases = append(aliases, alias{v.Names[0], v.Values[0]})
			}
		}
		return true
	})
	transparent := map[ast.Node]bool{}
	aliasCalls := map[types.Object]bool{}
	d := dispatch{g, map[types.Object]ast.Expr{}, map[types.Object]row{}}
	for _, a := range aliases {
		dst := g.object(a.lhs)
		if dst == nil || reassigned[dst] {
			continue
		}
		src := g.object(a.rhs)
		d.init[dst] = a.rhs
		proof := d.proof[src]
		if sel, ok := ast.Unparen(a.rhs).(*ast.SelectorExpr); ok {
			src, proof = d.method(sel)
		}
		if origin := states[src]; origin != "" {
			states[dst] = origin
			transparent[ast.Unparen(a.rhs)] = true
		} else if fn := functions[src]; fn != "" {
			functions[dst] = fn
			d.proof[dst] = proof
			if !aliasCalls[src] {
				dependencyWithProof(a.rhs, fn, proof)
			}
			aliasCalls[dst] = true
			transparent[ast.Unparen(a.rhs)] = true
		}
	}
	h := d.handles(parents)
	d.methodExpressions(h, parents, transparent)
	d.reflection(file, parents, transparent, h)
	sqlMethods := d.database(file, parents, reassigned)
	for id, obj := range g.info.Uses {
		if coord(id.Pos()).Filename != coord(file.Pos()).Filename {
			continue
		}
		var site ast.Expr = id
		proof := d.proof[obj]
		if sel, ok := parents[id].(*ast.SelectorExpr); ok && sel.Sel == id {
			if invalidC[sel] || sqlMethods[sel] || transparent[sel] {
				continue
			}
			site = sel
			if selection := g.info.Selections[sel]; selection != nil {
				obj, proof = d.method(sel)
				if obj == nil {
					d.unknownArgument(sel, parents)
					item := loc(coord(sel.Pos()))
					item["message"] = "Dynamic Go interface dispatch " + id.Name
					problems = append(problems, annotate(item, proof))
					continue
				}
			}
		}
		// A receiver type qualifies a method. Only the selected method can
		// constitute a call through the public API.
		if receiverTypes[obj] {
			continue
		}
		if transparent[site] {
			continue
		}
		binding, target := states[obj], functions[obj]
		foreign, native := cSymbols[obj]
		if binding == "" && target == "" && !native {
			if pkg := obj.Pkg(); pkg != nil && groups[pkg.Path()] != nil && obj.Parent() == pkg.Scope() && obj.Pos().IsValid() {
				dependency(site, coord(obj.Pos()).Filename+"#"+obj.Name())
			}
			continue
		}
		from := g.caller(site, parents)
		var parent ast.Node = parents[site]
		for {
			if _, ok := parent.(*ast.ParenExpr); !ok {
				break
			}
			parent = parents[parent]
		}
		if native {
			if !allowedC[coord(site.Pos()).Filename][foreign.Name] {
				issue(coord(site.Pos()), "Missing file-local cgo declaration for "+foreign.Name)
				continue
			}
			if foreign.Size == 0 {
				if call, ok := parent.(*ast.CallExpr); ok && ast.Unparen(call.Fun) == site {
					foreign.require(call, from, "call", "")
				} else {
					issue(coord(site.Pos()), "Indirect cgo function reference")
				}
				continue
			}
		}
		if target != "" {
			if !aliasCalls[obj] {
				dependencyWithProof(site, target, proof)
			}
			if _, instantiated := g.info.Instances[id]; instantiated {
				switch applied := parent.(type) {
				case *ast.IndexExpr:
					if ast.Unparen(applied.X) == site {
						site = applied
						parent = parents[site]
					}
				case *ast.IndexListExpr:
					if ast.Unparen(applied.X) == site {
						site = applied
						parent = parents[site]
					}
				}
			}
			if call, ok := parent.(*ast.CallExpr); ok && ast.Unparen(call.Fun) == site {
				calls = append(calls, annotate(at(call, "from", from, "to", target), proof))
			} else {
				issue(coord(site.Pos()), "Indirect Go function reference")
			}
			continue
		}
		if !native {
			dependency(site, binding)
		}
		kind, method := "unknown", "?"
		switch p := parent.(type) {
		case *ast.IndexExpr:
			if ast.Unparen(p.X) != site {
				break
			}
			kind, method = "read", "lookup"
			var item ast.Node = p
			for {
				if _, ok := parents[item].(*ast.ParenExpr); !ok {
					break
				}
				item = parents[item]
			}
			switch statement := parents[item].(type) {
			case *ast.AssignStmt:
				for _, lhs := range statement.Lhs {
					if lhs == item {
						kind, method = "write", statement.Tok.String()
					}
				}
			case *ast.IncDecStmt:
				kind, method = "write", statement.Tok.String()
			case *ast.UnaryExpr:
				if statement.Op == token.AND {
					kind, method = "unknown", "address"
				}
			case *ast.RangeStmt:
				if statement.Key == item || statement.Value == item {
					kind, method = "write", "range assignment"
				}
			}
		case *ast.AssignStmt:
			for _, lhs := range p.Lhs {
				if ast.Unparen(lhs) == site {
					kind, method = "write", "assign"
				}
			}
		case *ast.CallExpr:
			if len(p.Args) > 0 && ast.Unparen(p.Args[0]) == site {
				if b, ok := g.object(p.Fun).(*types.Builtin); ok {
					method = b.Name()
					switch method {
					case "delete", "clear":
						kind = "write"
					case "len":
						kind = "read"
					}
				}
			}
		case *ast.RangeStmt:
			if ast.Unparen(p.X) == site {
				kind, method = "read", "range"
			}
		}
		if native {
			foreign.require(site, from, kind, method)
		} else {
			accesses = append(accesses, at(site, "from", from, "binding", binding, "method", method, "kind", kind))
		}
	}
}

func main() {
	if err := decodeInput(json.NewDecoder(os.Stdin)); err != nil {
		panic(err)
	}
	names := []string{}
	for f := range sources {
		names = append(names, f)
	}
	sort.Strings(names)
	for _, f := range names {
		tree, err := parser.ParseFile(positions, f, sources[f], parser.ParseComments|parser.SkipObjectResolution)
		if err != nil {
			for _, e := range err.(scanner.ErrorList) {
				// Even a non-nil partial AST can have no token position.
				offset := min(max(0, e.Pos.Offset), len(sources[f]))
				before := sources[f][:offset]
				issue(token.Position{Filename: f, Offset: offset, Line: strings.Count(before, "\n") + 1,
					Column: offset - strings.LastIndex(before, "\n")}, e.Msg)
			}
			continue
		}
		key := strings.TrimPrefix(path.Dir(f), "src/")
		if module := os.Getenv("INVARIA_MODULE"); module != "" {
			key = path.Join(module, strings.TrimPrefix(strings.TrimPrefix(path.Dir(f), "src"), "/"))
		}
		if key == "C" {
			issue(coord(tree.Pos()), "C is reserved for the cgo importer")
			continue
		}
		if groups[key] == nil {
			groups[key] = &group{}
		}
		groups[key].files = append(groups[key].files, tree)
		preamble(tree)
		for _, comment := range tree.Comments {
			for _, line := range comment.List {
				if strings.HasPrefix(line.Text, "//go:") || strings.HasPrefix(line.Text, "// +build") {
					issue(coord(line.Pos()), "Go compiler directives require review")
				}
			}
		}
	}
	if os.Getenv("INVARIA_CGO_PHASE") == "collect" {
		json.NewEncoder(os.Stdout).Encode(cHeaders)
		return
	}
	finishC()
	keys := []string{}
	for k := range groups {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		groups.Import(k)
	}
	for _, k := range keys {
		g := groups[k]
		for _, f := range g.files {
			g.collect(f)
		}
	}
	for _, k := range keys {
		g := groups[k]
		for _, f := range g.files {
			g.analyze(f)
		}
	}
	json.NewEncoder(os.Stdout).Encode(row{"engine": "go-types@" + runtime.Version() + cVersion, "files": names, "requires": cRequests,
		"symbols": symbols, "exports": exports, "calls": calls, "accesses": accesses, "imports": imports, "problems": problems, "queries": queries})
}
