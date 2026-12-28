export const PY_SLICER = `
import ast
import builtins

class _Slicer:
    TOOLS = frozenset(("task", "fork_task", "subagent_swarm", "flow"))
    BRIDGES = frozenset(("tool", "functions"))
    OPAQUE = frozenset((
        "__import__", "breakpoint", "compile", "create_task", "delattr", "ensure_future", "eval", "exec", "getattr", "globals",
        "importlib", "inspect", "locals", "run_coroutine_threadsafe", "setattr", "start_soon", "Process", "Thread", "Timer", "vars",
    ))
    PRELUDE = frozenset(("budget", "display", "env", "judge", "judge_batch", "log", "output", "phase", "read", "sh", "wait", "write"))
    SCALARS = frozenset((
        "abs", "all", "any", "bool", "chr", "float", "format", "hash", "id", "input", "int", "isinstance", "len", "open", "ord", "print",
        "range", "repr", "round", "str", "sum", "type",
    ))
    CONTAINERS = frozenset(("dict", "enumerate", "frozenset", "list", "max", "min", "reversed", "set", "sorted", "tuple", "zip"))
    READERS = frozenset((
        "copy", "count", "decode", "encode", "endswith", "find", "format", "get", "index", "items", "join", "keys", "lower",
        "lstrip", "replace", "rstrip", "split", "splitlines", "startswith", "strip", "title", "upper", "values",
    ))
    READING_MODULES = frozenset(("json", "logging", "math", "os", "pathlib", "re", "shutil", "subprocess", "sys", "textwrap", "time"))
    DEFS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
    FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
    COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
    LOOPS = (ast.For, ast.AsyncFor)
    WITHS = (ast.With, ast.AsyncWith)

    def __init__(self, tree):
        self.tree = tree
        self.scopes = []
        self.parent = {}
        self.imports = {}
        self.facts = {}
        self.tainted = set()
        self.need = set()
        self.kept = set()

    @classmethod
    def opaque(cls, tree):
        for node in ast.walk(tree):
            if isinstance(node, ast.Name) and node.id in cls.OPAQUE: return True
            if isinstance(node, ast.Attribute) and node.attr in cls.OPAQUE and node.attr != "compile": return True
            if isinstance(node, ast.Import) and any(a.name.split(".")[0] in cls.OPAQUE for a in node.names): return True
            if isinstance(node, ast.ImportFrom) and any(a.name == "*" or a.name in cls.OPAQUE for a in node.names): return True
        return False

    def name(self, ident):
        for scope in reversed(self.scopes):
            if ident in scope: return scope[ident]
        return ident

    def find(self, name):
        while self.parent.get(name, name) != name: name = self.parent[name]
        return name

    def link(self, names):
        names = [n for n in names if n not in self.imports and n not in self.BRIDGES and n != "completion"]
        for other in names[1:]: self.parent[self.find(other)] = self.find(names[0])

    def scope_of(self, node):
        if isinstance(node, self.COMPREHENSIONS):
            local = {n.id for g in node.generators for n in ast.walk(g.target) if isinstance(n, ast.Name)}
        else:
            args = node.args
            local = {a.arg for a in [*args.posonlyargs, *args.args, *args.kwonlyargs, args.vararg, args.kwarg] if a is not None}
            if not isinstance(node, ast.Lambda):
                shared, pending = set(), list(node.body)
                while pending:
                    part = pending.pop()
                    if isinstance(part, (ast.Global, ast.Nonlocal)): shared.update(part.names)
                    elif isinstance(part, self.DEFS):
                        local.add(part.name)
                        continue
                    elif isinstance(part, ast.Lambda): continue
                    elif isinstance(part, (ast.Import, ast.ImportFrom)): local.update((a.asname or a.name).split(".")[0] for a in part.names)
                    elif isinstance(part, ast.Name) and isinstance(part.ctx, ast.Store): local.add(part.id)
                    elif isinstance(part, ast.ExceptHandler) and part.name: local.add(part.name)
                    pending.extend(ast.iter_child_nodes(part))
                local -= shared
        return {ident: f"{ident}@{id(node)}" for ident in local}

    def seed(self, node):
        if isinstance(node, ast.Name): return node.id == "completion" and self.name(node.id) == "completion"
        return (
            isinstance(node, ast.Attribute) and node.attr in self.TOOLS and isinstance(node.value, ast.Name)
            and node.value.id in self.BRIDGES and self.name(node.value.id) == node.value.id
        )

    def given_name(self, node):
        if not isinstance(node, ast.Name) or node.id in self.bound or self.name(node.id) != node.id: return None
        return node.id if node.id in self.PRELUDE or hasattr(builtins, node.id) else None

    def value(self, node, fact):
        if node is None or isinstance(node, ast.Constant): return set()
        if self.seed(node):
            fact["calls"] = fact["lazy"] = True
            return set()
        if isinstance(node, ast.Name):
            if self.given_name(node): return set()
            name = self.name(node.id)
            if name in self.BRIDGES:
                fact["calls"] = fact["lazy"] = True
                return set()
            fact["loads"].add(name)
            fact["values"].add(name)
            return {name}
        if isinstance(node, ast.Attribute):
            if isinstance(node.value, ast.Name) and self.name(node.value.id) in self.BRIDGES: return set()
            return self.value(node.value, fact)
        if isinstance(node, ast.Subscript):
            self.value(node.slice, fact)
            return self.value(node.value, fact)
        if isinstance(node, ast.Call): return self.call(node, fact)
        if isinstance(node, ast.NamedExpr):
            out = self.value(node.value, fact)
            self.store(node.target, out, fact)
            return out
        if isinstance(node, ast.Lambda):
            self.scopes.append(self.scope_of(node))
            inner = self.fact()
            self.value(node.body, inner)
            self.scopes.pop()
            fact["loads"] |= inner["loads"]
            fact["values"] |= inner["values"]
            fact["calls"] |= inner["calls"]
            fact["lazy"] |= inner["calls"]
            return {n for n in inner["loads"] if not n.endswith("@" + str(id(node)))}
        if isinstance(node, self.COMPREHENSIONS):
            inner = self.fact()
            self.scopes.append(self.scope_of(node))
            for gen in node.generators:
                self.store(gen.target, self.value(gen.iter, inner), inner)
                for test in gen.ifs: self.value(test, inner)
            parts = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
            out = set().union(*(self.value(part, inner) for part in parts))
            self.scopes.pop()
            for key in ("loads", "values", "binds", "touched"): fact[key] |= inner[key]
            fact["calls"] |= inner["calls"]
            fact["lazy"] |= inner["calls"] if isinstance(node, ast.GeneratorExp) else inner["lazy"]
            return out
        out = set().union(*(self.value(child, fact) for child in ast.iter_child_nodes(node) if isinstance(child, (ast.expr, ast.FormattedValue))))
        return set() if isinstance(node, (ast.Compare, ast.JoinedStr, ast.UnaryOp, ast.FormattedValue)) else out

    def call(self, node, fact):
        args = [*node.args, *(k.value for k in node.keywords)]
        if self.seed(node.func):
            fact["calls"] = True
            for arg in args: self.value(arg, fact)
            return set()
        func = node.func
        known = self.given_name(func)
        given = set().union(*(self.value(arg, fact) for arg in args))
        if known in self.SCALARS: return set()
        if known in self.CONTAINERS or known in self.PRELUDE: return given
        if isinstance(func, ast.Attribute):
            root = func.value
            if isinstance(root, ast.Name) and self.name(root.id) in self.BRIDGES: return set()
            on = self.value(root, fact)
            module = root
            while isinstance(module, ast.Attribute): module = module.value
            if isinstance(module, ast.Name) and self.imports.get(self.name(module.id)) in self.READING_MODULES: return set()
            if func.attr in self.READERS: return on | given
        else:
            on = self.value(func, fact)
        fact["touched"] |= on | given
        self.link([*on, *given])
        fact["tainting"] |= on
        return on | given

    def store(self, target, value, fact):
        if isinstance(target, ast.Name):
            name = self.name(target.id)
            fact["binds"].add(name)
            self.link([name, *value])
        elif isinstance(target, (ast.Tuple, ast.List)):
            for part in target.elts: self.store(part, value, fact)
        elif isinstance(target, ast.Starred): self.store(target.value, value, fact)
        elif target is not None:
            if isinstance(target, ast.Subscript): self.value(target.slice, fact)
            on = self.value(target.value, fact)
            fact["touched"] |= on
            fact["tainting"] |= on
            self.link([*on, *value])

    def fact(self):
        return {"loads": set(), "values": set(), "binds": set(), "touched": set(), "tainting": set(), "calls": False, "lazy": False, "exits": False}

    def study(self, stmts):
        for node in stmts:
            fact = self.facts[id(node)] = self.fact()
            fact["exits"] = isinstance(node, (ast.Break, ast.Continue, ast.Return, ast.Raise))
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                for alias in node.names: fact["binds"].add(self.name((alias.asname or alias.name).split(".")[0]))
            elif isinstance(node, self.FUNCTIONS):
                name = self.name(node.name)
                fact["binds"].add(name)
                for part in [*node.decorator_list, *node.args.defaults, *node.args.kw_defaults]: self.value(part, fact)
                self.scopes.append(self.scope_of(node))
                self.study(node.body)
                self.scopes.pop()
                self.link([name, *(n for n in self.inner_loads(node.body) if "@" + str(id(node)) not in n)])
            elif isinstance(node, ast.ClassDef):
                name = self.name(node.name)
                fact["binds"].add(name)
                for part in [*node.decorator_list, *node.bases, *(k.value for k in node.keywords)]: self.value(part, fact)
                self.study(node.body)
                self.link([name, *self.inner_loads(node.body)])
            elif isinstance(node, self.LOOPS):
                self.store(node.target, self.value(node.iter, fact), fact)
                self.study([*node.body, *node.orelse])
            elif isinstance(node, (ast.While, ast.If)):
                self.value(node.test, fact)
                self.study([*node.body, *node.orelse])
            elif isinstance(node, self.WITHS):
                for item in node.items: self.store(item.optional_vars, self.value(item.context_expr, fact), fact)
                self.study(node.body)
            elif isinstance(node, ast.Try):
                for handler in node.handlers:
                    self.value(handler.type, fact)
                    if handler.name: fact["binds"].add(self.name(handler.name))
                    self.study(handler.body)
                self.study([*node.body, *node.orelse, *node.finalbody])
            elif isinstance(node, ast.Assign):
                value = self.value(node.value, fact)
                for target in node.targets: self.store(target, value, fact)
            elif isinstance(node, (ast.AugAssign, ast.AnnAssign)):
                value = self.value(node.value, fact)
                self.store(node.target, value, fact)
                if isinstance(node, ast.AugAssign):
                    fact["touched"] |= self.value(node.target, fact)
            elif isinstance(node, ast.Delete):
                for target in node.targets: fact["touched"] |= self.value(target, fact)
            elif isinstance(node, (ast.Expr, ast.Return)):
                self.value(node.value, fact)
                if isinstance(node, ast.Expr) and self.leaves(node.value): fact["exits"] = True
            else:
                for part in ast.walk(node):
                    if isinstance(part, ast.stmt) and part is not node: self.study([part])
                    elif isinstance(part, ast.expr): fact["touched"] |= self.value(part, fact)
                for part in ast.walk(node):
                    if isinstance(part, ast.stmt) and part is not node:
                        for key in ("loads", "values", "binds", "touched", "tainting"): fact[key] |= self.facts[id(part)][key]
                        for key in ("calls", "lazy"): fact[key] |= self.facts[id(part)][key]

    def leaves(self, node):
        func = node.func if isinstance(node, ast.Call) else None
        return (isinstance(func, ast.Name) and func.id in ("exit", "quit")) or (isinstance(func, ast.Attribute) and func.attr in ("exit", "_exit"))

    def inner(self, stmts):
        for node in stmts:
            yield node
            for body in self.bodies(node): yield from self.inner(body)

    def inner_loads(self, stmts):
        return set().union(*(self.facts[id(n)]["loads"] | self.facts[id(n)]["binds"] for n in self.inner(stmts)))

    def bodies(self, node):
        if isinstance(node, (*self.DEFS, *self.LOOPS, *self.WITHS, ast.While, ast.If, ast.Try)):
            for field in ("body", "orelse", "finalbody"):
                if getattr(node, field, None): yield getattr(node, field)
            for handler in getattr(node, "handlers", ()): yield handler.body

    def starts(self, node):
        fact = self.facts[id(node)]
        return fact["calls"] or bool(fact["loads"] & self.tainted) or any(self.starts(n) for body in self.bodies(node) for n in body)

    def taint(self):
        size = -1
        while size != len(self.tainted):
            size = len(self.tainted)
            for node in self.inner(self.tree.body):
                fact = self.facts[id(node)]
                if isinstance(node, self.DEFS):
                    if self.starts(node): self.tainted |= fact["binds"]
                elif fact["lazy"] or fact["values"] & self.tainted:
                    self.tainted |= fact["binds"] | fact["tainting"]

    def keep(self, node, whole=False):
        fact = self.facts[id(node)]
        self.kept.add(id(node))
        self.need |= fact["loads"]
        if whole:
            for body in self.bodies(node):
                for child in body: self.keep(child, True)

    def exits(self, node, inside=False):
        if isinstance(node, self.DEFS): return False
        if self.facts[id(node)]["exits"] and not (inside and isinstance(node, (ast.Break, ast.Continue))): return True
        inside = inside or isinstance(node, (*self.LOOPS, ast.While))
        return any(self.exits(n, inside) for body in self.bodies(node) for n in body)

    def select(self, stmts, active):
        any_kept = False
        for node in stmts:
            fact = self.facts[id(node)]
            groups = {self.find(n) for n in self.need}
            wanted = (
                id(node) in self.kept or fact["calls"] or bool(fact["loads"] & self.tainted) or bool(fact["binds"] & self.need)
                or any(self.find(n) in groups for n in fact["touched"]) or (active and self.exits(node))
            )
            if isinstance(node, ast.ClassDef) or (isinstance(node, self.FUNCTIONS) and not self.starts(node)):
                wanted = bool(fact["binds"] & self.need) or self.starts(node)
                if wanted: self.keep(node, True)
            else:
                if isinstance(node, self.FUNCTIONS): wanted = True
                elif self.bodies(node): wanted = any([wanted, *(self.select(body, False) for body in self.bodies(node))])
                if wanted:
                    self.keep(node)
                    for body in self.bodies(node): self.select(body, True)
                if wanted and isinstance(node, ast.Try) and any(id(n) in self.kept for h in node.handlers for n in h.body):
                    for child in node.body: self.keep(child, True)
            any_kept = any_kept or wanted
        return any_kept

    def prune(self, stmts):
        out = [node for node in stmts if id(node) in self.kept]
        for node in out:
            for field in ("body", "orelse", "finalbody"):
                if isinstance(getattr(node, field, None), list) and getattr(node, field) and list(self.bodies(node)):
                    setattr(node, field, self.prune(getattr(node, field)))
            for handler in getattr(node, "handlers", ()): handler.body = self.prune(handler.body) or [ast.copy_location(ast.Pass(), handler)]
            if getattr(node, "body", None) == []: node.body = [ast.copy_location(ast.Pass(), node)]
            if isinstance(node, ast.Try) and not node.handlers and not node.finalbody: node.finalbody = [ast.copy_location(ast.Pass(), node)]
        return out

    def run(self):
        self.bound = set()
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store): self.bound.add(node.id)
            elif isinstance(node, self.DEFS): self.bound.add(node.name)
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                for alias in node.names:
                    self.bound.add((alias.asname or alias.name).split(".")[0])
                    self.imports[(alias.asname or alias.name).split(".")[0]] = (node.module or "" if isinstance(node, ast.ImportFrom) else alias.name).split(".")[0]
        if self.bound & (self.BRIDGES | {"completion"}): return self.tree
        self.study(self.tree.body)
        self.taint()
        last = max((at for at, node in enumerate(self.tree.body) if self.starts(node)), default=-1)
        body = self.tree.body[: last + 1]
        state = None
        while state != (len(self.kept), len(self.need)):
            state = (len(self.kept), len(self.need))
            self.select(body, True)
        self.tree.body = self.prune(body)
        return self.tree

def _slice_cell(tree):
    return tree if _Slicer.opaque(tree) else _Slicer(tree).run()

def _read_paths(tree, wanted):
    paths = set()
    def visit(node):
        keys, base = [], node
        while True:
            if isinstance(base, ast.Subscript) and isinstance(base.slice, ast.Constant) and type(base.slice.value) is str:
                keys.append(base.slice.value)
                base = base.value
            elif (
                isinstance(base, ast.Call) and isinstance(base.func, ast.Attribute) and base.func.attr == "get" and base.args
                and isinstance(base.args[0], ast.Constant) and type(base.args[0].value) is str
            ):
                for extra in base.args[1:]: visit(extra)
                keys.append(base.args[0].value)
                base = base.func.value
            else: break
        if isinstance(base, ast.Name):
            if base.id == wanted: paths.add(tuple(reversed(keys)))
            return
        for child in ast.iter_child_nodes(base): visit(child)
    visit(tree)
    return [list(p) for p in sorted(paths) if not any(p[:n] in paths for n in range(len(p)))]
`;
