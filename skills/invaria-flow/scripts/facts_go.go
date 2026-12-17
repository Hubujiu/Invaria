// Static Go frontend. All source and module data comes from stdin. The type
// checker has no filesystem importer and cannot run builds or generators.
package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/constant"
	"go/parser"
	"go/scanner"
	"go/token"
	"go/types"
	"os"
	"path"
	"runtime"
	"sort"
	"strconv"
	"strings"
)

type row map[string]any
type group struct {
	files         []*ast.File
	info          *types.Info
	pkg           *types.Package
	defs          map[string][]string
	checking      bool
	invalidImport bool
	written       map[types.Object]bool
	templates     map[types.Object]bool
	name, id      string
}
type procedure struct {
	*group
	file   string
	body   *ast.BlockStmt
	sig    *ast.FuncType
	output row
	errors []int
	params map[token.Pos]string
}
type snapshot map[string]*group

// The type checker tolerates missing third-party libraries in a partial
// snapshot. A failure inside our own package graph needs its own source site,
// before go/types folds it into the other, expected type errors.
type localImports struct {
	packages snapshot
	from     *group
}

func (local localImports) Import(name string) (*types.Package, error) {
	pkg, err := local.packages.Import(name)
	if err != nil {
		local.from.importError(name, err)
	}
	return pkg, err
}

func (g *group) importError(name string, err error) {
	g.invalidImport = true
	site := raw(g.files[0].Name.Pos())
	for _, tree := range g.files {
		for _, spec := range tree.Imports {
			if path, e := strconv.Unquote(spec.Path.Value); e == nil && path == name {
				site = raw(spec.Path.Pos())
				break
			}
		}
	}
	diagnostics = append(diagnostics, row{"file": site.Filename, "line": site.Line,
		"message": fmt.Sprintf("Go 本地包无法解析 %s，相关调用关系需核对。%v", name, err)})
}

var (
	sources     = map[string]string{}
	modules     = map[string]string{}
	positions   = token.NewFileSet()
	packages    = snapshot{}
	functions   []*procedure
	byPos       = map[token.Pos]*procedure{}
	methods     = map[string][]string{}
	counts      = map[string]int{}
	diagnostics = []row{}
)

// Unknown dependencies get empty packages. We can still resolve the caller's
// local declarations without importing anything from a module cache or GOROOT.
func (s snapshot) Import(name string) (*types.Package, error) {
	g := s[name]
	if g == nil {
		ext := types.NewPackage(name, path.Base(name))
		ext.MarkComplete()
		return ext, nil
	}
	if g.checking {
		g.invalidImport = true
		return nil, fmt.Errorf("cyclic local import")
	}
	if g.pkg == nil {
		g.checking = true
		g.info = &types.Info{Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{},
			Types: map[ast.Expr]types.TypeAndValue{}, Selections: map[*ast.SelectorExpr]*types.Selection{}}
		config := types.Config{Importer: localImports{s, g}, Error: func(error) {}}
		g.pkg, _ = config.Check(g.id, positions, g.files, g.info)
		g.checking = false
	}
	return g.pkg, nil
}

