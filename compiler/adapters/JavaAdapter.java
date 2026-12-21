// Run as a single trusted source file with the JDK's source launcher.
// Javac only parses and attributes virtual files. No generate(), processors or project classpath.
import java.io.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.stream.Collectors;
import javax.lang.model.element.*;
import javax.lang.model.type.*;
import javax.tools.*;
import com.sun.source.tree.*;
import com.sun.source.util.*;

class JavaAdapter extends TreePathScanner<Void, String> {
    static final Map<String,String> sources = new TreeMap<>();
    static final List<Object> symbols = new ArrayList<>(), imports = new ArrayList<>(),
        calls = new ArrayList<>(), accesses = new ArrayList<>(), problems = new ArrayList<>();
    static final List<Object> queries = new ArrayList<>();
    static final Map<String,String> exports = new TreeMap<>();
    static final Map<Element,String> procedures = new HashMap<>(), state = new HashMap<>();
    static final Map<Element,String> fields = new HashMap<>();
    static final Map<String,String> classes = new HashMap<>();
    static final Set<Element> rebound = new HashSet<>();
    static final Map<Element,Integer> uses = new HashMap<>();
    static final Map<Element,ExpressionTree> initializers = new HashMap<>();
    static final Map<String,List<ExecutableElement>> implementations = new HashMap<>();
    static final Map<ExecutableElement,Boolean> contracts = new HashMap<>();
    static final Map<Tree,Map<String,Object>> pending = new LinkedHashMap<>();
    static final Map<Element,Map<String,Object>> sites = new HashMap<>();
    static final Set<Tree> proved = Collections.newSetFromMap(new IdentityHashMap<>());
    static final Map<Element,Map<String,Object>> origins = new HashMap<>();
    static final Set<String> ids = new HashSet<>();
    static final Set<String> reads = Set.of("get", "getOrDefault", "size", "isEmpty", "containsKey", "containsValue");
    static final Set<String> writes = Set.of("put", "putIfAbsent", "putAll", "remove", "clear", "replace",
        "replaceAll", "compute", "computeIfAbsent", "computeIfPresent", "merge");
    static Trees trees;
    static JavacTask task;
    final CompilationUnitTree unit;
    final String file;
    final String body;
    final int[] starts;
    final Set<String> imported = new HashSet<>();
    // Private callers and ignored method references have Java nest scope.
    // Keep their trees in the same compilation unit as the use site.
    final Map<ExecutableElement,List<List<? extends ExpressionTree>>> privateCalls=new HashMap<>();
    final Set<ExecutableElement> escapedMethods=new HashSet<>();
    final Map<Element,ExpressionTree> finalFields=new HashMap<>();
    final Map<Element,List<ExpressionTree>> assignedFields=new HashMap<>();
    boolean collecting;

