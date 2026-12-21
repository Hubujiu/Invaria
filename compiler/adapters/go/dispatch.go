package main

import (
	"go/ast"
	"go/types"
	"sort"
)

// A Go non-interface value has a fixed method set. For an interface value,
// follow only explicit conversions and unreassigned, non-address-taken locals.
// Never guess the implementation from the number of packages in the snapshot.
type dispatch struct {
	g     *group
	init  map[types.Object]ast.Expr
	proof map[types.Object]row
}

// Record only package functions returning one unnamed interface. Every
// return must supply a concrete type. A named result could be overwritten
// by a defer. Nested literals have their own set of returns.
var returned = map[*types.Func][]types.Type{}
var methodSites = map[*types.Func]row{}

func (g *group) collectDispatch(decl *ast.FuncDecl) {
	fn, ok := g.info.Defs[decl.Name].(*types.Func)
	if !ok || decl.Body == nil {
		return
	}
	sig, ok := fn.Type().(*types.Signature)
	if !ok {
		return
	}
	if sig.Recv() != nil {
		methodSites[fn] = at(decl, "name", fn.FullName())
		return
	}
	if sig.Results().Len() != 1 || sig.Results().At(0).Name() != "" || sig.TypeParams().Len() != 0 {
		return
	}
	if _, ok := sig.Results().At(0).Type().Underlying().(*types.Interface); !ok {
		return
	}
	var result []types.Type
	valid := true
	ast.Inspect(decl.Body, func(n ast.Node) bool {
		if !valid {
			return false
		}
		switch r := n.(type) {
		case *ast.FuncLit:
			return false
		case *ast.ReturnStmt:
			if len(r.Results) != 1 || len(result) >= 16 {
				valid = false
				return false
			}
			// Do not use a summary collected from an earlier file or infer
			// a value from an unconstrained parameter or another factory.
			typesOf := (dispatch{g: g}).receivers(r.Results[0])
			if len(typesOf) != 1 {
				valid = false
				return false
			}
			result = append(result, typesOf[0])
			return false
		}
		return true
	})
	if valid && len(result) > 0 {
		returned[fn] = result
	}
}

func (d dispatch) receivers(expr ast.Expr) []types.Type {
	for depth := 0; expr != nil && depth < 48; depth++ {
		expr = ast.Unparen(expr)
		typ := d.g.info.TypeOf(expr)
		if typ == nil || typ == types.Typ[types.Invalid] {
			return nil
		}
		if _, dynamic := typ.Underlying().(*types.Interface); !dynamic {
			return []types.Type{typ}
		}
		if call, ok := expr.(*ast.CallExpr); ok {
			if len(call.Args) == 1 && d.g.info.Types[call.Fun].IsType() {
				expr = call.Args[0]
				continue
			}
			if d.init != nil {
				if fn, ok := d.g.object(call.Fun).(*types.Func); ok {
					return returned[fn]
				}
			}
			return nil
		}
		expr = d.init[d.g.object(expr)]
	}
	return nil
}

// Resolve each concrete method set with the Go checker. A single invalid
// branch discards the entire set. Keep instantiated signatures for reflect.
func (d dispatch) methods(expr ast.Expr, contract *types.Interface, pkg *types.Package, name string) []*types.Func {
	var result []*types.Func
	seen := map[*types.Func]*types.Signature{}
	for _, t := range d.receivers(expr) {
		if contract != nil && !types.Implements(t, contract) {
			return nil
		}
		obj, _, _ := types.LookupFieldOrMethod(t, false, pkg, name)
		fn, ok := obj.(*types.Func)
		if !ok || receiver(fn) == nil || functions[fn.Origin()] == "" || methodSites[fn.Origin()] == nil {
			return nil
		}
		if _, dynamic := receiver(fn).Underlying().(*types.Interface); dynamic {
			return nil
		}
		sig, ok := fn.Type().(*types.Signature)
		if !ok {
			return nil
		}
		if previous := seen[fn.Origin()]; previous != nil {
			if !types.Identical(previous, sig) {
				return nil
			}
			continue
		}
		seen[fn.Origin()] = sig
		result = append(result, fn)
	}
	sort.Slice(result, func(i, j int) bool { return functions[result[i].Origin()] < functions[result[j].Origin()] })
	return result
}

