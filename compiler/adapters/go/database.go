package main

// Attribute database/sql through the trusted SDK. Only local handles rooted
// in an explicit sqlite3 Open can carry a database identity. SQL is parsed by
// the same SQLite frontend as Python, TypeScript and Java, never executed.
import (
	"go/ast"
	"go/constant"
	"go/token"
	"go/types"
	"regexp"
	"strings"
)

var sqliteDriver = types.NewPackage("github.com/mattn/go-sqlite3", "sqlite3")

func init() { sqliteDriver.MarkComplete() }

var sqliteFile = regexp.MustCompile(`^[\w-]+\.(db|sqlite|sqlite3)$`)

func sqlObject(obj types.Object) bool {
	return obj != nil && obj.Pkg() != nil && obj.Pkg().Path() == "database/sql" && groups["database/sql"] == nil
}

func sqlHandle(t types.Type) string {
	if t == nil {
		return ""
	}
	t = types.Unalias(t)
	if ptr, ok := t.(*types.Pointer); ok {
		t = types.Unalias(ptr.Elem())
	}
	if named, ok := t.(*types.Named); ok && sqlObject(named.Obj()) {
		switch name := named.Obj().Name(); name {
		case "DB", "Tx", "Stmt", "Conn":
			return name
		}
	}
	return ""
}

type sqlClient struct {
	db, statement string
	origin        ast.Node
}

// A method selection with an unknown concrete receiver stays unresolved.
// Forward only compile-time string values, including constant expressions.
func (d dispatch) unknownArgument(sel *ast.SelectorExpr, parents map[ast.Node]ast.Node) {
	call, ok := parents[sel].(*ast.CallExpr)
	if !ok || call.Fun != sel {
		return
	}
	name := strings.ToLower(sel.Sel.Name)
	index := 0
	if strings.HasSuffix(name, "context") {
		index++
	}
	if len(call.Args) <= index || len(name) > 128 {
		return
	}
	v := d.g.info.Types[call.Args[index]].Value
	if v == nil || v.Kind() != constant.String {
		return
	}
	value := constant.StringVal(v)
	if len(value) == 0 || len(value) > 262144 {
		return
	}
	hint := row{"form": "member", "name": name, "value": value}
	queries = append(queries, at(call, "from", d.g.caller(call, parents), "unbound", true, "hint", hint))
}

