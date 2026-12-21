package main

import (
	"go/ast"
	"go/constant"
	"go/types"
)

// Recognize complete chains on the actual SDK reflect.Value type. The
// reflect package is never executed. Unknown handles, escaping values, and
// reflective calls with nonliteral targets remain explicit review findings.
func (g *group) caller(site ast.Node, parents map[ast.Node]ast.Node) string {
	for p := parents[site]; p != nil; p = parents[p] {
		if fn, ok := p.(*ast.FuncDecl); ok {
			if from := functions[g.info.Defs[fn.Name]]; from != "" {
				return from
			}
		}
	}
	return coord(site.Pos()).Filename + "#<module>"
}

func sdkReflect(obj types.Object) bool {
	return obj != nil && obj.Pkg() != nil && obj.Pkg().Path() == "reflect" && groups["reflect"] == nil
}

// Each link is a local binding with one definition and exactly one use in
// the same function. Assignments and address-taken locals are excluded when
// dispatch.init is built. A captured handle or a mutated argument slice can
// never license a reflected call.
type handles struct {
	*group
	next map[ast.Expr]*ast.Ident
	prev map[ast.Expr]ast.Expr
}

func (d dispatch) handles(parents map[ast.Node]ast.Node) handles {
	owner := func(n ast.Node) ast.Node {
		for ; n != nil; n = parents[n] {
			switch n.(type) {
			case *ast.FuncDecl, *ast.FuncLit:
				return n
			}
		}
		return nil
	}
	refs := map[types.Object][]*ast.Ident{}
	for n := range parents {
		if id, ok := n.(*ast.Ident); ok {
			obj := d.g.info.Uses[id]
			if d.init[obj] != nil {
				refs[obj] = append(refs[obj], id)
			}
		}
	}
	h := handles{d.g, map[ast.Expr]*ast.Ident{}, map[ast.Expr]ast.Expr{}}
	for obj, uses := range refs {
		if len(uses) != 1 {
			continue
		}
		init := ast.Unparen(d.init[obj])
		if owner(init) != owner(uses[0]) {
			continue
		}
		h.next[init] = uses[0]
		h.prev[uses[0]] = init
	}
	return h
}

func (h handles) origin(x ast.Expr) ast.Expr {
	x = ast.Unparen(x)
	for i := 0; h.prev[x] != nil && i < 32; i++ {
		x = h.prev[x]
	}
	return x
}

func (h handles) argument(value ast.Expr, expected types.Type) bool {
	wrapped, ok := h.origin(value).(*ast.CallExpr)
	if !ok || len(wrapped.Args) != 1 {
		return false
	}
	obj := h.object(wrapped.Fun)
	if !sdkReflect(obj) || obj.Name() != "ValueOf" {
		return false
	}
	t := h.info.TypeOf(wrapped.Args[0])
	if t == nil || t == types.Typ[types.UntypedNil] || t == types.Typ[types.Invalid] {
		return false
	}
	_, dynamic := t.Underlying().(*types.Interface)
	return !dynamic && types.AssignableTo(types.Default(t), expected)
}

// A mismatched key/value panics before the mutation. An empty reflect.Value
// is the documented deletion sentinel, not a write of a zero scalar.
func (h handles) mapOperation(op *ast.CallExpr, name string, typ types.Type) string {
	m, ok := typ.Underlying().(*types.Map)
	if !ok {
		return ""
	}
	args := op.Args
	switch name {
	case "SetMapIndex":
		if len(args) != 2 || !h.argument(args[0], m.Key()) {
			return ""
		}
		if h.argument(args[1], m.Elem()) {
			return "write"
		}
		if v, ok := h.origin(args[1]).(*ast.CompositeLit); ok && len(v.Elts) == 0 {
			if obj := h.object(v.Type); sdkReflect(obj) && obj.Name() == "Value" {
				return "write"
			}
		}
	case "MapIndex":
		if len(args) == 1 && h.argument(args[0], m.Key()) {
			return "read"
		}
	case "Clear":
		if len(args) == 0 {
			return "write"
		}
	case "Len":
		if len(args) == 0 {
			return "read"
		}
	}
	return ""
}

// A reflection call can panic before invoking its nominal destination. Only
// accept a literal positional list with verified, assignable ValueOf arguments.
func (h handles) compatible(call *ast.CallExpr, sig *types.Signature) bool {
	if sig == nil || sig.Variadic() || len(call.Args) != 1 {
		return false
	}
	arg := h.origin(call.Args[0])
	if h.info.Types[arg].IsNil() {
		return sig.Params().Len() == 0
	}
	list, ok := arg.(*ast.CompositeLit)
	if !ok || len(list.Elts) != sig.Params().Len() {
		return false
	}
	for i, v := range list.Elts {
		if !h.argument(v, sig.Params().At(i).Type()) {
			return false
		}
	}
	return true
}

func scalarGetter(typ types.Type, name string) bool {
	t, ok := typ.Underlying().(*types.Basic)
	if !ok {
		return false
	}
	switch name {
	case "Bool":
		return t.Info()&types.IsBoolean != 0
	case "Int":
		return t.Info()&types.IsInteger != 0 && t.Info()&types.IsUnsigned == 0
	case "Uint":
		return t.Info()&types.IsUnsigned != 0
	case "String":
		return t.Info()&types.IsString != 0
	case "Float":
		return t.Info()&types.IsFloat != 0
	case "Complex":
		return t.Info()&types.IsComplex != 0
	}
	return false
}