func raw(pos token.Pos) token.Position { return positions.PositionFor(pos, false) }
func line(n ast.Node) int              { return raw(n.Pos()).Line }
func end(n ast.Node) int               { return raw(n.End() - 1).Line }
func text(n ast.Node) string {
	a, b := raw(n.Pos()), raw(n.End())
	value := sources[a.Filename][a.Offset:b.Offset]
	if len(value) > 500 {
		value = value[:500] + "…"
	}
	return value
}
func location(n ast.Node, kind string) row {
	return row{"kind": kind, "line": line(n), "end": end(n), "text": text(n)}
}
func unparen(expr ast.Expr) ast.Expr {
	for {
		x, ok := expr.(*ast.ParenExpr)
		if !ok {
			return expr
		}
		expr = x.X
	}
}
func receiver(expr ast.Expr) string {
	switch x := expr.(type) {
	case *ast.StarExpr:
		return receiver(x.X)
	case *ast.IndexExpr:
		return receiver(x.X)
	case *ast.IndexListExpr:
		return receiver(x.X)
	}
	return text(expr)
}
func moduleID(dir, name string) string {
	for prefix := dir; ; prefix = path.Dir(prefix) {
		if mod := modules[prefix]; mod != "" {
			if prefix == dir {
				return mod
			}
			return path.Join(mod, strings.TrimPrefix(dir, prefix+"/"))
		}
		if prefix == "." {
			break
		}
	}
	// A private synthetic qualifier allows same-directory resolution only.
	return "@snapshot/" + dir + "/" + name
}
func register(g *group, file, symbol string, public bool, typ *ast.FuncType, body *ast.BlockStmt, pos token.Pos) *procedure {
	params := []string{}
	for _, field := range typ.Params.List {
		for _, ident := range field.Names {
			params = append(params, ident.Name)
		}
		if len(field.Names) == 0 {
			params = append(params, text(field.Type))
		}
	}
	base := file + "::" + symbol
	counts[base]++
	id := base
	if counts[base] > 1 {
		id += "#" + strconv.Itoa(counts[base])
	}
	result := row{"id": id, "file": file, "line": line(typ), "end": end(body), "language": "go",
		"symbol": symbol, "public": public, "params": params, "assertions": []row{}}
	if strings.HasSuffix(file, "_test.go") && strings.HasPrefix(symbol, "Test") {
		result["test"] = true
	}
	p := &procedure{group: g, file: file, body: body, sig: typ, output: result}
	p.params = map[token.Pos]string{}
	for _, field := range typ.Params.List {
		if _, variadic := field.Type.(*ast.Ellipsis); variadic {
			continue
		}
		for _, ident := range field.Names {
			p.params[ident.Pos()] = ident.Name
		}
	}
	if typ.Results != nil {
		index := 0
		for _, field := range typ.Results.List {
			for i := 0; i < len(field.Names) || i == 0; i++ {
				if text(field.Type) == "error" {
					p.errors = append(p.errors, index)
				}
				index++
			}
		}
	}
	functions = append(functions, p)
	byPos[pos] = p
	g.defs[symbol] = append(g.defs[symbol], id)
	return p
}
func index(g *group, file string, tree *ast.File) {
	for _, item := range tree.Decls {
		d, ok := item.(*ast.FuncDecl)
		if !ok || d.Body == nil {
			continue
		}
		symbol := d.Name.Name
		if d.Recv != nil && len(d.Recv.List) > 0 {
			symbol = receiver(d.Recv.List[0].Type) + "." + symbol
		}
		p := register(g, file, symbol, d.Name.IsExported(), d.Type, d.Body, d.Name.Pos())
		if d.Recv != nil {
			methods[d.Name.Name] = append(methods[d.Name.Name], p.output["id"].(string))
		}
	}
	// Closure bodies belong to independent units, never to their enclosing function.
	ast.Inspect(tree, func(n ast.Node) bool {
		if lit, ok := n.(*ast.FuncLit); ok {
			symbol := fmt.Sprintf("<closure@%d:%d>", line(lit), raw(lit.Pos()).Column)
			p := register(g, file, symbol, false, lit.Type, lit.Body, lit.Pos())
			p.output["anonymous"] = true
		}
		return true
	})
}
func (p *procedure) binding(expr ast.Expr) string {
	switch x := unparen(expr).(type) {
	case *ast.CallExpr:
		return fmt.Sprintf("call:%d", x.Pos())
	case *ast.Ident:
		if obj, ok := p.info.ObjectOf(x).(*types.Var); ok {
			return fmt.Sprintf("var:%d", obj.Pos())
		}
	}
	return ""
}
func (p *procedure) literal(expr ast.Expr) (string, string) {
	if val := p.info.Types[expr].Value; val != nil {
		switch val.Kind() {
		case constant.String:
			return constant.StringVal(val), "string:" + constant.StringVal(val)
		case constant.Int, constant.Bool:
			return val.ExactString(), val.Kind().String() + ":" + val.ExactString()
		}
	}
	return text(expr), ""
}

func (p *procedure) parameter(expr ast.Expr) string {
	if id, ok := unparen(expr).(*ast.Ident); ok {
		if obj := p.info.ObjectOf(id); obj != nil {
			return p.params[obj.Pos()]
		}
	}
	return ""
}

