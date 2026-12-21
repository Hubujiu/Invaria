package main

// go/parser finds the actual cgo preamble. After the trusted Clang pass,
// present a typed, declaration-only import to go/types. Do not run cgo or
// build candidate packages. Every C selector still needs a file-local binding.
import (
	"encoding/json"
	"go/ast"
	"go/token"
	"go/types"
	"os"
	"strconv"
	"strings"
)

type prototype struct {
	Name, Signature string
	Size            int64
	Args            int
}
type header struct {
	Problem      string
	Declarations []prototype
}

var (
	cHeaders     = map[string]string{}
	declarations map[string]header
	cSymbols     = map[types.Object]prototype{}
	cRequests    = []row{}
	allowedC     = map[string]map[string]bool{}
	cModule      *types.Package
	cInt         types.Type
	cVersion     string
	invalidC     = map[*ast.SelectorExpr]bool{}
)

func (p prototype) require(site ast.Node, from, kind, method string) {
	cRequests = append(cRequests, at(site, "from", from, "kind", kind, "method", method,
		"abi", "C", "name", p.Name, "signature", p.Signature, "resolution", "cgo"))
}

func decodeInput(reader *json.Decoder) error {
	if os.Getenv("INVARIA_CGO_PHASE") != "resolve" {
		return reader.Decode(&sources)
	}
	var data struct {
		Sources map[string]string
		Foreign struct {
			Engine string
			Files  map[string]header
		}
	}
	if err := reader.Decode(&data); err != nil {
		return err
	}
	sources = data.Sources
	declarations = data.Foreign.Files
	cVersion = " + " + data.Foreign.Engine
	cModule = types.NewPackage("C", "C")
	name := types.NewTypeName(token.NoPos, cModule, "Int", nil)
	cInt = types.NewNamed(name, types.Typ[types.Int32], nil)
	cModule.Scope().Insert(name)
	return nil
}

func exportedC(name string) string {
	return strings.ToUpper(name[:1]) + name[1:]
}

func registerC(p prototype, where token.Position) bool {
	name := exportedC(p.Name)
	if old := cModule.Scope().Lookup(name); old != nil {
		if cSymbols[old] != p {
			issue(where, "Ambiguous cgo declarations for "+p.Name)
			return false
		}
		return true
	}
	var object types.Object
	if p.Size > 0 {
		object = types.NewVar(token.NoPos, cModule, name, types.NewArray(cInt, p.Size))
	} else {
		param := func() *types.Var { return types.NewVar(token.NoPos, cModule, "", cInt) }
		args := make([]*types.Var, p.Args)
		for i := range args {
			args[i] = param()
		}
		sig := types.NewSignatureType(nil, nil, nil, types.NewTuple(args...), types.NewTuple(param()), false)
		object = types.NewFunc(token.NoPos, cModule, name, sig)
	}
	cModule.Scope().Insert(object)
	cSymbols[object] = p
	return true
}

func preamble(f *ast.File) {
	file := coord(f.Pos()).Filename
	for _, decl := range f.Decls {
		block, ok := decl.(*ast.GenDecl)
		if !ok || block.Tok != token.IMPORT {
			continue
		}
		for _, spec := range block.Specs {
			imp := spec.(*ast.ImportSpec)
			name, _ := strconv.Unquote(imp.Path.Value)
			if name != "C" {
				continue
			}
			where := coord(imp.Pos())
			if imp.Name != nil || block.Lparen.IsValid() || block.Doc == nil || len(block.Specs) != 1 {
				issue(where, "Expected standalone cgo import with a declaration-only preamble")
				continue
			}
			if _, exists := cHeaders[file]; exists {
				issue(where, "More than one cgo import in the same file")
				continue
			}
			var body strings.Builder
			for _, line := range block.Doc.List {
				text := line.Text[2:]
				if strings.HasPrefix(line.Text, "/*") {
					text = strings.TrimSuffix(text, "*/")
				}
				body.WriteString(text)
				body.WriteByte('\n')
			}
			cHeaders[file] = body.String()
			if declarations == nil {
				continue
			}
			h, ok := declarations[file]
			if !ok || h.Problem != "" || len(h.Declarations) == 0 {
				issue(where, "Unsupported cgo preamble: "+h.Problem)
				continue
			}
			allowedC[file] = map[string]bool{}
			for _, p := range h.Declarations {
				allowedC[file][p.Name] = registerC(p, where)
			}
			// C identifiers need not be exported. Uppercase the initial ASCII
			// letter on the analysis copy only and reject any name collisions.
			ast.Inspect(f, func(n ast.Node) bool {
				selector, ok := n.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				id, ok := ast.Unparen(selector.X).(*ast.Ident)
				if !ok || id.Name != "C" {
					return true
				}
				member := selector.Sel.Name
				if member != "int" && !allowedC[file][member] {
					issue(coord(selector.Pos()), "Unknown cgo selector "+member)
					invalidC[selector] = true
					return true
				}
				selector.Sel.Name = exportedC(member)
				return true
			})
		}
	}
}

func finishC() {
	if cModule != nil {
		cModule.MarkComplete()
	}
}
