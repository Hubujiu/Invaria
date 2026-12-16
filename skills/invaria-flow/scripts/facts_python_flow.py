"""Build statement control flow. Edges carry decisions, including loop and early exits."""
from __future__ import annotations

import ast
from dataclasses import dataclass

from facts_python_outcomes import contract, dispatches


@dataclass(frozen=True, slots=True)
class Port:
    source: str
    kind: str = "next"
    condition: str = ""
    candidate: bool = False


@dataclass(slots=True)
class Cursor:
    ports: list[Port]
    guards: tuple = ()


@dataclass(slots=True)
class Stop:
    kind: str
    port: Port
    exception: str = ""


def negate(condition):
    return f"not ({condition})"


def merge(arms, guards):
    live = [arm for arm in arms if arm]
    if len(live) < 2:
        return live[0] if live else None
    return Cursor([p for arm in live for p in arm.ports], guards)


def describe(row, guards):
    if guards:
        # The graph retains every edge. Bound repeated summaries for long chains of
        # early exits (in particular test suites with hundreds of assertions).
        summary = " and ".join(f"({s})" if " or " in s else s for s in guards[-8:])
        if len(guards) > 8 or len(summary) > 640:
            summary = "… " + summary[-640:]
            row["conditionTruncated"] = True
        row["condition"] = summary
    return row


def wildcard(pattern):
    if isinstance(pattern, ast.MatchAs):
        return not pattern.pattern or wildcard(pattern.pattern)
    return isinstance(pattern, ast.MatchOr) and any(wildcard(p) for p in pattern.patterns)


