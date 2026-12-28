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
    AMBIENT = ("os.chdir", "os.environ", "os.putenv", "sys.modules", "sys.path")
    EFFECTS = frozenset(("display", "log", "phase", "print", "sh", "write"))
    EFFECT_MODULES = frozenset(("logging", "os", "shutil", "subprocess", "time"))
    DEFS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
    LOOPS = (ast.For, ast.AsyncFor)
    COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)

    def __init__(self, tree):
        self.tree = tree
        self.scopes = []
        self.parent = {}
        self.imports = {}
        self.bound = set()
        self.facts = {}
        self.tainted = set()
        self.spread = set()
        self.params = set()
        self.used = set()
        self.hot = set()
        self.started = {}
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
        names = [n for n in names if n not in self.imports]
        for other in names[1:]: self.parent[self.find(other)] = self.find(names[0])

    def scope_of(self, node):
        if isinstance(node, self.COMPREHENSIONS):
            local = {n.id for g in node.generators for n in ast.walk(g.target) if isinstance(n, ast.Name)}
        else:
            args = node.args
            local = {a.arg for a in [*args.posonlyargs, *args.args, *args.kwonlyargs, args.vararg, args.kwarg] if a is not None}
            shared, pending = set(), [] if isinstance(node, ast.Lambda) else list(node.body)
            while pending:
                part = pending.pop()
                if isinstance(part, (ast.Global, ast.Nonlocal)): shared.update(part.names)
                elif isinstance(part, self.DEFS): local.add(part.name)
                elif isinstance(part, (ast.Import, ast.ImportFrom)): local.update((a.asname or a.name).split(".")[0] for a in part.names)
                elif isinstance(part, ast.Name) and isinstance(part.ctx, ast.Store): local.add(part.id)
                elif isinstance(part, ast.ExceptHandler) and part.name: local.add(part.name)
                if not isinstance(part, (*self.DEFS, ast.Lambda)): pending.extend(ast.iter_child_nodes(part))
            local -= shared
        return {ident: f"{ident}@{id(node)}" for ident in local}

    def bridge(self, node):
        return isinstance(node, ast.Name) and node.id in self.BRIDGES and self.name(node.id) == node.id

    def seed(self, node):
        if isinstance(node, ast.Name): return node.id == "completion" and self.name(node.id) == "completion"
        return isinstance(node, ast.Attribute) and node.attr in self.TOOLS and self.bridge(node.value)

    def given_name(self, node):
        if not isinstance(node, ast.Name) or node.id in self.bound or self.name(node.id) != node.id: return None
        return node.id if node.id in self.PRELUDE or hasattr(builtins, node.id) else None

    def dotted(self, node):
        parts = []
        while isinstance(node, (ast.Attribute, ast.Subscript)):
            if isinstance(node, ast.Attribute): parts.append(node.attr)
            node = node.value
        origin = self.imports.get(self.name(node.id)) if isinstance(node, ast.Name) else None
        return "" if origin is None else ".".join([origin, *reversed(parts)])

    def value(self, node, fact):
        if node is None or isinstance(node, ast.Constant) or self.given_name(node): return set()
        if self.seed(node) or self.bridge(node):
            fact["calls"] = fact["lazy"] = True
            return set()
        if isinstance(node, ast.Name):
            name = self.name(node.id)
            fact["loads"].add(name)
            fact["values"].add(name)
            return {name}
        if isinstance(node, ast.Attribute): return set() if self.bridge(node.value) else self.value(node.value, fact)
        if isinstance(node, ast.Subscript):
            self.value(node.slice, fact)
            return self.value(node.value, fact)
        if isinstance(node, ast.Call): return self.call(node, fact)
        if isinstance(node, ast.Await):
            inner = self.fact()
            out = self.value(node.value, inner)
            for key in ("loads", "binds", "touched", "tainting"): fact[key] |= inner[key]
            fact["calls"] |= inner["calls"]
            fact["ambient"] |= inner["ambient"]
            if inner["values"] & self.tainted or inner["lazy"]: fact["passes"] = True
            return out
        if isinstance(node, ast.NamedExpr):
            out = self.value(node.value, fact)
            self.store(node.target, out, fact)
            return out
        if isinstance(node, ast.Lambda):
            out = set().union(*(self.value(part, fact) for part in [*node.args.defaults, *node.args.kw_defaults]))
            self.scopes.append(self.scope_of(node))
            inner = self.fact()
            self.value(node.body, inner)
            self.scopes.pop()
            for key in ("loads", "values"): fact[key] |= inner[key]
            fact["calls"] |= inner["calls"]
            fact["lazy"] |= inner["calls"]
            return out | {n for n in inner["loads"] if not n.endswith("@" + str(id(node)))}
        if isinstance(node, self.COMPREHENSIONS):
            inner = self.fact()
            self.scopes.append(self.scope_of(node))
            for gen in node.generators:
                self.store(gen.target, self.value(gen.iter, inner), inner)
                for test in gen.ifs: self.value(test, inner)
            parts = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
            out = set().union(*(self.value(part, inner) for part in parts))
            self.scopes.pop()
            for key in ("loads", "values", "binds", "touched", "tainting"): fact[key] |= inner[key]
            fact["calls"] |= inner["calls"]
            fact["lazy"] |= inner["calls"] if isinstance(node, ast.GeneratorExp) else inner["lazy"]
            return out
        out = set().union(*(self.value(child, fact) for child in ast.iter_child_nodes(node) if isinstance(child, ast.expr)))
        return set() if isinstance(node, (ast.Compare, ast.JoinedStr, ast.UnaryOp, ast.FormattedValue)) else out

    def call(self, node, fact):
        func = node.func
        given = set().union(*(self.value(arg, fact) for arg in [*node.args, *(k.value for k in node.keywords)]))
        if self.seed(func):
            fact["calls"] = True
            return set()
        known = self.given_name(func)
        if known in self.SCALARS: return set()
        if known in self.CONTAINERS or known in self.PRELUDE: return given
        if isinstance(func, ast.Attribute) and self.bridge(func.value): return set()
        on = self.value(func, fact)
        origin = self.dotted(func)
        if origin.startswith(self.AMBIENT): fact["ambient"] = True
        if origin.split(".")[0] in self.READING_MODULES: return set()
        takes = isinstance(func, ast.Attribute) and func.attr == "get" and not node.args
        if isinstance(func, ast.Attribute) and func.attr in self.READERS and not takes: return on | given
        fact["touched"] |= on | given
        fact["tainting"] |= on | given
        self.link([*on, *given])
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
            if self.dotted(target): fact["ambient"] = True
            on = self.value(target, fact)
            fact["touched"] |= on
            fact["tainting"] |= on
            self.link([*on, *value])

    def fact(self):
        names = {key: set() for key in ("loads", "values", "binds", "touched", "tainting")}
        return {**names, "calls": False, "lazy": False, "passes": False, "ambient": False}

    def parts(self, node):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.stmt, ast.expr)): yield child
            else: yield from self.parts(child)

    def kids(self, node):
        return [part for part in self.parts(node) if isinstance(part, ast.stmt)]

    def study(self, node):
        fact = self.facts[id(node)] = self.fact()
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            fact["binds"] |= {self.name((alias.asname or alias.name).split(".")[0]) for alias in node.names}
        elif isinstance(node, self.DEFS):
            name = self.name(node.name)
            fact["binds"].add(name)
            wraps = set().union(*(self.value(part, fact) for part in node.decorator_list))
            fact["touched"] |= wraps
            fact["tainting"] |= wraps
            for part in self.parts(node):
                if isinstance(part, ast.expr) and part not in node.decorator_list: self.value(part, fact)
            if not isinstance(node, ast.ClassDef):
                self.scopes.append(self.scope_of(node))
                self.params |= {self.name(part.arg) for part in ast.walk(node.args) if isinstance(part, ast.arg)}
            for child in node.body: self.study(child)
            if not isinstance(node, ast.ClassDef): self.scopes.pop()
            inner = set().union(*(self.facts[id(n)][key] for child in node.body for n in self.inner(child) for key in ("loads", "binds")))
            self.link([name, *wraps, *(n for n in inner if not n.endswith("@" + str(id(node))))])
            return
        elif isinstance(node, self.LOOPS): self.store(node.target, self.value(node.iter, fact), fact)
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items: self.store(item.optional_vars, self.value(item.context_expr, fact), fact)
        elif isinstance(node, ast.Assign):
            value = self.value(node.value, fact)
            for target in node.targets: self.store(target, value, fact)
        elif isinstance(node, (ast.AugAssign, ast.AnnAssign)):
            value = self.value(node.value, fact)
            self.store(node.target, value, fact)
            if isinstance(node, ast.AugAssign): fact["touched"] |= self.value(node.target, fact)
            else: self.value(node.annotation, fact)
        else:
            values = set().union(*(self.value(part, fact) for part in self.parts(node) if isinstance(part, ast.expr)))
            if isinstance(node, ast.Delete): fact["touched"] |= values
            for part in ast.walk(node):
                caught = part.name if isinstance(part, (ast.ExceptHandler, *self.PATTERNS)) else getattr(part, "rest", None)
                if caught:
                    fact["binds"].add(self.name(caught))
                    self.link([self.name(caught), *values])
        if any(isinstance(n, (ast.Yield, ast.YieldFrom)) for p in self.parts(node) if isinstance(p, ast.expr) for n in ast.walk(p)):
            fact["ambient"] = True
        for child in self.kids(node): self.study(child)

    PATTERNS = tuple(getattr(ast, kind) for kind in ("MatchAs", "MatchStar") if hasattr(ast, kind))

    def inner(self, node):
        yield node
        for child in self.kids(node): yield from self.inner(child)

    def everything(self):
        return [node for top in self.tree.body for node in self.inner(top)]

    def starts(self, node):
        if id(node) not in self.started:
            fact = self.facts[id(node)]
            own = fact["calls"] or fact["loads"] & self.tainted or any(self.find(n) in self.hot for n in fact["loads"])
            self.started[id(node)] = not self.idle(node) and (bool(own) or any(self.starts(child) for child in self.kids(node)))
        return self.started[id(node)]

    def taint(self):
        size = -1
        while size != len(self.tainted) + len(self.spread):
            size = len(self.tainted) + len(self.spread)
            self.hot = {self.find(n) for n in self.spread}
            self.started = {}
            for node in self.everything():
                fact = self.facts[id(node)]
                if isinstance(node, self.DEFS): starts = holds = self.starts(node)
                else:
                    starts = fact["lazy"] or bool(fact["values"] & self.tainted)
                    holds = starts or fact["passes"]
                if starts: self.tainted |= fact["binds"]
                if holds: self.spread |= fact["tainting"]

    def retried(self, node):
        return node.body if getattr(node, "handlers", None) else []

    def raising(self):
        nodes = self.everything()
        tried = [part for node in nodes if self.starts(node) for part in self.retried(node)]
        names = set().union(*(self.facts[id(n)]["loads"] for part in tried for n in self.inner(part)))
        found, size = set(), -1
        while size != len(found):
            size = len(found)
            groups = {self.find(n) for n in names}
            for node in nodes:
                if not isinstance(node, self.DEFS) or id(node) in found: continue
                binds = self.facts[id(node)]["binds"]
                if not (any(self.find(n) in groups for n in binds) if isinstance(node, ast.ClassDef) else binds & names): continue
                found.add(id(node))
                names |= set().union(*(self.facts[id(n)]["loads"] for n in self.inner(node)))
        return found

    def effect(self, node):
        node = node.value if isinstance(node, ast.Await) else node
        if not isinstance(node, ast.Call) or self.seed(node.func): return False
        func = node.func
        if self.given_name(func) in self.EFFECTS or (isinstance(func, ast.Attribute) and self.bridge(func.value)): return True
        if self.dotted(func).split(".")[0] in self.EFFECT_MODULES: return True
        made = func.value if isinstance(func, ast.Attribute) and func.attr in ("write", "write_bytes", "write_text") else None
        return isinstance(made, ast.Call) and (self.given_name(made.func) == "open" or self.dotted(made.func) == "pathlib.Path")

    def idle(self, node):
        fact = self.facts[id(node)]
        if fact["calls"] or fact["touched"] or fact["ambient"]: return False
        if isinstance(node, ast.Assign): return self.effect(node.value) and not fact["binds"] & self.used
        return isinstance(node, ast.Expr) and not fact["binds"] and self.effect(node.value)

    def leaves(self, node, looping=False):
        if isinstance(node, self.DEFS): return False
        if isinstance(node, (ast.Raise, ast.Return, ast.Global, ast.Nonlocal)): return True
        if isinstance(node, (ast.Break, ast.Continue)): return not looping
        looping = looping or isinstance(node, (*self.LOOPS, ast.While))
        func = node.value.func if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call) else None
        if self.given_name(func) in ("exit", "quit") or self.dotted(func) in ("sys.exit", "os._exit"): return True
        return any(self.leaves(child, looping) for child in self.kids(node))

    def wanted(self, node, need, groups):
        nodes = [node] if isinstance(node, self.DEFS) else [n for n in self.inner(node) if not self.idle(n)]
        for fact in (self.facts[id(n)] for n in nodes):
            if fact["ambient"] or fact["binds"] & need or any(self.find(n) in groups for n in fact["touched"]): return True
        return self.starts(node) or self.leaves(node)

    def needs(self, node):
        if id(node) not in self.kept: return set()
        fact = self.facts[id(node)]
        inner = set().union(*(self.needs(child) for child in self.kids(node)))
        return fact["loads"] | (inner - fact["binds"] if isinstance(node, self.LOOPS) else inner)

    def whole(self, node):
        self.kept |= {id(n) for n in self.inner(node) if not self.idle(n)}

    def choose(self, nodes, outer, force=False):
        need = outer.union(*(self.needs(node) for node in nodes))
        groups = {self.find(n) for n in need | self.params}
        for node in nodes:
            if self.idle(node): continue
            if id(node) not in self.kept and not force and not self.wanted(node, need, groups): continue
            self.kept.add(id(node))
            if isinstance(node, self.DEFS) and (id(node) in self.risky or not self.starts(node)):
                self.whole(node)
                continue
            for part in self.retried(node): self.whole(part)
            self.choose(self.kids(node), need, isinstance(node, ast.ClassDef))

    def prune(self, root):
        for node in list(ast.walk(root)):
            for field, held in ast.iter_fields(node):
                if not isinstance(held, list) or not any(isinstance(part, ast.stmt) for part in held): continue
                left = [part for part in held if id(part) in self.kept]
                held[:] = left or [ast.copy_location(ast.Pass(), held[0])]

    def run(self):
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store): self.bound.add(node.id)
            elif isinstance(node, self.DEFS): self.bound.add(node.name)
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                for alias in node.names:
                    short = (alias.asname or alias.name).split(".")[0]
                    self.bound.add(short)
                    whole = alias.name if alias.asname else short
                    self.imports[short] = f"{node.module or ''}.{alias.name}" if isinstance(node, ast.ImportFrom) else whole
        if self.bound & (self.BRIDGES | {"completion"}): return self.tree
        for node in self.tree.body: self.study(node)
        self.used = set().union(*(self.facts[id(node)]["loads"] for node in self.everything()))
        self.taint()
        self.risky = self.raising()
        body = self.tree.body
        body = body[: max((at for at, node in enumerate(body) if self.starts(node)), default=-1) + 1]
        size = -1
        while size != len(self.kept):
            size = len(self.kept)
            self.choose(body, set())
        self.tree.body = [node for node in body if id(node) in self.kept]
        for node in self.tree.body: self.prune(node)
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