    JavaAdapter(CompilationUnitTree unit) {
        this.unit = unit;
        file = unit.getSourceFile().getName().substring(1);
        body = sources.get(file);
        starts = java.util.stream.IntStream.rangeClosed(0,body.length()).filter(i -> i==0 ||
            body.charAt(i-1)=='\n' || (body.charAt(i-1)=='\r' && (i==body.length() || body.charAt(i)!='\n'))).toArray();
    }
    int line(int offset) {
        int at = Arrays.binarySearch(starts, Math.max(0, offset));
        return at < 0 ? -at - 1 : at + 1;
    }
    Map<String,Object> at(Tree node, Object... fields) {
        int start = (int)trees.getSourcePositions().getStartPosition(unit,node);
        int end = (int)trees.getSourcePositions().getEndPosition(unit,node);
        return row(site(start, end), fields);
    }
    Map<String,Object> site(int start,int end) {
        int l = line(start);
        return row(new LinkedHashMap<>(), "file",file,"line",l,"column",Math.max(0,start)-starts[l-1]+1,"end",line(Math.max(start,end-1)));
    }
    static Map<String,Object> row(Map<String,Object> out, Object... fields) {
        for(int i=0;i<fields.length;i+=2) out.put((String)fields[i], fields[i+1]);
        return out;
    }
    Element current() { return trees.getElement(getCurrentPath()); }
    Element of(Tree expr) { return trees.getElement(new TreePath(getCurrentPath(),expr)); }
    boolean store(Element e, VariableTree n) {
        if (e.getKind() != ElementKind.FIELD || !e.getModifiers().containsAll(Set.of(Modifier.STATIC,Modifier.FINAL))
            || !(e.asType() instanceof DeclaredType type) || !(n.getInitializer() instanceof NewClassTree init)
            || init.getClassBody()!=null) return false;
        var constructor = of(init);
        if (constructor == null || !Set.of("java.util.HashMap","java.util.TreeMap","java.util.concurrent.ConcurrentHashMap")
            .contains(constructor.getEnclosingElement().toString())) return false;
        var types = task.getTypes();
        var map = task.getElements().getTypeElement("java.util.Map").asType();
        return types.isAssignable(types.erasure(type),types.erasure(map)) && type.getTypeArguments().size()==2 &&
            type.getTypeArguments().stream().allMatch(t -> Set.of("java.lang.String","java.lang.Integer",
                "java.lang.Long","java.lang.Boolean","java.lang.Double").contains(t.toString()));
    }
    void declare(Tree n, Element e, String kind, Map<Element,String> table) {
        String name = e.getSimpleName().toString(), id = file+"#"+name;
        if(!ids.add(id)) {
            problems.add(at(n,"message","Ambiguous Java declaration " + id));
            return;
        }
        table.put(e,id);
        sites.put(e,at(n,"name",e.getEnclosingElement()+"."+name));
        String doc = trees.getDocComment(getCurrentPath());
        var declaration=at(n,"id",id,"name",name,"kind",kind,"doc",doc==null?"":doc.strip());
        if(e instanceof ExecutableElement method) {
            String result = method.asType().toString();
            if(method.isVarArgs()) result = "varargs " + result;
            if(method.getModifiers().contains(Modifier.STATIC)) result = "static " + result;
            if(!method.getThrownTypes().isEmpty()) result += " throws " +
                method.getThrownTypes().stream().map(Object::toString).collect(Collectors.joining(","));
            declaration.put("signature",result);
            declaration.put("signatureKind","typed");
        }
        symbols.add(declaration);
        if(e.getModifiers().contains(Modifier.PUBLIC) &&
            e.getEnclosingElement().getModifiers().contains(Modifier.PUBLIC)) exports.put(id,id);
    }
    public Void visitClass(ClassTree n,String from) {
        if(collecting && current() instanceof TypeElement type) classes.put(type.getQualifiedName().toString(),file);
        return super.visitClass(n,from);
    }
    public Void visitMethod(MethodTree n,String from) {
        Element e = current();
        if (e!=null && n.getReturnType()!=null && n.getBody()!=null) {
            if(collecting) {
                declare(n,e,"function",procedures);
                if(!e.getModifiers().contains(Modifier.STATIC))
                    implementations.computeIfAbsent(e.getSimpleName().toString(), k -> new ArrayList<>()).add((ExecutableElement)e);
            }
            from = procedures.getOrDefault(e,from);
        }
        return super.visitMethod(n,from);
    }
    public Void visitAssignment(AssignmentTree n,String from) {
        if(collecting) {
            Element e=of(n.getVariable());
            if(e!=null && e.getKind()==ElementKind.FIELD &&
                e.getEnclosingElement().getKind()==ElementKind.CLASS &&
                e.getModifiers().containsAll(Set.of(Modifier.PRIVATE,Modifier.FINAL)) &&
                !e.getModifiers().contains(Modifier.STATIC) && e.getAnnotationMirrors().isEmpty() &&
                constructorAssignment(e,n)) {
                var values=assignedFields.computeIfAbsent(e,k->new ArrayList<>());
                if(values.size()<16) values.add(n.getExpression());
                else rebound.add(e);
            } else rebound.add(e);
        }
        return super.visitAssignment(n,from);
    }
    // javac enforces definite assignment of blank finals. Inspect every
    // constructor that assigns the field, including overloaded ones. A
    // conditional assignment or another initializer disqualifies the field.
    boolean constructorAssignment(Element field,AssignmentTree n) {
        var path=getCurrentPath().getParentPath();
        if(!(path.getLeaf() instanceof ExpressionStatementTree)) return false;
        path=path.getParentPath();
        if(!(path.getLeaf() instanceof BlockTree)) return false;
        path=path.getParentPath();
        return path.getLeaf() instanceof MethodTree &&
            trees.getElement(path) instanceof ExecutableElement ctor &&
            ctor.getKind()==ElementKind.CONSTRUCTOR && ctor.getAnnotationMirrors().isEmpty() &&
            ctor.getEnclosingElement().equals(field.getEnclosingElement());
    }
    public Void visitCompoundAssignment(CompoundAssignmentTree n,String from) {
        if(collecting) rebound.add(of(n.getVariable()));
        return super.visitCompoundAssignment(n,from);
    }
    public Void visitVariable(VariableTree n,String from) {
        Element e = current();
        if(collecting && e!=null && (e.getKind()==ElementKind.LOCAL_VARIABLE ||
            e.getKind()==ElementKind.RESOURCE_VARIABLE) && n.getInitializer()!=null)
            initializers.put(e,n.getInitializer());
        if(e!=null && collecting && e.getKind().isField()) {
            fields.put(e,file+"#"+e.getSimpleName());
            if(e.getModifiers().containsAll(Set.of(Modifier.PRIVATE,Modifier.FINAL)) &&
               e.getAnnotationMirrors().isEmpty() && n.getInitializer()!=null)
                finalFields.put(e,n.getInitializer());
            if(store(e,n)) declare(n,e,"state",state);
        }
        if(!collecting && e!=null && e.getKind()==ElementKind.LOCAL_VARIABLE && n.getInitializer()!=null && !rebound.contains(e)) {
            var init = strip(n.getInitializer());
            Element source = of(init);
            String alias = state.get(source);
            if(alias!=null) {
                state.put(e,alias);
                if(origins.containsKey(source)) origins.put(e,origins.get(source));
            } else if(init instanceof MethodInvocationTree call) {
                Element field = reflectedField(call);
                if(field!=null) {
                    state.put(e,state.get(field));
                    origins.put(e,evidence("reflection",field));
                }
            }
        }
        return super.visitVariable(n,from);
    }
    void dependency(Tree node,String target) {
        dependency(node,target,null);
    }
    void dependency(Tree node,String target,Map<String,Object> proof) {
        if(imported.contains(target)) return;
        String[] parts = target.split("#",2);
        if(!parts[0].equals(file)) imports.add(withProof(at(node,"target",parts[0],"names",List.of(parts[1])),proof));
    }
    static Map<String,Object> withProof(Map<String,Object> item,Map<String,Object> proof) {
        if(proof!=null) item.put("proof",proof);
        return item;
    }
    static Map<String,Object> evidence(String kind,Element member) {
        return row(new LinkedHashMap<>(),"kind",kind,"detail",member.getEnclosingElement()+"."+member.getSimpleName());
    }
    static ExpressionTree strip(ExpressionTree n) {
        for(;;) {
            if(n instanceof ParenthesizedTree p) n=p.getExpression();
            else if(n instanceof TypeCastTree c) n=c.getExpression();
            else return n;
        }
    }
    static ExpressionTree receiver(MethodInvocationTree call) {
        return call.getMethodSelect() instanceof MemberSelectTree member ? member.getExpression() : null;
    }
    // A declared interface (or the only implementation seen so far) does not
    // prove a runtime receiver. Follow construction through stable locals
    // and the inline initializers of private final fields only.
    TypeElement exactType(ExpressionTree expr) {
        for(int i=0;expr!=null && i<48;i++) {
            var mirror=trees.getTypeMirror(new TreePath(getCurrentPath(),expr));
            if(mirror instanceof DeclaredType d && d.asElement() instanceof TypeElement type &&
                (type.getModifiers().contains(Modifier.FINAL) || expr instanceof NewClassTree)) return type;
            var inner=strip(expr);
            if(inner!=expr) { expr=inner; continue; }
            Element e=of(expr);
            if(rebound.contains(e)) return null;
            expr=initializers.getOrDefault(e,finalFields.get(e));
        }
        return null;
    }
    boolean projectMember(ExecutableElement method) {
        return contracts.computeIfAbsent(method,this::hasImplementation);
    }
    boolean hasImplementation(ExecutableElement method) {
        if(trees.getPath(method)!=null) return true;
        // Includes overrides of external contracts such as Runnable.run().
        for(var m : implementations.getOrDefault(method.getSimpleName().toString(),List.of()))
            if(task.getElements().overrides(m,method,(TypeElement)m.getEnclosingElement())) return true;
        return false;
    }
    ExecutableElement dispatch(ExecutableElement method,ExpressionTree expr) {
        if(method.getModifiers().contains(Modifier.PRIVATE) || method.getModifiers().contains(Modifier.FINAL) ||
            method.getEnclosingElement().getModifiers().contains(Modifier.FINAL) ||
            expr instanceof IdentifierTree id && id.getName().contentEquals("super")) return method;
        return implementation(method,exactType(expr));
    }
    ExecutableElement implementation(ExecutableElement method,TypeElement type) {
        if(type==null) return null;
        var elements=task.getElements();
        ExecutableElement result=null;
        for(Element member:elements.getAllMembers(type)) {
            if(member.getKind()!=ElementKind.METHOD || !member.getSimpleName().equals(method.getSimpleName()) ||
                member.getModifiers().contains(Modifier.ABSTRACT)) continue;
            var candidate=(ExecutableElement)member;
            if(candidate.equals(method) || elements.overrides(candidate,method,type)) {
                if(result!=null && !result.equals(candidate)) return null;
                result=candidate;
            }
        }
        return result;
    }
    // A sealed hierarchy can have open branches. Only exhaust *source*
    // permits lists, including an instantiable base and all concrete leaves.
    // The number of implementations found by a repository search is irrelevant.
    boolean closedTypes(TypeElement type, Set<TypeElement> types, Set<TypeElement> visited) {
        if(!visited.add(type)) return true;
        if(visited.size()>64 || trees.getPath(type)==null) return false;
        var mods=type.getModifiers();
        if(!mods.contains(Modifier.ABSTRACT) && !type.getKind().isInterface()) types.add(type);
        if(mods.contains(Modifier.FINAL)) return true;
        var permitted=type.getPermittedSubclasses();
        if(!mods.contains(Modifier.SEALED) || permitted.isEmpty()) return false;
        for(var next:permitted) {
            if(!(next instanceof DeclaredType d) || !(d.asElement() instanceof TypeElement child) ||
                !closedTypes(child,types,visited)) return false;
        }
        return true;
    }
    // A conditional of concrete receivers can also be closed, even through
    // local aliases. Limit the number of visited expressions to bound work.
    boolean receivers(ExpressionTree expr, Set<TypeElement> types, Set<Tree> visited) {
        if(expr==null || visited.size()>=64) return false;
        if(!visited.add(expr)) return false;
        TypeElement t=exactType(expr);
        if(t!=null) {
            types.add(t);
            return true;
        }
        var mirror=trees.getTypeMirror(new TreePath(getCurrentPath(),expr));
        if(mirror instanceof DeclaredType d && d.asElement() instanceof TypeElement root &&
           root.getModifiers().contains(Modifier.SEALED)) {
            var leaves=new LinkedHashSet<TypeElement>();
            if(closedTypes(root,leaves,new HashSet<>()) && !leaves.isEmpty()) {
                types.addAll(leaves);
                return true;
            }
        }
        var node=strip(expr);
        if(node instanceof ConditionalExpressionTree cond)
            return receivers(cond.getTrueExpression(),types,visited) &&
                   receivers(cond.getFalseExpression(),types,visited);
        Element e=of(node);
        if(rebound.contains(e)) return false;
        if(finalFields.containsKey(e)) return receivers(finalFields.get(e),types,visited);
        if(assignedFields.containsKey(e)) {
            for(var value:assignedFields.get(e)) if(!receivers(value,types,visited)) return false;
            return true;
        }
        if(e!=null && e.getKind()==ElementKind.PARAMETER &&
           e.getEnclosingElement() instanceof ExecutableElement method) {
            // A private non-escaping helper is closed over its direct calls.
            // Require an argument proof at every site; do not infer closure
            // from a repository-wide search for interface implementations.
            var calls=privateCalls.get(method);
            if(calls==null || escapedMethods.contains(method) || method.isVarArgs() ||
               !method.getAnnotationMirrors().isEmpty() || !e.getAnnotationMirrors().isEmpty() ||
               (method.getKind()!=ElementKind.CONSTRUCTOR && !procedures.containsKey(method))) return false;
            int i=method.getParameters().indexOf(e);
            if(i<0) return false;
            for(var args:calls)
                if(args.size()!=method.getParameters().size() || !receivers(args.get(i),types,visited)) return false;
            return !calls.isEmpty();
        }
        return receivers(initializers.get(e),types,visited);
    }
    List<ExecutableElement> alternatives(ExecutableElement method,ExpressionTree expr) {
        var types=new LinkedHashSet<TypeElement>();
        var targets=new TreeMap<String,ExecutableElement>();
        if(!receivers(expr,types,new HashSet<>()) || types.size()>64) return List.of();
        for(var t:types) {
            var member=implementation(method,t);
            String id=procedures.get(member);
            if(id==null) return List.of();
            targets.put(id,member);
            if(targets.size()>16) return List.of();
        }
        return List.copyOf(targets.values());
    }
    Map<String,Object> alternativesProof(String kind,String name,List<ExecutableElement> options) {
        return row(new LinkedHashMap<>(),"kind",kind,"detail",name,"candidates",
            options.stream().map(sites::get).toList());
    }
    // Both Class.getMethod(name, Class<?>...) and Method.invoke(obj, Object...)
    // can pass a prepacked varargs array. Only expand a fresh initializer
    // with a single flow to this use. An Object cast passes the array as one
    // argument, so check the original expression's attributed type first.
    List<? extends ExpressionTree> reflectiveArguments(MethodInvocationTree n) {
        var args=n.getArguments();
        if(args.size()!=2) return args.subList(1,args.size());
        var arg=args.get(1);
        var original=trees.getTypeMirror(new TreePath(getCurrentPath(),arg));
        if(original==null || original.getKind()==TypeKind.ERROR || original.getKind()==TypeKind.NULL)
            return null;
        if(!(original instanceof ArrayType)) return args.subList(1,args.size());
        if(!(of(n) instanceof ExecutableElement e) || !e.isVarArgs() || e.getParameters().size()!=2 ||
           !task.getTypes().isAssignable(original,e.getParameters().get(1).asType()) ||
           !(singleUse(arg) instanceof NewArrayTree array) || array.getInitializers()==null ||
           array.getInitializers().size()>32) return null;
        return array.getInitializers();
    }
    ExecutableElement reflectedTarget(ExecutableElement method,MethodInvocationTree n) {
        var types=task.getTypes();
        var args=reflectiveArguments(n);
        if(args==null || args.size()!=method.getParameters().size()) return null;
        for(int i=0;i<args.size();i++) {
            var actual=trees.getTypeMirror(new TreePath(getCurrentPath(),args.get(i)));
            var formal=types.erasure(method.getParameters().get(i).asType());
            if(actual==null || actual.getKind()==TypeKind.ERROR || !types.isAssignable(actual,formal)) return null;
        }
        var target=n.getArguments().get(0);
        if(method.getModifiers().contains(Modifier.STATIC))
            return target.getKind()==Tree.Kind.NULL_LITERAL?method:null;
        var type=exactType(target);
        if(type==null || !types.isSubtype(types.erasure(type.asType()),types.erasure(method.getEnclosingElement().asType()))) return null;
        return dispatch(method,target);
    }
    String constant(ExpressionTree expr,int depth) {
        if(depth>24) return null;
        if(expr instanceof ParenthesizedTree p) return constant(p.getExpression(),depth+1);
        if(expr instanceof LiteralTree l && l.getValue() instanceof String s) return s;
        if(of(expr) instanceof VariableElement v && v.getConstantValue() instanceof String s) return s;
        if(expr instanceof BinaryTree plus && plus.getKind()==Tree.Kind.PLUS) {
            String a=constant(plus.getLeftOperand(),depth+1), b=constant(plus.getRightOperand(),depth+1);
            if(a!=null && b!=null) return a+b;
        }
        return null;
    }
    boolean builtin(MethodInvocationTree call,String owner,String method) {
        return of(call) instanceof ExecutableElement e && e.getEnclosingElement().toString().equals(owner) &&
            e.getSimpleName().contentEquals(method);
    }
    // Only consume handles that have no other uses. Escapes, dynamic names
    // and attempts to change accessibility retain review findings.
    ExpressionTree singleUse(ExpressionTree expr) {
        for(int i=0;expr!=null && i<48;i++) {
            expr=strip(expr);
            Element e=of(expr);
            if(!initializers.containsKey(e) || rebound.contains(e) || uses.getOrDefault(e,0)!=1) break;
            expr=initializers.get(e);
        }
        return expr;
    }
    TypeMirror literalType(ExpressionTree expr) {
        if(expr instanceof MemberSelectTree m && m.getIdentifier().contentEquals("class"))
            return trees.getTypeMirror(new TreePath(getCurrentPath(),m.getExpression()));
        return null;
    }
    Element lookup(ExpressionTree expr,boolean method) {
        return lookup(expr,method,null,true);
    }
    Element lookup(ExpressionTree expr,boolean method,String selected,boolean consume) {
        if(!(singleUse(expr) instanceof MethodInvocationTree lookup) || lookup.getArguments().isEmpty() ||
            !(builtin(lookup,"java.lang.Class",method?"getMethod":"getField") ||
              builtin(lookup,"java.lang.Class",method?"getDeclaredMethod":"getDeclaredField"))) return null;
        String name=selected==null?constant(lookup.getArguments().get(0),0):selected;
        if(name==null) return null;
        var cls=singleUse(receiver(lookup));
        TypeElement type=null;
        if(literalType(cls) instanceof DeclaredType d) type=(TypeElement)d.asElement();
        else if(cls instanceof MethodInvocationTree load && builtin(load,"java.lang.Class","forName") &&
                load.getArguments().size()==1) {
            String key=constant(load.getArguments().get(0),0);
            if(key!=null && classes.containsKey(key)) type=task.getElements().getTypeElement(key);
            if(type!=null && type.getNestingKind()!=NestingKind.TOP_LEVEL) return null;
        } else if(cls instanceof MethodInvocationTree actual && builtin(actual,"java.lang.Object","getClass"))
            type=exactType(receiver(actual));
        if(type==null || !classes.containsKey(type.getQualifiedName().toString()) ||
            !type.getModifiers().contains(Modifier.PUBLIC)) return null;
        var signature=method?reflectiveArguments(lookup):List.<ExpressionTree>of();
        if(signature==null) return null;
        Element found=null;
        outer: for(var member:type.getEnclosedElements()) {
            if(!member.getSimpleName().contentEquals(name) || !member.getModifiers().contains(Modifier.PUBLIC)) continue;
            if(method) {
                if(!(member instanceof ExecutableElement e) || !procedures.containsKey(e) ||
                    e.getParameters().size()!=signature.size()) continue;
                var types=task.getTypes();
                for(int i=0;i<e.getParameters().size();i++) {
                    var t=literalType(signature.get(i));
                    if(t==null || !types.isSameType(types.erasure(e.getParameters().get(i).asType()),t)) continue outer;
                }
            } else if(!state.containsKey(member)) continue;
            if(found!=null) return null;
            found=member;
        }
        if(found!=null && consume) {
            proved.add(lookup);
            proved.add(cls);
        }
        return found;
    }
    // Keep a finite set as review evidence, never as a collection of calls.
    // Both branches must satisfy the same runtime lookup and argument checks.
    void reflectedChoice(MethodInvocationTree call,String from) {
        var handle=singleUse(receiver(call));
        if(!(handle instanceof MethodInvocationTree lookup) || lookup.getArguments().isEmpty()) return;
        if(!(singleUse(lookup.getArguments().get(0)) instanceof ConditionalExpressionTree conditional)) return;
        var targets=new TreeMap<String,ExecutableElement>();
        String last=null;
        for(var branch:List.of(conditional.getTrueExpression(),conditional.getFalseExpression())) {
            last=constant(branch,0);
            if(last==null || !(lookup(handle,true,last,false) instanceof ExecutableElement method)) return;
            var target=reflectedTarget(method,call);
            if(!procedures.containsKey(target)) return;
            targets.put(procedures.get(target),target);
        }
        lookup(handle,true,last,true);
        if(targets.size()==1) {
            call(call,from,targets.firstEntry().getValue(),"reflection");
            proved.add(call);
        } else {
            var proof=alternativesProof("reflection","Method.invoke",List.copyOf(targets.values()));
            proof.put("origin",at(conditional));
            pending.get(call).put("proof",proof);
        }
    }
    Element reflectedField(MethodInvocationTree call) {
        if(!builtin(call,"java.lang.reflect.Field","get") || call.getArguments().size()!=1 ||
            call.getArguments().get(0).getKind()!=Tree.Kind.NULL_LITERAL) return null;
        return lookup(receiver(call),false);
    }
    // invokeExact is signature-polymorphic. javac supplies the descriptor
    // at this call site, including its contextual result type. A cast to
    // Object, automatic boxing or a dropped result changes that descriptor.
    boolean sameDescriptor(TypeMirror actual,TypeMirror expected) {
        if(actual==null || expected==null || actual.getKind()==TypeKind.ERROR ||
           actual.getKind()==TypeKind.NULL || expected.getKind()==TypeKind.ERROR) return false;
        var types=task.getTypes();
        return types.isSameType(types.erasure(actual),types.erasure(expected));
    }
    void exactHandle(MethodInvocationTree call,String from) {
        if(!(singleUse(receiver(call)) instanceof MethodInvocationTree find) ||
           find.getArguments().size()!=3) return;
        boolean stat=builtin(find,"java.lang.invoke.MethodHandles.Lookup","findStatic");
        if(!stat && !builtin(find,"java.lang.invoke.MethodHandles.Lookup","findVirtual")) return;
        if(!(singleUse(receiver(find)) instanceof MethodInvocationTree factory) ||
           !factory.getArguments().isEmpty() ||
           !(builtin(factory,"java.lang.invoke.MethodHandles","lookup") ||
             builtin(factory,"java.lang.invoke.MethodHandles","publicLookup"))) return;
        var parts=find.getArguments();
        if(!(literalType(singleUse(parts.get(0))) instanceof DeclaredType cls) ||
           !(cls.asElement() instanceof TypeElement type) || trees.getPath(type)==null ||
           !type.getModifiers().contains(Modifier.PUBLIC) || type.getNestingKind()!=NestingKind.TOP_LEVEL ||
           !(singleUse(parts.get(2)) instanceof MethodInvocationTree signature) ||
           !builtin(signature,"java.lang.invoke.MethodType","methodType")) return;
        var desc=signature.getArguments();
        var args=call.getArguments();
        int offset=stat?0:1;
        if(desc.isEmpty() || desc.size()>33 || desc.size()-1+offset!=args.size() ||
           (!stat && !sameDescriptor(trees.getTypeMirror(new TreePath(getCurrentPath(),args.get(0))),cls))) return;
        String name=constant(parts.get(1),0);
        if(name==null) return;
        ExecutableElement selected=null;
        outer: for(var element:type.getEnclosedElements()) {
            if(!(element instanceof ExecutableElement member) || member.getKind()!=ElementKind.METHOD ||
               !member.getSimpleName().contentEquals(name) || !member.getModifiers().contains(Modifier.PUBLIC) ||
               member.getModifiers().contains(Modifier.STATIC)!=stat || member.getParameters().size()!=desc.size()-1 ||
               !sameDescriptor(literalType(desc.get(0)),member.getReturnType()) ||
               !sameDescriptor(trees.getTypeMirror(getCurrentPath()),member.getReturnType())) continue;
            for(int i=0;i<member.getParameters().size();i++) {
                var formal=member.getParameters().get(i).asType();
                var actual=trees.getTypeMirror(new TreePath(getCurrentPath(),args.get(i+offset)));
                if(!sameDescriptor(literalType(desc.get(i+1)),formal) || !sameDescriptor(actual,formal))
                    continue outer;
            }
            if(selected!=null) return;
            selected=member;
        }
        if(selected==null) return;
        if(!stat) selected=dispatch(selected,args.get(0));
        if(!procedures.containsKey(selected)) return;
        proved.addAll(List.of(call,find,signature,factory));
        var proof=evidence("reflection",selected);
        proof.put("origin",at(find));
        emit(call,from,selected,proof);
    }
    void call(Tree n,String from,Element method,String kind) {
        emit(n,from,method,kind==null?null:evidence(kind,method));
    }
    void emit(Tree n,String from,Element method,Map<String,Object> proof) {
        String target=procedures.get(method);
        dependency(n,target,proof);
        calls.add(withProof(at(n,"from",from,"to",target),proof));
    }
    // javac has already selected the overload and checked the function
    // descriptor. A single-use local must invoke the abstract operation, not
    // an inherited default method or an unrelated call on the handle.
    boolean methodReference(MethodInvocationTree n,ExecutableElement sam,String from) {
        if(!sam.getModifiers().contains(Modifier.ABSTRACT) ||
           !(sam.getEnclosingElement() instanceof TypeElement owner) ||
           !task.getElements().isFunctionalInterface(owner) ||
           !(singleUse(receiver(n)) instanceof MemberReferenceTree ref) ||
           ref.getMode()!=MemberReferenceTree.ReferenceMode.INVOKE ||
           !(of(ref) instanceof ExecutableElement member)) return false;
        var descriptor=trees.getTypeMirror(new TreePath(getCurrentPath(),ref));
        var types=task.getTypes();
        if(!(descriptor instanceof DeclaredType) ||
           !types.isSubtype(types.erasure(descriptor),types.erasure(owner.asType()))) return false;
        // The functional descriptor and single-use handle have both been
        // checked by javac. Attribute a JDBC submission to the invocation
        // of the handle, never to taking the method reference.
        if(jdbc.reference(n,ref,member,from)) return true;
        if(!member.getModifiers().contains(Modifier.STATIC)) {
            var bound=ref.getQualifierExpression();
            if(of(bound) instanceof TypeElement) return false; // unbound receiver
            member=dispatch(member,bound);
        }
        if(!procedures.containsKey(member)) return false;
        var proof=evidence("dispatch",member);
        proof.put("origin",at(ref));
        emit(n,from,member,proof);
        proved.add(ref);
        return true;
    }
    void dynamicCall(MethodInvocationTree n,ExecutableElement method,String from) {
        var expr=receiver(n);
        var target=dispatch(method,expr);
        if(procedures.containsKey(target)) {
            call(n,from,target,"dispatch");
            return;
        }
        if(target!=null && trees.getPath(target)==null) return;
        var options=target==null?alternatives(method,expr):List.<ExecutableElement>of();
        if(options.size()==1) {
            call(n,from,options.get(0),"dispatch");
            return;
        }
        unknownArgument(n,method,from);
        String name=method.getEnclosingElement()+"."+method.getSimpleName();
        var problem=at(n,"message","Dynamic Java dispatch "+name);
        if(!options.isEmpty()) problem.put("proof",alternativesProof("dispatch",name,options));
        problems.add(problem);
    }
    // Keep the original dispatch obligation. A literal reaching an opaque
    // interface may identify a protected table, never an executed operation.
    void unknownArgument(MethodInvocationTree n,ExecutableElement method,String from) {
        if(n.getArguments().isEmpty())return;
        String name=method.getSimpleName().toString().toLowerCase(Locale.ROOT);
        if(name.length()>128)return;
        String value=constant(n.getArguments().get(0),0);
        if(value==null || value.isBlank() || value.length()>262144)return;
        var hint=row(new LinkedHashMap<>(),"form","member","name",name,"value",value);
        queries.add(at(n,"from",from,"unbound",true,"hint",hint));
    }
    // JDBC binding uses only attributed JDK symbols. The driver is never
    // loaded and statement text is passed to the shared SQL frontend.
    final class Jdbc {
        static final Set<String> handles=Set.of("java.sql.Connection","java.sql.Statement",
            "java.sql.PreparedStatement","java.sql.CallableStatement");
        static final Set<String> terminals=Set.of("execute","executeQuery","executeUpdate","executeLargeUpdate");
        record Client(String db, String type, String sql, MethodInvocationTree creation) {}
        final Map<MemberReferenceTree,String> indirect=new LinkedHashMap<>();
        final class Batch {
            final BlockTree block;
            final Map<String,Tree> statements=new LinkedHashMap<>();
            boolean branched,escaped;
            Batch(BlockTree block) { this.block=block; }
        }
        final Map<Tree,Batch> batches=new IdentityHashMap<>();
        String text(ExpressionTree n) {
            for(int i=0;n!=null && i<24;i++) {
                n=strip(n);
                String value=constant(n,0);
                if(value!=null) return value;
                Element key=of(n);
                if(!(key instanceof VariableElement) || rebound.contains(key)) return null;
                n=initializers.get(key);
            }
            return null;
        }
        boolean usable(String sql) {
            return sql!=null && !sql.isBlank() && sql.length()<=262144 && sql.indexOf(0)<0;
        }
        boolean jdbc(String owner) {
            return handles.contains(owner) || owner.equals("java.sql.DriverManager") ||
                owner.equals("java.sql.Driver") || owner.equals("javax.sql.DataSource");
        }
        // Follow only a local value that has a single stable initializer.
        // An annotated type, a method parameter or a field is insufficient.
        Client resolve(ExpressionTree expr,int depth) {
            if(expr==null || depth>24) return null;
            expr=strip(expr);
            Element e=of(expr);
            if(e instanceof VariableElement && initializers.containsKey(e) && !rebound.contains(e))
                return resolve(initializers.get(e),depth+1);
            if(!(expr instanceof MethodInvocationTree call) || !(e instanceof ExecutableElement method))return null;
            var owner=method.getEnclosingElement().toString();
            var name=method.getSimpleName().toString();
            var args=call.getArguments();
            if(owner.equals("java.sql.DriverManager") && name.equals("getConnection") && args.size()==1) {
                String url=text(args.get(0));
                if(url!=null && url.matches("jdbc:sqlite:[A-Za-z0-9_-]+\\.(db|sqlite|sqlite3)"))
                    return new Client(url.substring("jdbc:sqlite:".length()),"Connection",null,call);
            }
            if(!owner.equals("java.sql.Connection"))return null;
            Client db=resolve(receiver(call),depth+1);
            if(db==null || !db.type.equals("Connection"))return null;
            if(name.equals("createStatement") && args.isEmpty())
                return new Client(db.db,"Statement",null,call);
            if(name.equals("prepareStatement") && args.size()==1)
                return new Client(db.db,"PreparedStatement",text(args.get(0)),call);
            return null;
        }
        void uncertain(Tree n,String from,String detail) {
            uncertain(n,from,detail,null);
        }
        void uncertain(Tree n,String from,String detail,Client client) {
            var proof=row(new LinkedHashMap<>(),"kind","framework","detail","JDBC · "+detail);
            if(client!=null) proof.put("origin",at(client.creation));
            queries.add(at(n,"from",from,"unbound",true,"proof",proof));
        }
        void use(Tree n,String from) {
            var parent=getCurrentPath().getParentPath();
            while(parent!=null && (parent.getLeaf() instanceof ParenthesizedTree ||
                parent.getLeaf() instanceof TypeCastTree)) {
                n=parent.getLeaf();
                parent=parent.getParentPath();
            }
            if(parent==null)return;
            var use=parent.getLeaf();
            if(use instanceof MemberSelectTree member && member.getExpression()==n &&
               parent.getParentPath().getLeaf() instanceof MethodInvocationTree call &&
               call.getMethodSelect()==member && trees.getElement(parent) instanceof ExecutableElement e &&
               jdbc(e.getEnclosingElement().toString()))return;
            if(use instanceof VariableTree decl && decl.getInitializer()==n &&
               trees.getElement(parent) instanceof VariableElement variable &&
               initializers.containsKey(variable) && !rebound.contains(variable) &&
               handles.contains(variable.asType().toString()))return;
            if(use instanceof TryTree block && block.getResources().contains(n))return;
            // visitMemberReference already emits one finding at this location.
            if(use instanceof MemberReferenceTree ref && ref.getQualifierExpression()==n &&
               trees.getElement(parent) instanceof ExecutableElement member &&
               jdbc(member.getEnclosingElement().toString()))return;
            if(use instanceof ExpressionStatementTree)return;
            if(n instanceof ExpressionTree expression) {
                var client=resolve(expression,0);
                if(client!=null && batches.containsKey(client.creation))
                    batches.get(client.creation).escaped=true;
            }
            uncertain(n,from,"handle escapes or is reassigned");
        }
        void openBatch(MethodInvocationTree creation) {
            var parent=getCurrentPath().getParentPath();
            if(!(parent.getLeaf() instanceof VariableTree decl) || decl.getInitializer()!=creation)return;
            var scope=parent.getParentPath().getLeaf();
            if(scope instanceof BlockTree block)batches.put(creation,new Batch(block));
            if(scope instanceof TryTree resources && resources.getResources().contains(decl))
                batches.put(creation,new Batch(resources.getBlock()));
        }
        String statement(MethodInvocationTree call,Client client) {
            if(client==null)return null;
            var args=call.getArguments();
            if(client.type.equals("Statement") && args.size()==1)return text(args.get(0));
            if(client.type.equals("PreparedStatement") && args.isEmpty())return client.sql;
            return null;
        }
        void submit(MethodInvocationTree site,String from,Client client,String name,String sql,Tree origin) {
            if(!usable(sql) || client==null) {
                uncertain(site,from,name+" requires a bound client and constant SQL",client);
                return;
            }
            var proof=row(new LinkedHashMap<>(),"kind","framework","detail","JDBC "+client.type+"."+name,
                "origin",at(origin));
            queries.add(at(site,"from",from,"database",client.db,"sql",sql,"multi",false,"proof",proof));
        }
        boolean reference(MethodInvocationTree call,MemberReferenceTree ref,ExecutableElement method,String from) {
            var name=method.getSimpleName().toString();
            if(!jdbc(method.getEnclosingElement().toString()) || !terminals.contains(name))return false;
            var client=resolve(ref.getQualifierExpression(),0);
            if(client==null)return false;
            submit(call,from,client,name+" via method reference",statement(call,client),ref);
            proved.add(ref);
            return true;
        }
        // Only a fresh local Statement and a linear sequence in its own
        // block can establish what is pending. A nested loop, branch, escape
        // or nonconstant item prevents a definite batch effect. Clear cancels
        // pending work and the terminal consumes it, including on aliases.
        void batch(MethodInvocationTree call,String name,String from,Client client) {
            boolean terminal=name.equals("executeBatch") || name.equals("executeLargeBatch");
            var state=client==null?null:batches.get(client.creation);
            if(state==null) {
                if(terminal)uncertain(call,from,"unbound "+name,client);
                return;
            }
            var path=getCurrentPath().getParentPath();
            var enclosing=path.getLeaf();
            boolean local=enclosing instanceof ExpressionStatementTree ||
                (enclosing instanceof VariableTree v && v.getInitializer()==call) ||
                (enclosing instanceof ReturnTree r && r.getExpression()==call);
            boolean linear=local && path.getParentPath().getLeaf()==state.block;
            if(!linear)state.branched=true;
            if(name.equals("clearBatch") && linear) {
                state.branched=false;
                state.statements.clear();
            }
            if(name.equals("addBatch")) {
                String sql=statement(call,client);
                if(!usable(sql) || state.statements.size()>=128)state.branched=true;
                if(!state.branched)state.statements.putIfAbsent(sql,call);
            }
            if(!terminal)return;
            if(state.branched || state.escaped)uncertain(call,from,"uncertain contents of "+name,client);
            else state.statements.forEach((sql,origin)->submit(call,from,client,name,sql,origin));
            if(linear)state.statements.clear();
        }
        void inspect(MethodInvocationTree n, ExecutableElement method,String owner,String from) {
            String name=method.getSimpleName().toString();
            if(owner.equals("java.sql.ResultSet")) {
                if(name.startsWith("update") || name.equals("insertRow") || name.equals("deleteRow") ||
                   name.equals("unwrap") || name.equals("getStatement")) uncertain(n,from,name);
                return;
            }
            if(!jdbc(owner))return;
            if(name.equals("getConnection") || name.equals("prepareStatement") || name.equals("createStatement")) {
                if(!name.equals("getConnection"))openBatch(n);
                use(n,from);
                return;
            }
            if(Set.of("addBatch","clearBatch","executeBatch","executeLargeBatch").contains(name)) {
                batch(n,name,from,resolve(receiver(n),0));
                return;
            }
            if(terminals.contains(name)) {
                Client client=resolve(receiver(n),0);
                if(client!=null) {
                    var queued=batches.get(client.creation);
                    if(queued!=null && !queued.statements.isEmpty())queued.branched=true;
                }
                submit(n,from,client,name,statement(n,client),client==null?n:client.creation);
                return;
            }
            // Binding parameters does not submit a statement.
            if(owner.equals("java.sql.PreparedStatement") && name.startsWith("set"))return;
            if(!Set.of("close","commit","rollback","setAutoCommit","getAutoCommit","isClosed",
                "isValid","getUpdateCount","getResultSet","clearParameters").contains(name))
                uncertain(n,from,name,resolve(receiver(n),0));
        }
    }
    final Jdbc jdbc=new Jdbc();
    void privateCall(List<? extends ExpressionTree> args) {
        if(!collecting || !(current() instanceof ExecutableElement m) ||
           !m.getModifiers().contains(Modifier.PRIVATE)) return;
        var calls=privateCalls.computeIfAbsent(m,k->new ArrayList<>());
        if(calls.size()<16) calls.add(args);
        else escapedMethods.add(m);
    }
    public Void visitNewClass(NewClassTree n,String from) {
        privateCall(n.getArguments());
        return super.visitNewClass(n,from);
    }
    public Void visitMethodInvocation(MethodInvocationTree n,String from) {
        // Explicit this(...) and super(...) are constructor calls too.
        privateCall(n.getArguments());
        if(!collecting && current() instanceof ExecutableElement e) {
            String owner=e.getEnclosingElement().toString();
            jdbc.inspect(n,e,owner,from);
            if(e.getKind()==ElementKind.METHOD && e.getModifiers().contains(Modifier.STATIC)) {
                if(procedures.containsKey(e)) call(n,from,e,null);
                else if(trees.getPath(e)!=null) {
                    unknownArgument(n,e,from);
                    problems.add(at(n,"message","Java method without source body "+owner+"."+e.getSimpleName()));
                }
            } else if(e.getKind()==ElementKind.METHOD && !methodReference(n,e,from) && projectMember(e))
                dynamicCall(n,e,from);
            if(owner.startsWith("java.lang.reflect.") || owner.startsWith("java.lang.invoke.") ||
                owner.equals("java.lang.Class")) {
                pending.put(n,at(n,"message","Reflective access requires review"));
                if(builtin(n,"java.lang.invoke.MethodHandle","invokeExact")) exactHandle(n,from);
                else if(builtin(n,"java.lang.reflect.Method","invoke") && !n.getArguments().isEmpty()) {
                    if(lookup(receiver(n),true) instanceof ExecutableElement method) {
                        var actual=reflectedTarget(method,n);
                        if(procedures.containsKey(actual)) {
                            call(n,from,actual,"reflection");
                            proved.add(n);
                        }
                    } else reflectedChoice(n,from);
                } else {
                    var field=reflectedField(n);
                    if(field!=null) {
                        access(n,from,state.get(field),evidence("reflection",field));
                        proved.add(n);
                    }
                }
            }
        }
        return super.visitMethodInvocation(n,from);
    }
    public Void visitMemberReference(MemberReferenceTree n,String from) {
        if(collecting && current() instanceof ExecutableElement method) escapedMethods.add(method);
        if(!collecting && current() instanceof ExecutableElement e) {
            String owner=e.getEnclosingElement().toString();
            if(jdbc.jdbc(owner)||owner.equals("java.sql.ResultSet"))
                jdbc.indirect.put(n,from);
            if(projectMember(e) || owner.startsWith("java.lang.reflect.") || owner.startsWith("java.lang.invoke.") ||
               owner.equals("java.lang.Class"))
                pending.put(n,at(n,"message","Indirect Java method reference"));
        }
        return super.visitMemberReference(n,from);
    }
    public Void visitImport(ImportTree n,String from) {
        // Class imports alone are not member references. Explicit static
        // imports do declare such a reference, including unused ones.
        if(!collecting && n.isStatic() && n.getQualifiedIdentifier() instanceof MemberSelectTree member) {
            String source = classes.get(member.getExpression().toString());
            if(source!=null) {
                String key = source+"#"+member.getIdentifier();
                dependency(n,key);
                imported.add(key);
            }
        }
        return null;
    }
    public Void visitIdentifier(IdentifierTree n,String from) {
        if(collecting) uses.merge(current(),1,Integer::sum);
        else if(current() instanceof VariableElement v && Jdbc.handles.contains(v.asType().toString()))
            jdbc.use(n,from);
        access(n,from);
        return super.visitIdentifier(n,from);
    }
    public Void visitMemberSelect(MemberSelectTree n,String from) {
        access(n,from);
        return super.visitMemberSelect(n,from);
    }
    void access(Tree n,String from) {
        if(collecting) return;
        Element current = current();
        String id = state.get(current);
        if(id==null) {
            if(fields.containsKey(current)) dependency(n,fields.get(current));
            return;
        }
        access(n,from,id,origins.get(current));
    }
    void access(Tree n,String from,String id,Map<String,Object> proof) {
        TreePath p = getCurrentPath().getParentPath();
        while(p.getLeaf() instanceof ParenthesizedTree || p.getLeaf() instanceof TypeCastTree) {
            n = p.getLeaf();
            p = p.getParentPath();
        }
        if(p.getLeaf() instanceof VariableTree decl && state.containsKey(trees.getElement(p)) && decl.getInitializer()==n) return;
        dependency(n,id,proof);
        String kind="unknown", method="?";
        if(p.getLeaf() instanceof MemberSelectTree member && member.getExpression()==n &&
            p.getParentPath().getLeaf() instanceof MethodInvocationTree call && call.getMethodSelect()==member) {
            method = member.getIdentifier().toString();
            if(reads.contains(method)) kind="read";
            if(writes.contains(method)) kind="write";
        }
        accesses.add(withProof(at(n,"binding",id,"from",from,"kind",kind,"method",method),proof));
    }