// Index db, err := sql.Open(...) and analogous two-result declarations.
// Reassignments, package globals and address-taken locals are not stable.
func (d dispatch) database(file *ast.File, parents map[ast.Node]ast.Node, reassigned map[types.Object]bool) map[*ast.SelectorExpr]bool {
	g := d.g
	active := false
	for node := range parents {
		if id, ok := node.(*ast.Ident); ok && sqlObject(g.info.Uses[id]) {
			active = true
			break
		}
	}
	if !active {
		return nil
	}
	init := map[types.Object]ast.Expr{}
	bound := map[ast.Expr]bool{}
	concrete := map[types.Object]types.Type{}
	resolved := map[*ast.SelectorExpr]bool{}
	for obj, expr := range d.init {
		if sqlHandle(obj.Type()) != "" {
			init[obj] = expr
			bound[ast.Unparen(expr)] = true
		} else if contract, ok := obj.Type().Underlying().(*types.Interface); ok {
			// Resolving a concrete implementation needs both assignment
			// evidence and satisfaction of the complete interface.
			t := g.info.TypeOf(expr)
			if sqlHandle(t) != "" && types.Implements(t, contract) {
				concrete[obj] = t
				init[obj] = expr
				bound[ast.Unparen(expr)] = true
			}
		}
	}
	for node := range parents {
		var lhs ast.Expr
		var source ast.Expr
		switch a := node.(type) {
		case *ast.AssignStmt:
			if a.Tok == token.DEFINE && len(a.Lhs) == 2 && len(a.Rhs) == 1 {
				lhs, source = a.Lhs[0], a.Rhs[0]
			}
		case *ast.ValueSpec:
			if len(a.Names) == 2 && len(a.Values) == 1 {
				lhs, source = a.Names[0], a.Values[0]
			}
		}
		id, ok := lhs.(*ast.Ident)
		if !ok {
			continue
		}
		obj := g.info.Defs[id]
		if obj != nil && obj.Parent() != g.pkg.Scope() && !reassigned[obj] && sqlHandle(obj.Type()) != "" {
			init[obj] = source
			bound[ast.Unparen(source)] = true
		}
	}
	literal := func(arg ast.Expr) string {
		for i := 0; arg != nil && i < 32; i++ {
			if v := g.info.Types[arg].Value; v != nil && v.Kind() == constant.String {
				return constant.StringVal(v)
			}
			id, ok := ast.Unparen(arg).(*ast.Ident)
			if !ok {
				break
			}
			arg = d.init[g.info.Uses[id]]
		}
		return ""
	}
	var resolve func(ast.Expr, int) sqlClient
	resolve = func(expr ast.Expr, depth int) sqlClient {
		if expr == nil || depth >= 32 {
			return sqlClient{}
		}
		expr = ast.Unparen(expr)
		if id, ok := expr.(*ast.Ident); ok {
			return resolve(init[g.info.Uses[id]], depth+1)
		}
		call, ok := expr.(*ast.CallExpr)
		if !ok {
			return sqlClient{}
		}
		fn, ok := g.object(call.Fun).(*types.Func)
		if !ok || !sqlObject(fn) {
			return sqlClient{}
		}
		args := call.Args
		if fn.Name() == "Open" && len(args) == 2 && literal(args[0]) == "sqlite3" && sqliteFile.MatchString(literal(args[1])) {
			return sqlClient{db: literal(args[1]), origin: call}
		}
		sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
		if !ok || sqlHandle(receiver(fn)) == "" {
			return sqlClient{}
		}
		base := resolve(sel.X, depth+1)
		if base.db != "" {
			switch fn.Name() {
			case "Begin", "BeginTx", "Conn":
				return base
			case "Prepare", "PrepareContext":
				if len(args) > 0 {
					return sqlClient{db: base.db, statement: literal(args[len(args)-1]), origin: call}
				}
			}
		}
		return sqlClient{}
	}
	emit := func(node ast.Node, detail string, client sqlClient, sql string, multi bool) {
		proof := row{"kind": "framework", "detail": "database/sql · " + detail}
		if client.origin != nil {
			proof["origin"] = at(client.origin)
		}
		site := at(node, "from", g.caller(node, parents), "proof", proof)
		if client.db == "" || strings.TrimSpace(sql) == "" || len(sql) > 262144 || strings.ContainsRune(sql, 0) {
			site["unbound"] = true
		} else {
			site["database"], site["sql"], site["multi"] = client.db, sql, multi
		}
		queries = append(queries, site)
	}
	unknown := func(node ast.Node, detail string) { emit(node, detail, sqlClient{}, "", false) }
	outer := func(expr ast.Expr) ast.Expr {
		for {
			p, ok := parents[expr].(*ast.ParenExpr)
			if !ok {
				return expr
			}
			expr = p
		}
	}
	// Bound method values capture their receiver when constructed. Follow
	// single-assignment aliases to their actual calls. Merely storing one is
	// not a query. Passing it to another function still requires review.
	terminals := map[string]bool{"Exec": true, "ExecContext": true, "Query": true, "QueryContext": true, "QueryRow": true, "QueryRowContext": true}
	type methodValue struct {
		receiver   ast.Expr
		kind, name string
	}
	methods := map[types.Object]methodValue{}
	selected := map[*ast.SelectorExpr]methodValue{}
	for node := range parents {
		sel, ok := node.(*ast.SelectorExpr)
		if !ok || !terminals[sel.Sel.Name] {
			continue
		}
		selection := g.info.Selections[sel]
		if selection == nil || selection.Kind() != types.MethodVal {
			continue
		}
		member := selection.Obj()
		if t := concrete[g.object(sel.X)]; t != nil {
			member, _, _ = types.LookupFieldOrMethod(t, false, g.pkg, sel.Sel.Name)
		}
		fn, ok := member.(*types.Func)
		if !ok || !sqlObject(fn) {
			continue
		}
		if kind := sqlHandle(receiver(fn)); kind != "" {
			selected[sel] = methodValue{sel.X, kind, fn.Name()}
			resolved[sel] = true
		}
	}
	for obj, init := range d.init {
		if _, ok := obj.Type().Underlying().(*types.Signature); !ok {
			continue
		}
		expr := init
		for i := 0; expr != nil && i < 32; i++ {
			expr = ast.Unparen(expr)
			if sel, ok := expr.(*ast.SelectorExpr); ok {
				if fn, ok := selected[sel]; ok {
					methods[obj] = fn
					bound[ast.Unparen(init)] = true
				}
				break
			}
			if id, ok := expr.(*ast.Ident); ok {
				expr = d.init[g.info.Uses[id]]
			} else {
				break
			}
		}
	}
	submit := func(call *ast.CallExpr, fn methodValue) {
		client := resolve(fn.receiver, 0)
		query := client.statement
		if fn.kind != "Stmt" {
			i := 0
			if strings.HasSuffix(fn.name, "Context") {
				i++
			}
			if i < len(call.Args) {
				query = literal(call.Args[i])
			}
		}
		emit(call, fn.kind+"."+fn.name, client, query, fn.kind != "Stmt" && strings.HasPrefix(fn.name, "Exec"))
	}
	ast.Inspect(file, func(node ast.Node) bool {
		id, ok := node.(*ast.Ident)
		if !ok {
			return true
		}
		obj := g.info.Uses[id]
		if obj == nil {
			return true
		}
		var site ast.Expr = id
		if sel, ok := parents[id].(*ast.SelectorExpr); ok && sel.Sel == id {
			site = sel
		}
		expr := outer(site)
		if v, ok := obj.(*types.Var); ok && (sqlHandle(v.Type()) != "" || concrete[obj] != nil) && !bound[site] {
			sel, member := parents[expr].(*ast.SelectorExpr)
			if !member || sel.X != expr || !resolved[sel] && !sqlObject(g.info.Uses[sel.Sel]) {
				unknown(site, "handle escapes or changes identity")
			}
		}
		fnValue, hasMethod := methods[obj]
		if sel, ok := site.(*ast.SelectorExpr); ok {
			fnValue, hasMethod = selected[sel]
		}
		if hasMethod {
			if call, ok := parents[expr].(*ast.CallExpr); ok && call.Fun == expr {
				submit(call, fnValue)
			} else if !bound[site] {
				unknown(site, "indirect "+fnValue.name)
			}
			return true
		}
		fn, ok := obj.(*types.Func)
		if !ok || !sqlObject(fn) {
			return true
		}
		handle := sqlHandle(receiver(fn))
		name := fn.Name()
		if handle == "" && name != "Open" && name != "OpenDB" && name != "Register" {
			return true
		}
		call, called := parents[expr].(*ast.CallExpr)
		if !called || call.Fun != expr {
			unknown(site, "indirect "+name)
			return true
		}
		switch name {
		case "Open", "OpenDB", "Begin", "BeginTx", "Conn", "Prepare", "PrepareContext":
			if !bound[call] {
				unknown(call, name+" result not locally bound")
			}
		case "Exec", "ExecContext", "Query", "QueryContext", "QueryRow", "QueryRowContext":
			unknown(call, name)
		case "Close", "Commit", "Rollback", "Ping", "PingContext", "Stats", "SetConnMaxIdleTime", "SetConnMaxLifetime", "SetMaxIdleConns", "SetMaxOpenConns":
			// No SQL submission.
		default:
			unknown(call, name)
		}
		return true
	})
	return resolved
}