func (p *procedure) condition(item row, expr ast.Expr) {
	item["condition"] = text(expr)
	if val := p.info.Types[expr].Value; val != nil && val.Kind() == constant.Bool {
		item["constant"] = constant.BoolVal(val)
	}
	if b, ok := unparen(expr).(*ast.BinaryExpr); ok {
		reverse := map[token.Token]token.Token{token.EQL: token.EQL, token.NEQ: token.NEQ,
			token.GTR: token.LSS, token.GEQ: token.LEQ, token.LSS: token.GTR, token.LEQ: token.GEQ}
		if reverse[b.Op] == token.ILLEGAL {
			return
		}
		param, operand, op := p.parameter(b.X), b.Y, b.Op
		if param == "" {
			param, operand, op = p.parameter(b.Y), b.X, reverse[b.Op]
		}
		if _, key := p.literal(operand); param != "" && key != "" {
			item["_predicate"] = row{"param": param, "key": key, "op": op.String()}
		}
	}
}
func (p *procedure) equality(expr ast.Expr) (string, []string) {
	b, ok := unparen(expr).(*ast.BinaryExpr)
	if !ok {
		return "", nil
	}
	if b.Op == token.LOR {
		left, a := p.equality(b.X)
		right, c := p.equality(b.Y)
		if left != "" && left == right {
			return left, append(a, c...)
		}
	}
	if b.Op == token.EQL {
		if _, key := p.literal(b.Y); key != "" {
			return p.binding(b.X), []string{key}
		}
		if _, key := p.literal(b.X); key != "" {
			return p.binding(b.Y), []string{key}
		}
	}
	return "", nil
}
func (p *procedure) target(call *ast.CallExpr) (*procedure, []string) {
	expr := unparen(call.Fun)
	switch f := expr.(type) {
	case *ast.IndexExpr:
		expr = f.X
	case *ast.IndexListExpr:
		expr = f.X
	}
	var ident *ast.Ident
	candidates := []string{}
	switch f := expr.(type) {
	case *ast.Ident:
		ident = f
	case *ast.SelectorExpr:
		ident = f.Sel
		if list := methods[f.Sel.Name]; list != nil {
			if id, ok := f.X.(*ast.Ident); !ok {
				candidates = list
			} else if _, pkg := p.info.ObjectOf(id).(*types.PkgName); !pkg {
				candidates = list
			}
		}
	case *ast.FuncLit:
		return byPos[f.Pos()], candidates
	}
	if ident != nil {
		if fn, ok := p.info.ObjectOf(ident).(*types.Func); ok {
			if direct := byPos[fn.Pos()]; direct != nil {
				if p.invalidImport || direct.invalidImport {
					return nil, []string{direct.output["id"].(string)}
				}
				// A partial snapshot can contain mutually exclusive platform files.
				// Do not let the type checker's first declaration choose a build.
				if ids := direct.defs[direct.output["symbol"].(string)]; len(ids) > 1 {
					return nil, ids
				}
				return direct, []string{}
			}
		}
	}
	return nil, candidates
}
func (p *procedure) unsupported(msg string) { p.output["unsupported"] = msg }