    static String json(Object value) {
        if(value instanceof Number || value instanceof Boolean) return value.toString();
        if(value instanceof Map<?,?> m) return m.entrySet().stream()
            .map(k -> json(k.getKey())+":"+json(k.getValue())).collect(Collectors.joining(",","{","}"));
        if(value instanceof Collection<?> c) return c.stream().map(JavaAdapter::json).collect(Collectors.joining(",","[","]"));
        StringBuilder out = new StringBuilder("\"");
        for(char ch : value.toString().toCharArray()) {
            if(ch<32 || ch=='"' || ch=='\\' || Character.isSurrogate(ch)) out.append(String.format("\\u%04x",(int)ch));
            else out.append(ch);
        }
        return out.append('"').toString();
    }
    public static void main(String[] args) throws Exception {
        var files = new ArrayList<JavaFileObject>();
        for(String row : new BufferedReader(new InputStreamReader(System.in,StandardCharsets.UTF_8)).lines().toList()) {
            String[] parts = row.split("\t",-1);
            String body = new String(Base64.getDecoder().decode(parts[1]), StandardCharsets.UTF_8);
            sources.put(parts[0],body);
            files.add(new SimpleJavaFileObject(URI.create("mem:///"+parts[0]),JavaFileObject.Kind.SOURCE) {
                public CharSequence getCharContent(boolean ignored) { return body; }
            });
        }
        var diagnostics = new DiagnosticCollector<JavaFileObject>();
        var opts = List.of("-proc:none","-implicit:none","--class-path","__empty__","--source-path","__empty__");
        task = (JavacTask)ToolProvider.getSystemJavaCompiler().getTask(null,null,diagnostics,opts,null,files);
        trees=Trees.instance(task);
        var units = new TreeMap<String,JavaAdapter>();
        for(var unit : task.parse()) {
            var a = new JavaAdapter(unit);
            units.put(a.file,a);
        }
        task.analyze();
        for(var d : diagnostics.getDiagnostics()) {
            if(d.getKind()!=Diagnostic.Kind.ERROR) continue;
            var a = d.getSource()==null ? units.firstEntry().getValue() : units.get(d.getSource().getName().substring(1));
            problems.add(row(a.site((int)d.getPosition(),(int)d.getEndPosition()),"message",d.getCode()+": "+d.getMessage(Locale.ROOT)));
        }
        for(boolean first : List.of(true,false)) for(var a : units.values()) {
            a.collecting = first;
            a.scan(a.unit,a.file+"#<module>");
            if(!first)a.jdbc.indirect.forEach((ref,from)->{
                if(!proved.contains(ref))a.jdbc.uncertain(ref,from,"indirect method reference");
            });
        }
        pending.forEach((node,diagnostic)->{ if(!proved.contains(node)) problems.add(diagnostic); });
        System.out.println(json(row(new LinkedHashMap<>(),"engine","javac@"+System.getProperty("java.version"),
            "files",units.keySet(),"symbols",symbols,"imports",imports,"exports",exports,"calls",calls,"accesses",accesses,
            "queries",queries,"problems",problems)));
    }
}
