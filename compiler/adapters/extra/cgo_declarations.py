"""Read declaration-only cgo preambles with Clang. No cgo, linker or target build."""
import re
from clang_facts import Graph, K, c, c_linkage, definition, file_of, headers, shape, units


def prototype(n):
    # The Go importer only models signed C int, by-value functions and arrays.
    # C and Go cannot silently disagree about element size or calling convention.
    if not c_linkage(n,False) or definition(n) or not re.fullmatch(r'[A-Za-z]\w*',n.spelling):
        return
    children=list(n.get_children())
    signature=shape(n.type)
    if n.kind==K.FUNCTION_DECL and signature and re.fullmatch(r'i32\((?:i32(?:,i32)*)?\)',signature):
        if (n.result_type.spelling!='int' or any(arg.type.spelling!='int' for arg in n.get_arguments()) or
                any(p.kind!=K.PARM_DECL for p in children) or len(children)>64):
            return
        return dict(name=n.spelling,signature=signature,args=len(children))
    if n.kind==K.VAR_DECL and n.storage_class==c.StorageClass.EXTERN and n.type.kind.name=='CONSTANTARRAY':
        if (n.type.element_type.spelling!='int' or not 0<n.type.element_count<=1_000_000 or
                any(p.kind!=K.INTEGER_LITERAL for p in children)):
            return
        return dict(name=n.spelling,signature=signature,size=n.type.element_count)


def extract(profile, preambles):
    # Each block gets a unique virtual .c unit. Reject preprocessing, generated
    # code and extra linker flags, including #cgo and line continuations.
    files={}
    result={}
    for name,text in preambles.items():
        if not text.strip() or any(s in text for s in ('#','\\','%:','_Pragma','??','__attribute','__asm')):
            result[name]=dict(problem='Expected plain C prototypes without directives')
            continue
        files[name+'.c']=text
    graph=Graph(files,'libclang@18.1.1:c23/cgo:'+headers)
    if files:
        for unit,_ in units(graph, detailed=False):
            f=file_of(unit.cursor.location) or unit.spelling.removeprefix('/project/')
            key=f.removesuffix('.c')
            declarations={}
            for n in unit.cursor.get_children():
                p=prototype(n)
                if not p or p['name'] in declarations:
                    result[key]=dict(problem='Invalid, duplicate or unsupported cgo declaration')
                    break
                declarations[p['name']]=p
            else:
                result[key]=dict(declarations=list(declarations.values())) if declarations else dict(problem='Missing cgo prototypes')
    for p in graph.data['problems']:
        result[p['file'].removesuffix('.c')]=dict(problem=p['message'])
    if result.keys()!=preambles.keys():
        raise RuntimeError('Incomplete cgo preamble coverage')
    return dict(engine=graph.data['engine'],files=result)