class Flow(ast.NodeVisitor):
    def __init__(self, scope, fn, record):
        self.scope, self.fn, self.record = scope, fn, record
        self.expr = scope.src.expr
        self.nodes, self.edges, self.stops = [], [], []
        self.syntax, self.calls, self.values = {}, {}, []
        self.limits, self.shadowed = set(), set()
        self.try_stack = []
        self.generator = False

    def analyze(self, node):
        end = self.block(node.body, Cursor([]))
        if end:
            self.step(node, end, "implicit", "return None", line=node.end_lineno)
            self.outcome(node.end_lineno, None, "implicit")
        self.fn["cfg"] = dict(entry=self.nodes[0]["id"], nodes=self.nodes, edges=self.edges,
                              limitations=sorted(self.limits))
        return (contract(node, self.values, self.generator, self.limits),
                dispatches(self.fn, self.syntax, self.calls))

    def link(self, port, dest, back=False):
        edge = {"from": port.source, "to": dest, "kind": port.kind}
        if port.condition:
            edge["condition"] = port.condition
        if port.candidate:
            edge["confidence"] = "candidate"
        if back:
            edge["back"] = True
            if port.kind == "next":
                edge["kind"] = "loop"
        self.edges.append(edge)

    def step(self, stmt, current, kind, text, line=None, end=None):
        self.here = "s" + str(len(self.nodes) + 1)
        self.guards = current.guards
        first = line or stmt.lineno
        self.nodes.append(dict(id=self.here, line=first, end=end or first, kind=kind, text=text))
        self.syntax[self.here] = stmt
        for port in current.ports:
            self.link(port, self.here)
        return self.here

    def branch(self, node, kind, condition, **fields):
        if self.guards:
            fields["guard"] = describe({}, self.guards)["condition"]
        self.fn["branches"].append(dict(node=self.here, kind=kind, line=node.lineno,
                                        condition=condition, **fields))

    def arm(self, source, take, condition, guards, inverse=None):
        label = condition if take else inverse or negate(condition)
        return Cursor([Port(source, "true" if take else "false", label)], (*guards, label))

    def outcome(self, line, node, kind, **attrs):
        value = self.expr(node) or "None"
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            value = node.value.encode("utf-8", "backslashreplace").decode()
        row = describe(dict(node=self.here, line=line, value=value, kind=kind, **attrs), self.guards)
        self.fn["returns"].append(row)
        if kind != "raise":
            self.values.append((row, node))

    def returned(self, stmt, value, state):
        if isinstance(value, ast.IfExp):
            test = self.expr(value.test)
            head = self.step(value, state, "ternary", test, end=value.test.end_lineno)
            self.branch(value.test, "ternary", test)
            self.visit(value.test)
            for yes, expr in [(True, value.body), (False, value.orelse)]:
                self.returned(expr, expr, self.arm(head, yes, test, state.guards))
            return
        text = "return" + (" " + self.expr(value) if value else "")
        self.step(stmt, state, "return", text, end=stmt.end_lineno)
        if value:
            self.visit(value)
        self.outcome(stmt.lineno, value, "return")
        self.stops.append(Stop("return", Port(self.here)))

    def block(self, body, state):
        for stmt in body:
            if not state:
                break
            state = self.statement(stmt, state)
        return state

    def statement(self, stmt, state):
        guards = state.guards
        if isinstance(stmt, ast.If):
            cond = self.expr(stmt.test)
            head = self.step(stmt, state, "if", cond, end=stmt.test.end_lineno)
            self.branch(stmt, "if", cond)
            self.visit(stmt.test)
            known = bool(stmt.test.value) if isinstance(stmt.test, ast.Constant) else None
            arms = [self.block(body, self.arm(head, yes, cond, guards))
                    for yes, body in [(True, stmt.body), (False, stmt.orelse)]
                    if known is None or yes == known]
            return merge(arms, guards)
        if isinstance(stmt, ast.Match):
            return self.match(stmt, state)
        if isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
            return self.loop(stmt, state)
        if isinstance(stmt, (ast.Try, ast.TryStar)):
            return self.protected(stmt, state)
        if isinstance(stmt, (ast.With, ast.AsyncWith)):
            self.limits.add("with 显示作用域入口，退出时的清理和异常抑制取决于上下文管理器。")
            text = ", ".join(self.expr(item.context_expr) for item in stmt.items)
            head = self.step(stmt, state, "with", "with " + text, end=stmt.items[-1].context_expr.end_lineno)
            for item in stmt.items:
                self.visit(item.context_expr)
            return self.block(stmt.body, Cursor([Port(head)], guards))
        if isinstance(stmt, ast.Return):
            return self.returned(stmt, stmt.value, state)
        if isinstance(stmt, ast.Raise):
            head = self.step(stmt, state, "raise", self.expr(stmt), end=stmt.end_lineno)
            self.generic_visit(stmt)
            exception = self.expr(stmt.exc.func if isinstance(stmt.exc, ast.Call) else stmt.exc)
            self.outcome(stmt.lineno, stmt.exc, "raise", exception=exception or "re-raise")
            if not stmt.exc:
                self.fn["returns"][-1]["value"] = "re-raise"
            self.stops.append(Stop("raise", Port(head), exception))
            return None
        if isinstance(stmt, (ast.Break, ast.Continue)):
            kind = "break" if isinstance(stmt, ast.Break) else "continue"
            head = self.step(stmt, state, kind, kind)
            self.stops.append(Stop(kind, Port(head, kind)))
            return None
        if isinstance(stmt, ast.Assert):
            cond = self.expr(stmt.test)
            head = self.step(stmt, state, "assert", self.expr(stmt), end=stmt.end_lineno)
            self.assertion(stmt)
            self.branch(stmt, "assert", cond)
            self.visit(stmt.test)
            self.step(stmt, self.arm(head, False, cond, guards), "raise", "raise AssertionError")
            if stmt.msg:
                self.visit(stmt.msg)
            self.fn["returns"].append(describe(dict(node=self.here, line=stmt.lineno, value="AssertionError",
                                                  kind="raise", confidence="candidate"), self.guards))
            self.stops.append(Stop("raise", Port(self.here), "AssertionError"))
            self.limits.add("assert 按启用断言的执行模式展开。")
            return self.arm(head, True, cond, guards)
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            prefix = "class " if isinstance(stmt, ast.ClassDef) else "def "
            self.step(stmt, state, "definition", prefix + stmt.name)
            for item in stmt.decorator_list:
                self.visit(item)
            if not isinstance(stmt, ast.ClassDef):
                for expr in [*stmt.args.defaults, *stmt.args.kw_defaults]:
                    if expr:
                        self.visit(expr)
        else:
            self.step(stmt, state, "statement", self.expr(stmt), end=stmt.end_lineno)
            if isinstance(stmt, (ast.Assign, ast.AnnAssign, ast.AugAssign)) and stmt.value is not None:
                row = describe(self.nodes[-1], guards)
                row["assignment"] = True
                if self.try_stack:
                    row["scope"] = f"try L{self.try_stack[-1]} 内"
            self.visit(stmt)
        return Cursor([Port(self.here)], guards)

    def match(self, stmt, state):
        subject = self.expr(stmt.subject)
        head = self.step(stmt, state, "match", subject, end=stmt.subject.end_lineno)
        labels = [self.expr(c.pattern) + (" if " + self.expr(c.guard) if c.guard else "") for c in stmt.cases]
        self.branch(stmt, "match", subject, cases=labels,
                    default=any(not c.guard and wildcard(c.pattern) for c in stmt.cases))
        self.visit(stmt.subject)
        unmatched = Cursor([Port(head)], state.guards)
        arms = []
        for case, label in zip(stmt.cases, labels):
            cond = f"{subject} 匹配 {label}"
            test = self.step(case.pattern, unmatched, "case", "case " + label,
                             end=(case.guard or case.pattern).end_lineno)
            if case.guard:
                self.guards += (subject + " 匹配 " + self.expr(case.pattern),)
                self.visit(case.guard)
            arms.append(self.block(case.body, self.arm(test, True, cond, unmatched.guards)))
            if not case.guard and wildcard(case.pattern):
                unmatched = None
                break
            unmatched = self.arm(test, False, cond, unmatched.guards)
        return merge([*arms, unmatched], state.guards)

    def loop(self, stmt, state):
        is_while = isinstance(stmt, ast.While)
        test = stmt.test if is_while else stmt.iter
        kind = "while" if is_while else "for"
        cond = self.expr(test) if is_while else self.expr(stmt.target) + " in " + self.expr(test)
        head = self.step(stmt, state, kind, cond, end=test.end_lineno)
        self.branch(stmt, kind, cond)
        self.visit(test)
        known = bool(test.value) if is_while and isinstance(test, ast.Constant) else None
        outer, self.stops = self.stops, []
        if known is not False:
            again = self.block(stmt.body, self.arm(head, True, cond, state.guards))
            if again:
                for port in again.ports:
                    self.link(port, head, back=True)
        breaks = []
        for stop in self.stops:
            if stop.kind == "break":
                breaks.append(stop.port)
            elif stop.kind == "continue":
                self.link(stop.port, head, back=True)
            else:
                outer.append(stop)
        self.stops = outer
        done = None
        if known is not True:
            done = self.block(stmt.orelse, self.arm(head, False, cond, state.guards,
                                                    None if is_while else "迭代结束"))
        return merge([done, Cursor(breaks, state.guards) if breaks else None], state.guards)

    def protected(self, stmt, state):
        """Exception edges are possibilities. Never infer the exception set of a dependency."""
        self.limits.add("异常边是候选，隐式异常汇总在 try 入口，异常子类与运行时传播需核实。")
        head = self.step(stmt, state, "try", "try")
        outer, self.stops = self.stops, []
        self.try_stack.append(stmt.lineno)
        body = self.block(stmt.body, Cursor([Port(head)], state.guards))
        self.try_stack.pop()
        raised = [stop for stop in self.stops if stop.kind == "raise"]
        self.stops = [stop for stop in self.stops if stop.kind != "raise"]
        arms = [self.block(stmt.orelse, body)]
        for handler in stmt.handlers:
            name = self.expr(handler.type) or "BaseException"
            label = "except " + name
            ports = [Port(head, "except", label, True)]
            ports.extend(Port(stop.port.source, "except", label, True) for stop in raised)
            raised = [stop for stop in raised if name not in ("BaseException", stop.exception)]
            catch = self.step(handler, Cursor(ports, state.guards), "except", label)
            self.branch(handler, "except", name)
            arms.append(self.block(handler.body, Cursor([Port(catch)], (*state.guards, label))))
        self.stops.extend(raised)
        normal = merge(arms, state.guards)
        stops, self.stops = self.stops, outer
        if not stmt.finalbody:
            self.stops.extend(stops)
            return normal

        self.limits.add("finally 合流后恢复的退出路径是候选，清理代码也可能覆盖此前的返回或异常。")
        ports = [Port(stop.port.source, "finally", stop.kind, True) for stop in stops]
        ports.extend(normal.ports if normal else [])
        ports.append(Port(head, "finally", "未捕获异常", True))
        final = self.block(stmt.finalbody, Cursor(ports, state.guards))
        if not final:
            return None
        # Use a separate resumption for each exit kind, without duplicating the finally body.
        for kind, exception in sorted({(stop.kind, stop.exception) for stop in stops}):
            resume = Cursor([Port(p.source, "resume", kind, True) for p in final.ports], state.guards)
            end = self.step(stmt.finalbody[-1], resume, "resume", "恢复 " + kind, line=stmt.end_lineno)
            self.stops.append(Stop(kind, Port(end, kind, candidate=True), exception))
        if normal:
            return Cursor([Port(p.source, "next", "正常完成", True) for p in final.ports], state.guards)
        return None

    def assertion(self, node):
        self.fn["assertions"].append(dict(line=node.lineno, end=node.end_lineno, text=self.expr(node)))

    def visit_Call(self, node):
        self.generic_visit(node)
        name = self.expr(node.func)
        if isinstance(node.func, ast.Attribute) and node.func.attr.startswith("assert"):
            if isinstance(node.func.value, ast.Name) and node.func.value.id in ("self", "cls"):
                self.assertion(node)
        row = describe(dict(node=self.here, name=name, line=node.lineno, end=node.end_lineno), self.guards)
        self.calls[node] = row
        self.fn["calls"].append(row)
        self.record(self.scope, node, row, self.shadowed)

    def visit_IfExp(self, node):
        self.limits.add("语句内部的条件表达式保留分支与调用条件，未拆分为独立语句。")
        cond = self.expr(node.test)
        self.branch(node, "ternary", cond, cases=[self.expr(node.body), self.expr(node.orelse)])
        self.visit(node.test)
        guards = self.guards
        for value, label in [(node.body, cond), (node.orelse, negate(cond))]:
            self.guards = (*guards, label)
            self.visit(value)
        self.guards = guards

    def visit_BoolOp(self, node):
        guards = self.guards
        for value in node.values:
            self.visit(value)
            text = self.expr(value)
            self.guards += (text if isinstance(node.op, ast.And) else negate(text),)
        self.guards = guards

    def visit_Lambda(self, node):
        self.limits.add("延迟执行的 lambda 函数体未计入当前调用。")

    def visit_GeneratorExp(self, node):
        self.visit(node.generators[0].iter)
        self.limits.add("生成器表达式只追踪立即求值的最外层迭代对象。")

    def visit_Yield(self, node):
        self.generator = True
        self.limits.add("生成器的暂停与恢复未展开。")
        self.generic_visit(node)

    visit_YieldFrom = visit_Yield

    def visit_ListComp(self, node):
        guards, shadowed = self.guards, self.shadowed.copy()
        for gen in node.generators:
            self.visit(gen.iter)
            self.shadowed.update(n.id for n in ast.walk(gen.target) if isinstance(n, ast.Name))
            self.guards += (self.expr(gen.target) + " in " + self.expr(gen.iter),)
            for cond in gen.ifs:
                self.visit(cond)
                self.guards += (self.expr(cond),)
        if isinstance(node, ast.DictComp):
            self.visit(node.key)
            self.visit(node.value)
        else:
            self.visit(node.elt)
        self.guards, self.shadowed = guards, shadowed

    visit_DictComp = visit_SetComp = visit_ListComp