func (p *procedure) capture(n ast.Node, kind string) row {
	item := location(n, kind)
	calls, branches := []row{}, []row{}
	var visit func(ast.Node, string)
	visit = func(root ast.Node, guard string) {
		ast.Inspect(root, func(node ast.Node) bool {
			switch x := node.(type) {
			case *ast.FuncLit:
				return false
			case *ast.BinaryExpr:
				if x.Op == token.LAND || x.Op == token.LOR {
					test := text(x.X)
					if x.Op == token.LOR {
						test = "!(" + test + ")"
					}
					branches = append(branches, row{"kind": x.Op.String(), "condition": test, "line": line(x)})
					if guard != "" {
						test = "(" + guard + ") && (" + test + ")"
					}
					visit(x.X, guard)
					visit(x.Y, test)
					return false
				}
			case *ast.CallExpr:
				if p.info.Types[x.Fun].IsType() {
					return true
				}
				name := text(x.Fun)
				target, candidates := p.target(x)
				c := row{"name": name, "line": line(x), "candidates": candidates, "_bind": p.binding(x)}
				if guard != "" {
					c["condition"] = guard
				}
				if target != nil {
					c["target"] = target.output["id"]
					args := []string{}
					for _, arg := range x.Args {
						_, key := p.literal(arg)
						if p.parameter(arg) == "" && key == "" {
							key = "?"
						}
						args = append(args, key)
					}
					c["_arguments"] = args
				}
				switch stmt := root.(type) {
				case *ast.AssignStmt:
					if len(stmt.Rhs) == 1 && unparen(stmt.Rhs[0]) == x {
						if len(stmt.Lhs) == 1 && stmt.Tok == token.DEFINE {
							c["_bind"] = p.binding(stmt.Lhs[0])
						}
						if target != nil {
							for _, slot := range target.errors {
								if slot < len(stmt.Lhs) && text(stmt.Lhs[slot]) == "_" {
									c["discardedError"] = true
								}
							}
						}
					}
				case *ast.ValueSpec:
					if len(stmt.Values) == 1 && len(stmt.Names) == 1 && unparen(stmt.Values[0]) == x {
						c["_bind"] = p.binding(stmt.Names[0])
					}
				case *ast.ExprStmt:
					if target != nil && len(target.errors) > 0 && unparen(stmt.X) == x {
						c["discardedError"] = true
					}
				case *ast.DeferStmt:
					c["mode"] = "defer"
				case *ast.GoStmt:
					c["mode"] = "go"
				}
				if p.output["declarations"] != nil && c["mode"] == nil {
					if action := p.response(x); action != nil {
						c["_response"] = action
					}
				}
				if p.output["test"] == true && (strings.HasPrefix(name, "t.Fatal") || strings.HasPrefix(name, "t.Error") ||
					strings.HasPrefix(name, "assert.") || strings.HasPrefix(name, "require.")) {
					p.output["assertions"] = append(p.output["assertions"].([]row), location(x, "assert"))
				}
				calls = append(calls, c)
			}
			return true
		})
	}
	visit(n, "")
	item["calls"] = calls
	item["extraBranches"] = branches
	return item
}
func (p *procedure) block(stmts []ast.Stmt) []row {
	result := []row{}
	for _, stmt := range stmts {
		result = append(result, p.statement(stmt)...)
	}
	return result
}
func (p *procedure) statement(stmt ast.Stmt) []row {
	var item row
	prefix := []row{}
	switch s := stmt.(type) {
	case nil, *ast.EmptyStmt:
		return prefix
	case *ast.BlockStmt:
		return p.block(s.List)
	case *ast.DeclStmt:
		if d, ok := s.Decl.(*ast.GenDecl); ok {
			for _, spec := range d.Specs {
				if v, ok := spec.(*ast.ValueSpec); ok {
					prefix = append(prefix, p.capture(v, "step"))
				}
			}
		}
		return prefix
	case *ast.IfStmt:
		prefix = p.statement(s.Init)
		item = p.capture(s.Cond, "if")
		item["line"] = line(s)
		p.condition(item, s.Cond)
		item["selector"], item["keys"] = p.equality(s.Cond)
		item["yes"] = p.block(s.Body.List)
		item["no"] = p.statement(s.Else)
		_, nested := s.Else.(*ast.IfStmt)
		item["fallback"] = s.Else != nil && !nested
	case *ast.SwitchStmt:
		prefix = p.statement(s.Init)
		if s.Tag != nil {
			item = p.capture(s.Tag, "switch")
			item["condition"] = text(s.Tag)
			item["selector"] = p.binding(s.Tag)
			item["_parameter"] = p.parameter(s.Tag)
		} else {
			item = row{"kind": "switch", "end": line(s), "condition": "", "text": "switch", "calls": []row{}}
		}
		item["line"] = line(s)
		arms := []row{}
		for _, part := range s.Body.List {
			clause := part.(*ast.CaseClause)
			labels, values, keys := []string{}, []string{}, []string{}
			for _, test := range clause.List {
				value, key := p.literal(test)
				labels = append(labels, text(test))
				values = append(values, value)
				keys = append(keys, key)
				calls := p.capture(test, "step")["calls"].([]row)
				if len(calls) > 0 {
					p.unsupported("含调用的 case 表达式")
					item["calls"] = append(item["calls"].([]row), calls...)
				}
			}
			contents := clause.Body
			falls := false
			if len(contents) > 0 {
				if b, ok := contents[len(contents)-1].(*ast.BranchStmt); ok && b.Tok == token.FALLTHROUGH {
					contents = contents[:len(contents)-1]
					falls = true
				}
			}
			arms = append(arms, row{"default": clause.List == nil, "labels": labels, "values": values,
				"keys": keys, "body": p.block(contents), "fallthrough": falls})
		}
		item["arms"] = arms
	case *ast.ForStmt:
		prefix = p.statement(s.Init)
		if s.Cond != nil {
			item = p.capture(s.Cond, "loop")
			p.condition(item, s.Cond)
		} else {
			item = row{"kind": "loop", "text": "for", "end": line(s), "condition": "true", "infinite": true}
		}
		item["branch"] = "for"
		item["line"] = line(s)
		item["yes"] = p.block(s.Body.List)
		if s.Post != nil {
			item["post"] = p.statement(s.Post)
		}
	case *ast.RangeStmt:
		item = p.capture(s.X, "loop")
		item["line"] = line(s)
		item["condition"] = "range " + text(s.X)
		item["branch"] = "range"
		item["yes"] = p.block(s.Body.List)
	case *ast.ReturnStmt:
		item = p.capture(s, "return")
		item["value"] = "return"
		if len(s.Results) == 1 {
			item["value"], item["key"] = p.literal(s.Results[0])
		} else if len(s.Results) > 1 {
			item["value"] = strings.TrimSpace(strings.TrimPrefix(text(s), "return"))
		}
	case *ast.BranchStmt:
		if s.Label != nil || s.Tok == token.GOTO {
			p.unsupported("标签或 goto")
		}
		item = p.capture(s, s.Tok.String())
	case *ast.LabeledStmt:
		p.unsupported("标签或 goto")
		return p.statement(s.Stmt)
	case *ast.ExprStmt:
		item = p.capture(s, "step")
		if call, ok := unparen(s.X).(*ast.CallExpr); ok {
			if id, ok := call.Fun.(*ast.Ident); ok && p.info.ObjectOf(id) == types.Universe.Lookup("panic") {
				item["kind"] = "raise"
				item["value"] = text(call)
			}
		}
	case *ast.GoStmt, *ast.DeferStmt:
		p.unsupported("存在 goroutine 或 defer")
		item = p.capture(s, "step")
	case *ast.SelectStmt, *ast.TypeSwitchStmt:
		p.unsupported("select 或类型分支")
		item = location(s, "step")
		var clauses []ast.Stmt
		switch x := s.(type) {
		case *ast.SelectStmt:
			clauses = x.Body.List
		case *ast.TypeSwitchStmt:
			prefix = p.statement(x.Init)
			prefix = append(prefix, p.statement(x.Assign)...)
			clauses = x.Body.List
		}
		for _, c := range clauses {
			arm := location(c, "catch")
			switch x := c.(type) {
			case *ast.CaseClause:
				arm["yes"] = p.block(x.Body)
				arm["condition"] = strings.SplitN(text(x), ":", 2)[0]
			case *ast.CommClause:
				arm["yes"] = append(p.statement(x.Comm), p.block(x.Body)...)
				arm["condition"] = strings.SplitN(text(x), ":", 2)[0]
			}
			arm["branch"] = "case"
			prefix = append(prefix, arm)
		}
		return prefix
	default:
		item = p.capture(stmt, "step")
	}
	return append(prefix, item)
}