func (d dispatch) reflection(file *ast.File, parents map[ast.Node]ast.Node, transparent map[ast.Node]bool) {
	g := d.g
	h := d.handles(parents)
	accepted := map[*ast.Ident]bool{}
	step := func(call *ast.CallExpr) (*ast.CallExpr, *ast.Ident) {
		var expr ast.Expr = call
		for depth := 0; depth < 32 && h.next[expr] != nil; depth++ {
			expr = h.next[expr]
		}
		for {
			paren, ok := parents[expr].(*ast.ParenExpr)
			if !ok {
				break
			}
			expr = paren
		}
		s, ok := parents[expr].(*ast.SelectorExpr)
		if !ok || s.X != expr || !sdkReflect(g.info.Uses[s.Sel]) {
			return nil, nil
		}
		op, ok := parents[s].(*ast.CallExpr)
		if !ok || op.Fun != s {
			return nil, nil
		}
		return op, s.Sel
	}
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) != 1 {
			return true
		}
		fn, ok := g.object(call.Fun).(*types.Func)
		if !ok || !sdkReflect(fn) || fn.Name() != "ValueOf" {
			return true
		}
		name := ast.Unparen(call.Fun)
		if s, ok := name.(*ast.SelectorExpr); ok {
			name = s.Sel
		}
		id, ok := name.(*ast.Ident)
		if !ok {
			return true
		}
		input := ast.Unparen(call.Args[0])
		typ := g.info.TypeOf(input)
		if typ == nil {
			return true
		}
		if _, scalar := typ.Underlying().(*types.Basic); scalar && typ != types.Typ[types.UnsafePointer] {
			accepted[id] = true
			return true
		}
		op, method := step(call)
		if op == nil {
			return true
		}
		obj := g.object(input)
		binding, target := states[obj], functions[obj]
		if binding != "" {
			access := h.mapOperation(op, method.Name, typ)
			if access != "" {
				proof := row{"kind": "reflection", "detail": "reflect.Value." + method.Name}
				if op.Pos() != call.Pos() {
					proof["origin"] = at(call)
				}
				dependencyWithProof(op, binding, proof)
				accesses = append(accesses, at(op, "from", g.caller(op, parents), "binding", binding, "method", method.Name, "kind", access, "proof", proof))
				accepted[id], accepted[method], transparent[input] = true, true, true
			}
			return true
		}
		detail := "reflect.Value.Call"
		var choices row
		sig, _ := typ.Underlying().(*types.Signature)
		if method.Name == "MethodByName" && len(op.Args) == 1 {
			key := g.info.Types[op.Args[0]].Value
			if key == nil || key.Kind() != constant.String {
				return true
			}
			options := d.methods(input, nil, g.pkg, constant.StringVal(key))
			if len(options) == 0 || !options[0].Exported() {
				return true
			}
			concrete := options[0]
			for _, alternative := range options[1:] {
				if !types.Identical(concrete.Type(), alternative.Type()) {
					return true
				}
			}
			if len(options) > 1 {
				choices = alternatives(options, "reflection", "reflect.Value.MethodByName · "+constant.StringVal(key))
			}
			target = functions[concrete.Origin()]
			sig, _ = concrete.Type().(*types.Signature)
			next, last := step(op)
			if next == nil || last.Name != "Call" || target == "" {
				return true
			}
			accepted[method] = true
			detail = "reflect.Value.MethodByName · " + concrete.FullName()
			op, method = next, last
		}
		if method.Name == "Call" && target != "" && h.compatible(op, sig) {
			proof := row{"kind": "reflection", "detail": detail}
			if op.Pos() != call.Pos() {
				proof["origin"] = at(call)
			}
			if choices != nil {
				if op.Pos() != call.Pos() {
					choices["origin"] = at(call)
				}
				problems = append(problems, at(op, "message", "Dynamic reflective Go method selection", "proof", choices))
			} else {
				dependencyWithProof(op, target, proof)
				calls = append(calls, at(op, "from", g.caller(op, parents), "to", target, "proof", proof))
			}
			accepted[id], accepted[method], transparent[input] = true, true, true
			if item, ok := parents[op].(*ast.IndexExpr); ok && item.X == op {
				key := g.info.Types[item.Index].Value
				s, ok := parents[item].(*ast.SelectorExpr)
				if ok && key != nil && key.Kind() == constant.Int && sdkReflect(g.info.Uses[s.Sel]) {
					i, integer := constant.Int64Val(key)
					next, called := parents[s].(*ast.CallExpr)
					if integer && i >= 0 && i < int64(sig.Results().Len()) && called && next.Fun == s && len(next.Args) == 0 &&
						scalarGetter(sig.Results().At(int(i)).Type(), s.Sel.Name) {
						accepted[s.Sel] = true
					}
				}
			}
		}
		return true
	})
	for id, obj := range g.info.Uses {
		if parents[id] == nil || !sdkReflect(obj) || accepted[id] {
			continue
		}
		if _, isType := obj.(*types.TypeName); isType {
			continue
		}
		issue(coord(id.Pos()), "Reflective Go access requires review: "+obj.Name())
	}
}