func alternatives(options []*types.Func, kind, name string) row {
	var candidates []row
	for _, fn := range options {
		candidates = append(candidates, methodSites[fn.Origin()])
	}
	return row{"kind": kind, "detail": name, "candidates": candidates}
}

func (d dispatch) method(sel *ast.SelectorExpr) (types.Object, row) {
	selection := d.g.info.Selections[sel]
	if selection == nil {
		return d.g.object(sel), nil
	}
	fn, ok := selection.Obj().(*types.Func)
	if !ok {
		return selection.Obj(), nil
	}
	recv := receiver(fn)
	if recv == nil {
		return fn.Origin(), nil
	}
	contract, dynamic := recv.Underlying().(*types.Interface)
	if !dynamic {
		return fn.Origin(), nil
	}
	if selection.Kind() != types.MethodVal {
		return nil, row{"kind": "dispatch", "detail": fn.FullName() + " · unverified method expression"}
	}
	options := d.methods(sel.X, contract, fn.Pkg(), fn.Name())
	if len(options) == 0 {
		return nil, nil
	}
	if len(options) > 1 {
		return nil, alternatives(options, "dispatch", fn.FullName())
	}
	actual := options[0].Origin()
	return actual, row{"kind": "dispatch", "detail": actual.FullName()}
}

// A bound method captures a receiver when selected. An interface method
// expression (Port.Take) has no receiver until invoked. Only follow single-use
// local aliases in the same function and require the full selected interface,
// including any embedded methods, not just a method of the right spelling.
func (h handles) interfaceSelector(x ast.Expr) (*ast.SelectorExpr, *types.Selection) {
	sel, ok := h.origin(x).(*ast.SelectorExpr)
	if !ok {
		return nil, nil
	}
	s := h.info.Selections[sel]
	if s == nil || s.Kind() == types.FieldVal {
		return nil, nil
	}
	if _, ok := s.Recv().Underlying().(*types.Interface); !ok {
		return nil, nil
	}
	return sel, s
}

func (d dispatch) implementations(s *types.Selection, receiver ast.Expr) []*types.Func {
	contract, ok := s.Recv().Underlying().(*types.Interface)
	if !ok || receiver == nil {
		return nil
	}
	return d.methods(receiver, contract, s.Obj().Pkg(), s.Obj().Name())
}

func (d dispatch) methodExpressions(h handles, parents map[ast.Node]ast.Node, transparent map[ast.Node]bool) {
	for n := range parents {
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) == 0 {
			continue
		}
		sel, selection := h.interfaceSelector(call.Fun)
		if selection == nil || selection.Kind() != types.MethodExpr {
			continue
		}
		transparent[sel] = true
		options := d.implementations(selection, call.Args[0])
		detail := types.TypeString(selection.Recv(), nil) + "." + selection.Obj().Name()
		proof := row{"kind": "dispatch", "detail": detail}
		if len(options) > 1 {
			proof = alternatives(options, "dispatch", detail)
		}
		if call.Pos() != sel.Pos() {
			proof["origin"] = at(sel)
		}
		if len(options) != 1 {
			problems = append(problems, at(call, "message", "Dynamic Go method expression "+detail, "proof", proof))
			continue
		}
		target := functions[options[0].Origin()]
		dependencyWithProof(call, target, proof)
		calls = append(calls, at(call, "from", d.g.caller(call, parents), "to", target, "proof", proof))
	}
}

func annotate(site, proof row) row {
	if proof != nil {
		site["proof"] = proof
	}
	return site
}