// A lexical package binding is required. A local variable called http is
// unrelated to the standard library, even in a file that imports net/http.
func (g *group) packagePath(expr ast.Expr) string {
	id, ok := unparen(expr).(*ast.Ident)
	if !ok {
		return ""
	}
	pkg, ok := g.info.ObjectOf(id).(*types.PkgName)
	if !ok || packages[pkg.Imported().Path()] != nil {
		return ""
	}
	return pkg.Imported().Path()
}
func (g *group) httpPackage(expr ast.Expr) bool {
	return g.packagePath(expr) == "net/http"
}
func (g *group) httpMember(expr ast.Expr, name string) bool {
	sel, ok := unparen(expr).(*ast.SelectorExpr)
	return ok && sel.Sel.Name == name && g.httpPackage(sel.X)
}
func (g *group) handlerSignature(sig *ast.FuncType) bool {
	fields := sig.Params.List
	if len(fields) != 2 || sig.Params.NumFields() != 2 || sig.Results.NumFields() != 0 {
		return false
	}
	req, ok := unparen(fields[1].Type).(*ast.StarExpr)
	return ok && g.httpMember(fields[0].Type, "ResponseWriter") && g.httpMember(req.X, "Request")
}

// Map explicitly named net/http constants without importing the package or
// inspecting the machine's GOROOT. An unknown argument keeps only its source.
var httpCodes = map[string]int{
	"StatusContinue": 100, "StatusSwitchingProtocols": 101, "StatusProcessing": 102, "StatusEarlyHints": 103,
	"StatusOK": 200, "StatusCreated": 201, "StatusAccepted": 202, "StatusNonAuthoritativeInfo": 203,
	"StatusNoContent": 204, "StatusResetContent": 205, "StatusPartialContent": 206, "StatusMultiStatus": 207,
	"StatusAlreadyReported": 208, "StatusIMUsed": 226, "StatusMultipleChoices": 300, "StatusMovedPermanently": 301,
	"StatusFound": 302, "StatusSeeOther": 303, "StatusNotModified": 304, "StatusUseProxy": 305,
	"StatusTemporaryRedirect": 307, "StatusPermanentRedirect": 308, "StatusBadRequest": 400, "StatusUnauthorized": 401,
	"StatusPaymentRequired": 402, "StatusForbidden": 403, "StatusNotFound": 404, "StatusMethodNotAllowed": 405,
	"StatusNotAcceptable": 406, "StatusProxyAuthRequired": 407, "StatusRequestTimeout": 408, "StatusConflict": 409,
	"StatusGone": 410, "StatusLengthRequired": 411, "StatusPreconditionFailed": 412, "StatusRequestEntityTooLarge": 413,
	"StatusRequestURITooLong": 414, "StatusUnsupportedMediaType": 415, "StatusRequestedRangeNotSatisfiable": 416,
	"StatusExpectationFailed": 417, "StatusTeapot": 418, "StatusMisdirectedRequest": 421, "StatusUnprocessableEntity": 422,
	"StatusLocked": 423, "StatusFailedDependency": 424, "StatusTooEarly": 425, "StatusUpgradeRequired": 426,
	"StatusPreconditionRequired": 428, "StatusTooManyRequests": 429, "StatusRequestHeaderFieldsTooLarge": 431,
	"StatusUnavailableForLegalReasons": 451, "StatusInternalServerError": 500, "StatusNotImplemented": 501,
	"StatusBadGateway": 502, "StatusServiceUnavailable": 503, "StatusGatewayTimeout": 504, "StatusHTTPVersionNotSupported": 505,
	"StatusVariantAlsoNegotiates": 506, "StatusInsufficientStorage": 507, "StatusLoopDetected": 508,
	"StatusNotExtended": 510, "StatusNetworkAuthenticationRequired": 511,
}

