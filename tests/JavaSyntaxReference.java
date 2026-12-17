// Optional JDK 21 reference for java-reference.acceptance.mjs. Only parse the
// Git-verified source bytes on stdin. Do not attribute, compile or load them.
import com.sun.source.tree.*;
import com.sun.source.util.*;
import com.sun.tools.javac.tree.JCTree;
import java.io.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.*;
import javax.tools.*;

class JavaSyntaxReference extends TreeScanner<Void, JavaSyntaxReference.Scope> {
    record Scope(String owner, String member) {}
    private final CompilationUnitTree unit;
    private final SourcePositions positions;
    private final String file;

    JavaSyntaxReference(CompilationUnitTree unit, SourcePositions positions) {
        this.unit = unit;
        this.positions = positions;
        this.file = unit.getSourceFile().toUri().getPath().substring(1);
    }

    private long line(long offset) {
        if (offset < 0) throw new IllegalArgumentException("Missing position in " + file);
        return unit.getLineMap().getLineNumber(offset);
    }
    private long first(Tree tree) { return line(positions.getStartPosition(unit, tree)); }
    private long last(Tree tree) { return line(positions.getEndPosition(unit, tree) - 1); }
    private static String row(Object... fields) {
        var result = new StringJoiner("\t");
        for (Object field : fields) result.add(field.toString());
        return result.toString();
    }

    @Override public Void visitClass(ClassTree tree, Scope scope) {
        // Local/anonymous types and field initializers have no enclosing direct call here.
        if (scope.member != null || tree.getSimpleName().isEmpty()) return null;
        String name = (scope.owner.isEmpty() ? "" : scope.owner + ".") + tree.getSimpleName();
        System.out.println(row(file, "types", name, tree.getKind(), first(tree), last(tree)));
        for (Tree member : tree.getMembers()) {
            if (member instanceof MethodTree || member instanceof ClassTree) scan(member, new Scope(name, null));
        }
        return null;
    }

    @Override public Void visitMethod(MethodTree tree, Scope scope) {
        boolean ctor = tree.getReturnType() == null;
        String name = ctor ? scope.owner.substring(scope.owner.lastIndexOf('.') + 1) : tree.getName().toString();
        String member = row(scope.owner, ctor ? "constructor" : "method", name,
            tree.getParameters().size(), line(((JCTree) tree).getPreferredPosition()));
        System.out.println(row(file, "declarations", member, first(tree),
            tree.getBody() == null ? 0 : first(tree.getBody()), last(tree)));
        return scan(tree.getBody(), new Scope(scope.owner, member));
    }

    @Override public Void visitLambdaExpression(LambdaExpressionTree tree, Scope scope) { return null; }

    private void call(Scope scope, String kind, Tree selector, int arity, Tree expression) {
        while (selector instanceof ParameterizedTypeTree p) selector = p.getType();
        while (selector instanceof AnnotatedTypeTree a) selector = a.getUnderlyingType();
        var name = selector instanceof MemberSelectTree s ? s.getIdentifier() : ((IdentifierTree) selector).getName();
        // In a chain the selected identifier can be many lines after the receiver.
        System.out.println(row(file, "typedCalls", scope.member, kind, name, arity, last(selector), last(expression)));
    }

    @Override public Void visitMethodInvocation(MethodInvocationTree tree, Scope scope) {
        call(scope, "method", tree.getMethodSelect(), tree.getArguments().size(), tree);
        return super.visitMethodInvocation(tree, scope);
    }

    @Override public Void visitNewClass(NewClassTree tree, Scope scope) {
        call(scope, "constructor", tree.getIdentifier(), tree.getArguments().size(), tree);
        return super.visitNewClass(tree, scope);
    }

    public static void main(String[] args) throws Exception {
        if (Runtime.version().feature() != 21) throw new IllegalStateException("Requires JDK 21");
        var compiler = ToolProvider.getSystemJavaCompiler();
        var errors = new DiagnosticCollector<JavaFileObject>();
        var files = new ArrayList<JavaFileObject>();
        var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        for (String record; (record = input.readLine()) != null;) {
            var parts = record.split("\t", 2);
            var uri = new URI("mem", null, "/" + parts[0], null);
            var text = new String(Base64.getDecoder().decode(parts[1]), StandardCharsets.UTF_8);
            files.add(new SimpleJavaFileObject(uri, JavaFileObject.Kind.SOURCE) {
                @Override public CharSequence getCharContent(boolean ignore) { return text; }
            });
        }
        try (var manager = compiler.getStandardFileManager(errors, Locale.ROOT, StandardCharsets.UTF_8)) {
            var flags = List.of("-proc:none", "-classpath", "empty", "-sourcepath", "empty", "--module-path", "empty");
            var task = (JavacTask) compiler.getTask(null, manager, errors, flags, null, files);
            var units = task.parse();
            if (!errors.getDiagnostics().isEmpty()) throw new IllegalArgumentException(errors.getDiagnostics().toString());
            var positions = Trees.instance(task).getSourcePositions();
            for (var unit : units) {
                new JavaSyntaxReference(unit, positions).scan(unit.getTypeDecls(), new Scope("", null));
            }
        }
    }
}