func (g *group) statusCode(arg ast.Expr) int {
	if name, ok := unparen(arg).(*ast.SelectorExpr); ok && g.httpPackage(name.X) {
		return httpCodes[name.Sel.Name]
	}
	if val := g.info.Types[arg].Value; val != nil && val.Kind() == constant.Int {
		if n, ok := constant.Int64Val(val); ok && 100 <= n && n <= 599 {
			return int(n)
		}
	}
	return 0
}

func (g *group) templateConstructor(call *ast.CallExpr) bool {
	sel, ok := unparen(call.Fun).(*ast.SelectorExpr)
	if !ok || len(call.Args) != 1 {
		return false
	}
	pkg := g.packagePath(sel.X)
	return (pkg == "html/template" || pkg == "text/template") && (sel.Sel.Name == "New" || sel.Sel.Name == "Must")
}

// A real registration, an unmodified ResponseWriter parameter and the exact
// receiver or destination are all required. Outgoing calls and log writes do
// not become HTTP actions merely because they use a familiar method name.
func (p *procedure) response(call *ast.CallExpr) row {
	sel, ok := unparen(call.Fun).(*ast.SelectorExpr)
	if !ok || len(p.sig.Params.List) != 2 || len(p.sig.Params.List[0].Names) != 1 {
		return nil
	}
	writer := p.info.ObjectOf(p.sig.Params.List[0].Names[0])
	if writer == nil || writer.Name() == "_" || p.written[writer] {
		return nil
	}
	sameWriter := func(expr ast.Expr) bool {
		id, ok := unparen(expr).(*ast.Ident)
		return ok && p.info.ObjectOf(id) == writer
	}
	method, args := sel.Sel.Name, call.Args
	var status ast.Expr
	switch {
	case sameWriter(sel.X):
		if method == "WriteHeader" && len(args) == 1 {
			status = args[0]
		} else if method != "Write" || len(args) != 1 {
			return nil
		}
	case method == "Encode" && len(args) == 1:
		init, ok := unparen(sel.X).(*ast.CallExpr)
		if !ok || len(init.Args) != 1 || !sameWriter(init.Args[0]) {
			return nil
		}
		ctor, ok := unparen(init.Fun).(*ast.SelectorExpr)
		if !ok || p.packagePath(ctor.X) != "encoding/json" || ctor.Sel.Name != "NewEncoder" {
			return nil
		}
		method = "json.NewEncoder.Encode"
	case len(args) > 0 && sameWriter(args[0]):
		pkg := p.packagePath(sel.X)
		switch {
		case pkg == "net/http" && method == "Error" && len(args) == 3:
			method, status = "http.Error", args[2]
		case pkg == "net/http" && method == "Redirect" && len(args) == 4:
			method, status = "http.Redirect", args[3]
		case pkg == "net/http" && method == "NotFound" && len(args) == 2:
			method = "http.NotFound"
		case pkg == "fmt" && (method == "Fprintln" || ((method == "Fprint" || method == "Fprintf") && len(args) > 1)):
			method = "fmt." + method
		case pkg == "io" && method == "WriteString" && len(args) == 2:
			method = "io.WriteString"
		case (method == "Execute" && len(args) == 2) || (method == "ExecuteTemplate" && len(args) == 3):
			id, ok := unparen(sel.X).(*ast.Ident)
			if !ok || !p.templates[p.info.ObjectOf(id)] || p.written[p.info.ObjectOf(id)] {
				return nil
			}
			method = "template." + method
		default:
			return nil
		}
	default:
		return nil
	}
	result := row{"framework": "net/http", "kind": "send", "method": method, "receiver": writer.Name(),
		"line": line(sel.Sel), "end": end(call), "text": text(call)}
	if status != nil {
		if code := p.statusCode(status); code != 0 {
			result["status"] = code
			if line(unparen(status)) != line(sel.Sel) {
				result["statusLine"] = line(unparen(status))
			}
		}
	}
	return result
}

// Do not bind either the factory or one of its arguments as the handler.
// Resolve a directly returned function literal, or a concrete result type's
// own ServeHTTP method. Dynamic results and promoted methods stay unresolved.
func (p *procedure) returnedHandler(handleFunc bool) (*procedure, string) {
	if p.sig.Results.NumFields() != 1 || p.sig.TypeParams != nil {
		return nil, ""
	}
	result := unparen(p.sig.Results.List[0].Type)
	fn, literal := result.(*ast.FuncType)
	if p.httpMember(result, "HandlerFunc") || (handleFunc && literal && p.handlerSignature(fn)) {
		if len(p.body.List) == 1 {
			if ret, ok := p.body.List[0].(*ast.ReturnStmt); ok && len(ret.Results) == 1 {
				if closure, ok := unparen(ret.Results[0]).(*ast.FuncLit); ok {
					return byPos[closure.Pos()], "factory-return"
				}
			}
		}
		return nil, ""
	}
	if handleFunc {
		return nil, ""
	}
	typ := p.info.TypeOf(result)
	base := typ
	if ptr, ok := typ.(*types.Pointer); ok {
		base = ptr.Elem()
	}
	named, ok := base.(*types.Named)
	if !ok {
		return nil, ""
	}
	if _, ok := named.Underlying().(*types.Struct); !ok {
		return nil, ""
	}
	obj, index, _ := types.LookupFieldOrMethod(typ, false, p.pkg, "ServeHTTP")
	if method, ok := obj.(*types.Func); ok && len(index) == 1 {
		if impl := byPos[method.Pos()]; impl != nil && len(impl.defs[impl.output["symbol"].(string)]) == 1 {
			return impl, "serve-http"
		}
	}
	return nil, ""
}
func pattern(expr ast.Expr) (string, string) {
	lit, ok := unparen(expr).(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", ""
	}
	value, err := strconv.Unquote(lit.Value)
	if err != nil || len(value) > 500 {
		return "", ""
	}
	method := "*"
	if first, rest, ok := strings.Cut(value, " "); ok {
		switch first {
		case "GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE", "CONNECT":
			method, value = first, rest
		default:
			return "", ""
		}
	}
	if !strings.HasPrefix(value, "/") || strings.ContainsAny(value, "\x00\t\r\n ") {
		return "", ""
	}
	return method, value
}
func (g *group) httpDeclarations() {
	// Track only direct NewServeMux bindings and reject any reassignment.
	receivers := map[types.Object]bool{}
	g.written = map[types.Object]bool{}
	g.templates = map[types.Object]bool{}
	defaultChanged := false
	track := func(lhs, rhs ast.Expr) {
		if g.httpMember(lhs, "DefaultServeMux") {
			defaultChanged = true
		}
		id, ok := unparen(lhs).(*ast.Ident)
		if !ok {
			return
		}
		obj := g.info.ObjectOf(id)
		if obj == nil {
			return
		}
		if g.info.Defs[id] == nil {
			g.written[obj] = true
			return
		}
		if call, ok := unparen(rhs).(*ast.CallExpr); ok {
			if g.httpMember(call.Fun, "NewServeMux") && len(call.Args) == 0 {
				receivers[obj] = true
			} else if g.templateConstructor(call) {
				g.templates[obj] = true
			}
		}
	}
	for _, tree := range g.files {
		ast.Inspect(tree, func(n ast.Node) bool {
			switch item := n.(type) {
			case *ast.RangeStmt:
				if item.Tok == token.ASSIGN {
					track(item.Key, nil)
					track(item.Value, nil)
				}
			case *ast.UnaryExpr:
				if item.Op == token.AND {
					track(item.X, nil)
				}
			case *ast.AssignStmt:
				for i, id := range item.Lhs {
					var rhs ast.Expr
					if len(item.Lhs) == len(item.Rhs) {
						rhs = item.Rhs[i]
					}
					track(id, rhs)
				}
			case *ast.ValueSpec:
				if len(item.Values) == len(item.Names) {
					for i, id := range item.Names {
						track(id, item.Values[i])
					}
				}
			}
			return true
		})
	}
	resolver := &procedure{group: g}
	register := func(call *ast.CallExpr) {
		sel, ok := unparen(call.Fun).(*ast.SelectorExpr)
		if !ok || (sel.Sel.Name != "HandleFunc" && sel.Sel.Name != "Handle") {
			return
		}
		var receiver types.Object
		if g.httpPackage(sel.X) || g.httpMember(sel.X, "DefaultServeMux") {
			if defaultChanged {
				return
			}
		} else {
			id, ok := sel.X.(*ast.Ident)
			if !ok || !receivers[g.info.ObjectOf(id)] || g.written[g.info.ObjectOf(id)] {
				return
			}
			receiver = g.info.ObjectOf(id)
		}
		source := raw(call.Pos())
		warn := func(msg string) {
			diagnostics = append(diagnostics, row{"file": source.Filename, "line": source.Line, "message": msg})
		}
		if len(call.Args) != 2 {
			warn("net/http 注册参数不完整，未绑定入口")
			return
		}
		method, route := pattern(call.Args[0])
		if route == "" {
			warn("net/http 路径不是支持的字面量，未绑定入口")
			return
		}
		decl := row{"kind": "http", "framework": "net/http", "method": method, "path": route,
			"receiver": text(sel.X), "file": source.Filename, "line": source.Line}
		if end(call) != source.Line {
			decl["end"] = end(call)
		}
		if receiver != nil {
			site := raw(receiver.Pos())
			decl["receiverSite"] = row{"file": site.Filename, "line": site.Line}
		}
		handler := unparen(call.Args[1])
		handleFunc := sel.Sel.Name == "HandleFunc"
		if wrapper, ok := handler.(*ast.CallExpr); ok && g.httpMember(wrapper.Fun, "HandlerFunc") && len(wrapper.Args) == 1 {
			handler = unparen(wrapper.Args[0])
			handleFunc = true
		}
		var p *procedure
		if factoryCall, ok := handler.(*ast.CallExpr); ok {
			factory, _ := resolver.target(factoryCall)
			if factory != nil && !strings.HasSuffix(factory.file, "_test.go") &&
				len(factoryCall.Args) == factory.sig.Params.NumFields() && !factoryCall.Ellipsis.IsValid() {
				decl["via"] = row{"file": factory.file, "line": line(factory.sig), "function": factory.output["id"]}
				p, decl["binding"] = factory.returnedHandler(handleFunc)
			}
			if p == nil {
				decl["binding"], decl["confidence"] = "factory-candidate", "candidate"
				diagnostics = append(diagnostics, row{"file": source.Filename, "line": source.Line,
					"message": "net/http 工厂返回的处理函数不唯一或无法核对，未绑定入口", "registration": decl})
				return
			}
		} else if handleFunc {
			p, _ = resolver.target(&ast.CallExpr{Fun: handler})
		}
		if p == nil || !p.handlerSignature(p.sig) || strings.HasSuffix(p.file, "_test.go") {
			warn("net/http 处理函数或参数类型不明确，未绑定入口")
			return
		}
		decl["confidence"] = "declaration"
		existing, _ := p.output["declarations"].([]row)
		p.output["declarations"] = append(existing, decl)
	}
	for _, tree := range g.files {
		if strings.HasSuffix(raw(tree.Pos()).Filename, "_test.go") {
			continue
		}
		var visit func(ast.Node) bool
		visit = func(n ast.Node) bool {
			if stmt, ok := n.(*ast.IfStmt); ok {
				if val := g.info.Types[stmt.Cond].Value; val != nil && val.Kind() == constant.Bool {
					if stmt.Init != nil {
						ast.Inspect(stmt.Init, visit)
					}
					if constant.BoolVal(val) {
						ast.Inspect(stmt.Body, visit)
					} else if stmt.Else != nil {
						ast.Inspect(stmt.Else, visit)
					}
					return false
				}
			}
			if call, ok := n.(*ast.CallExpr); ok {
				register(call)
			}
			return true
		}
		ast.Inspect(tree, visit)
	}
}

func main() {
	if err := json.NewDecoder(os.Stdin).Decode(&sources); err != nil {
		panic(err)
	}
	names := []string{}
	for file, src := range sources {
		if path.Base(file) == "go.mod" {
			for _, line := range strings.Split(src, "\n") {
				parts := strings.Fields(line)
				if len(parts) >= 2 && parts[0] == "module" {
					modules[path.Dir(file)] = strings.Trim(parts[1], "\"")
					break
				}
			}
		} else if strings.HasSuffix(file, ".go") {
			names = append(names, file)
		}
	}
	sort.Strings(names)
	groups := []*group{}
	for _, file := range names {
		src := sources[file]
		tree, err := parser.ParseFile(positions, file, src, parser.AllErrors|parser.SkipObjectResolution)
		if err != nil {
			num := 1
			if list, ok := err.(scanner.ErrorList); ok && len(list) > 0 {
				offset := list[0].Pos.Offset
				if offset >= len(src) && len(src) > 0 {
					offset = len(src) - 1
				}
				num += strings.Count(src[:offset], "\n")
				err = fmt.Errorf("%s", list[0].Msg)
			}
			diagnostics = append(diagnostics, row{"file": file, "line": num, "message": "Go 语法错误 " + err.Error()})
			continue
		}
		id := moduleID(path.Dir(file), tree.Name.Name)
		if strings.HasSuffix(tree.Name.Name, "_test") {
			id += "_test"
		}
		g := packages[id]
		if g != nil && g.name != tree.Name.Name {
			diagnostics = append(diagnostics, row{"file": file, "line": line(tree.Name), "message": "同目录存在多个包，按包名隔离"})
			id += "@" + tree.Name.Name
			g = packages[id]
		}
		if g == nil {
			g = &group{id: id, name: tree.Name.Name, defs: map[string][]string{}}
			packages[id] = g
			groups = append(groups, g)
		}
		g.files = append(g.files, tree)
		index(g, file, tree)
	}
	for _, g := range groups {
		if _, err := packages.Import(g.id); err != nil {
			g.importError(g.id, err)
		}
	}
	for _, g := range groups {
		if !g.invalidImport {
			g.httpDeclarations()
		}
	}
	result := []row{}
	for _, p := range functions {
		p.output["body"] = p.block(p.body.List)
		result = append(result, p.output)
	}
	doc := row{"language": "go", "engine": "go-parser-types", "functions": result, "diagnostics": diagnostics, "findings": []row{}}
	doc["versions"] = row{"go": runtime.Version()}
	if err := json.NewEncoder(os.Stdout).Encode(doc); err != nil {
		panic(err)
	}
}
