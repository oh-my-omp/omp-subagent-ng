import { parse } from "@babel/parser";
import type { Node, Statement } from "@babel/types";

export type KeyPaths = string[][];

export const WHOLE: KeyPaths = [[]];

export type JsSlice = { readonly code: string; readonly pathsOf: (ident: string) => KeyPaths };

type Names = Set<string>;

type FunctionBody = { readonly id: string; readonly body: readonly Statement[] };

type Fact = {
	readonly loads: Names;
	readonly values: Names;
	readonly binds: Names;
	readonly touched: Names;
	readonly tainting: Names;
	readonly awaited: Names;
	readonly functions: FunctionBody[];
	calls: boolean;
	lazy: boolean;
	passes: boolean;
	ambient: boolean;
	exits: "jump" | "leave" | undefined;
	changesArguments: boolean;
};

const TOOLS = new Set(["task", "fork_task", "subagent_swarm", "flow"]);
const BRIDGES = new Set(["tool", "functions"]);
const OPAQUE = new Set(["eval", "Function", "Proxy", "Reflect", "queueMicrotask", "setImmediate", "setInterval", "setTimeout", "nextTick"]);
const PURE = new Set([
	...[
		"Array",
		"BigInt",
		"Boolean",
		"Buffer",
		"Bun",
		"Date",
		"Error",
		"Infinity",
		"JSON",
		"Map",
		"Math",
		"NaN",
		"Number",
		"Object",
		"Promise",
	],
	...[
		"RangeError",
		"RegExp",
		"Set",
		"String",
		"TypeError",
		"URL",
		"console",
		"crypto",
		"fs",
		"parseFloat",
		"parseInt",
		"path",
		"performance",
	],
	...["fetch", "process", "require", "structuredClone", "undefined"],
	...["budget", "display", "env", "judge", "judgeBatch", "log", "output", "phase", "print", "read", "sh", "wait", "write"],
]);
const EFFECTS = new Set(["display", "fetch", "log", "phase", "print", "sh", "write"]);
const EFFECT_OBJECTS = new Set(["Bun", "console", "fs"]);
const OBJECT_WRITERS = new Set(["assign", "defineProperties", "defineProperty", "setPrototypeOf"]);
const ITERATORS = new Set(["every", "filter", "find", "findIndex", "findLast", "flatMap", "forEach", "map", "reduce", "some", "toSorted"]);
const READERS = new Set([
	...[
		"at",
		"charAt",
		"concat",
		"endsWith",
		"entries",
		"flat",
		"get",
		"has",
		"includes",
		"indexOf",
		"join",
		"keys",
		"match",
		"matchAll",
		"padEnd",
	],
	...[
		"padStart",
		"repeat",
		"replace",
		"replaceAll",
		"slice",
		"split",
		"startsWith",
		"substring",
		"test",
		"toFixed",
		"toLowerCase",
		"toString",
	],
	...["toUpperCase", "trim", "trimEnd", "trimStart", "values"],
]);
const SKIPPED_KEYS = new Set([
	...[
		"loc",
		"extra",
		"range",
		"leadingComments",
		"trailingComments",
		"innerComments",
		"typeAnnotation",
		"typeParameters",
		"typeArguments",
		"returnType",
	],
	...["superTypeParameters", "implements", "predicate"],
]);

const isNode = (value: unknown): value is Node =>
	typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

function childrenOf(node: Node): Node[] {
	return Object.entries(node)
		.filter(([key]) => !SKIPPED_KEYS.has(key))
		.flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
		.filter(isNode);
}

function* nodesIn(node: Node): Generator<Node> {
	yield node;
	for (const child of childrenOf(node)) yield* nodesIn(child);
}

const isFunction = (node: Node): node is Extract<Node, { params: unknown; body: unknown }> =>
	["ArrowFunctionExpression", "ClassMethod", "ClassPrivateMethod", "FunctionDeclaration", "FunctionExpression", "ObjectMethod"].includes(
		node.type,
	);

const isStatement = (node: Node): node is Statement => /(?:Statement|Declaration)$/.test(node.type);

function propertyOf(node: Node): string | undefined {
	if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return undefined;
	if (!node.computed && node.property.type === "Identifier") return node.property.name;
	return node.computed && node.property.type === "StringLiteral" ? node.property.value : undefined;
}

function globalName(node: Node): string | undefined {
	if (node.type === "Identifier") return node.name;
	const property = propertyOf(node);
	const base = "object" in node ? node.object : undefined;
	return property !== undefined && isNode(base) && base.type === "Identifier" && base.name === "globalThis" ? property : undefined;
}

function patternNames(node: Node | null | undefined): string[] {
	switch (node?.type) {
		case "Identifier":
			return [node.name];
		case "ObjectPattern":
			return node.properties.flatMap((part) => patternNames(part.type === "RestElement" ? part.argument : part.value));
		case "ArrayPattern":
			return node.elements.flatMap(patternNames);
		case "AssignmentPattern":
			return patternNames(node.left);
		case "RestElement":
			return patternNames(node.argument);
		case "TSParameterProperty":
			return patternNames(node.parameter);
		default:
			return [];
	}
}

function declaredBy(node: Node): string[] {
	if (node.type === "VariableDeclaration") return node.declarations.flatMap((part) => patternNames(part.id));
	if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") return patternNames(node.id);
	if (node.type === "ImportDeclaration") return node.specifiers.map((part) => part.local.name);
	return node.type === "CatchClause" ? patternNames(node.param) : [];
}

function declaredInside(node: Node): string[] {
	return childrenOf(node).flatMap((child) => [...declaredBy(child), ...(isFunction(child) ? [] : declaredInside(child))]);
}

const newFact = (): Fact => ({
	loads: new Set(),
	values: new Set(),
	binds: new Set(),
	touched: new Set(),
	tainting: new Set(),
	awaited: new Set(),
	functions: [],
	calls: false,
	lazy: false,
	passes: false,
	ambient: false,
	exits: undefined,
	changesArguments: false,
});

const add = (into: Names, names: Iterable<string>): void => {
	for (const name of names) into.add(name);
};

const meets = (left: Names, right: Names): boolean => !left.isDisjointFrom(right);

function kidsOf(node: Node): Statement[] {
	const head =
		node.type === "ForStatement" ? node.init : node.type === "ForInStatement" || node.type === "ForOfStatement" ? node.left : null;
	return childrenOf(node).flatMap((child) => {
		if (child === head || isFunction(child)) return [];
		return child.type === "BlockStatement" || !isStatement(child) ? kidsOf(child) : [child];
	});
}

function* insideOf(body: readonly Statement[]): Generator<Statement> {
	for (const node of body) {
		yield node;
		yield* insideOf(kidsOf(node));
	}
}

function rootOf(node: Node): Node {
	return "object" in node && isNode(node.object) ? rootOf(node.object) : node;
}

const scopeNumber = (name: string): number => Number(name.split("@")[1] ?? 0);

class Slicer {
	readonly #scopes: ReadonlyMap<string, string>[] = [];
	readonly #parent = new Map<string, string>();
	readonly #facts = new Map<Node, Fact>();
	readonly #tainted: Names = new Set();
	readonly #need: Names = new Set();
	readonly #kept = new Set<Node>();
	readonly #spread: Names = new Set();
	readonly #forced: Names = new Set(["this"]);
	readonly #started = new Map<Node, boolean>();
	#hot: Names = new Set();
	#used: Names = new Set();
	#risky: ReadonlySet<Node> = new Set();
	readonly #bound: ReadonlySet<string>;
	#nextScope = 0;

	constructor(bound: ReadonlySet<string>) {
		this.#bound = bound;
	}

	#name(ident: string): string {
		return this.#scopes.findLast((scope) => scope.has(ident))?.get(ident) ?? ident;
	}

	#find(name: string): string {
		let at = name;
		for (let up = this.#parent.get(at); up !== undefined && up !== at; up = this.#parent.get(at)) at = up;
		return at;
	}

	#link(names: Iterable<string>): void {
		const [first, ...rest] = names;
		if (first !== undefined) for (const other of rest) this.#parent.set(this.#find(other), this.#find(first));
	}

	#enter(names: readonly string[]): string {
		const id = `@${++this.#nextScope}`;
		this.#scopes.push(new Map(names.map((name) => [name, `${name}${id}`])));
		return id;
	}

	#fact(node: Node): Fact {
		const known = this.#facts.get(node);
		if (known !== undefined) return known;
		const fact = newFact();
		this.#facts.set(node, fact);
		return fact;
	}

	#isGiven(node: Node): boolean {
		return node.type === "Identifier" && PURE.has(node.name) && !this.#bound.has(node.name);
	}

	#bridge(node: Node): boolean {
		return node.type === "Identifier" && BRIDGES.has(node.name) && this.#name(node.name) === node.name;
	}

	#seed(node: Node): boolean {
		if (node.type === "Identifier") return node.name === "completion" && this.#name(node.name) === "completion";
		const property = propertyOf(node);
		return property !== undefined && TOOLS.has(property) && "object" in node && isNode(node.object) && this.#bridge(node.object);
	}

	#all(nodes: readonly (Node | null | undefined)[], fact: Fact): Names {
		const out: Names = new Set();
		for (const node of nodes) add(out, this.#value(node, fact));
		return out;
	}

	#start(fact: Fact): Names {
		fact.calls = true;
		fact.lazy = true;
		return new Set();
	}

	#value(node: Node | null | undefined, fact: Fact): Names {
		if (!node) return new Set();
		if (node.type === "TemplateLiteral") this.#all(node.expressions, fact);
		if (/Literal$/.test(node.type)) return new Set();
		if (this.#seed(node) || this.#bridge(node)) return this.#start(fact);
		const known = globalName(node);
		if (known !== undefined) {
			if (this.#isGiven(node)) return new Set();
			const name = node.type === "Identifier" ? this.#name(known) : known;
			fact.loads.add(name);
			fact.values.add(name);
			return new Set([name]);
		}
		if (isFunction(node)) return this.#function(node, fact);
		switch (node.type) {
			case "ThisExpression":
				fact.loads.add("this");
				return new Set(["this"]);
			case "YieldExpression":
				fact.ambient = true;
				return this.#value(node.argument, fact);
			case "AwaitExpression": {
				const inner = newFact();
				const out = this.#value(node.argument, inner);
				for (const key of ["loads", "binds", "touched", "tainting"] as const) add(fact[key], inner[key]);
				fact.functions.push(...inner.functions);
				fact.calls ||= inner.calls;
				fact.ambient ||= inner.ambient;
				fact.changesArguments ||= inner.changesArguments;
				fact.passes ||= inner.lazy || inner.passes || inner.functions.length > 0;
				add(fact.awaited, inner.values);
				return out;
			}
			case "MemberExpression":
			case "OptionalMemberExpression":
				if (node.computed) this.#value(node.property, fact);
				if (this.#bridge(node.object)) return propertyOf(node) === undefined ? this.#start(fact) : new Set();
				return this.#value(node.object, fact);
			case "CallExpression":
			case "NewExpression":
			case "OptionalCallExpression":
				return this.#call(node, fact);
			case "AssignmentExpression": {
				const value = this.#value(node.right, fact);
				if (node.operator !== "=") add(fact.touched, this.#value(node.left, fact));
				this.#store(node.left, value, fact);
				return value;
			}
			case "UpdateExpression":
				add(fact.touched, this.#value(node.argument, fact));
				this.#store(node.argument, new Set(), fact);
				return new Set();
			case "BinaryExpression":
				this.#all([node.left, node.right], fact);
				return new Set();
			case "UnaryExpression":
				if (node.operator === "delete") add(fact.touched, this.#value(node.argument, fact));
				else this.#value(node.argument, fact);
				return new Set();
			case "ObjectProperty":
				return this.#all(node.computed ? [node.key, node.value] : [node.value], fact);
			case "ClassExpression":
			case "ClassDeclaration":
				return this.#all([node.superClass, ...node.body.body], fact);
			case "ClassProperty":
				return this.#value(node.value, fact);
			default:
				return node.type.startsWith("TS") && !("expression" in node) ? new Set() : this.#all(childrenOf(node), fact);
		}
	}

	#function(node: Extract<Node, { params: unknown; body: unknown }>, fact: Fact): Names {
		const own = "id" in node && node.type === "FunctionExpression" ? patternNames(node.id) : [];
		const id = this.#enter([...own, ...node.params.flatMap(patternNames), ...declaredInside(node.body)]);
		const inner = newFact();
		for (const param of node.params) this.#store(param, new Set(), inner);
		add(this.#forced, inner.binds);
		const seen: Fact[] = [inner];
		if (node.body.type === "BlockStatement") {
			this.#study(node.body.body);
			fact.functions.push({ id, body: node.body.body });
			for (const part of insideOf(node.body.body)) seen.push(this.#fact(part));
		} else {
			add(inner.values, this.#value(node.body, inner));
			fact.calls ||= inner.calls;
			fact.lazy ||= inner.calls;
			fact.functions.push(...inner.functions);
		}
		this.#scopes.pop();
		add(fact.loads, inner.loads);
		add(fact.values, inner.loads);
		const all = new Set(seen.flatMap((part) => [...part.loads, ...part.binds]));
		fact.changesArguments ||= seen.some((part) => [...part.touched].some((name) => scopeNumber(name) >= scopeNumber(id)));
		return new Set([...all].filter((name) => !name.endsWith(id) && (name !== "this" || node.type === "ArrowFunctionExpression")));
	}

	#call(node: Extract<Node, { type: "CallExpression" | "NewExpression" | "OptionalCallExpression" }>, fact: Fact): Names {
		const { callee } = node;
		if (this.#seed(callee)) {
			fact.calls = true;
			this.#all(node.arguments, fact);
			return new Set();
		}
		const handlers = node.arguments.some((part) => isFunction(part));
		const changed = fact.changesArguments;
		fact.changesArguments = false;
		const given = this.#all(node.arguments, fact);
		const changesArguments = fact.changesArguments;
		fact.changesArguments = changed;
		if (this.#isGiven(callee)) {
			if (handlers) add(fact.touched, given);
			return given;
		}
		const method = propertyOf(callee);
		if (method !== undefined && "object" in callee && isNode(callee.object)) {
			if (this.#bridge(callee.object)) return new Set();
			const base = callee.object;
			if (method === "chdir" && this.#isGiven(base)) fact.ambient = true;
			if (this.#isGiven(base) && !(base.type === "Identifier" && base.name === "Object" && OBJECT_WRITERS.has(method))) {
				if (handlers || (method === "from" && node.arguments.length > 1)) add(fact.touched, given);
				return given;
			}
			const on = this.#value(base, fact);
			const both = on.union(given);
			if (READERS.has(method) && !handlers) return both;
			add(fact.touched, given);
			if (ITERATORS.has(method)) {
				if (changesArguments || !handlers) add(fact.touched, on);
				return both;
			}
			add(fact.touched, on);
			add(fact.tainting, on);
			this.#link(both);
			return both;
		}
		const both = this.#value(callee, fact).union(given);
		add(fact.touched, both);
		add(fact.tainting, both);
		this.#link(both);
		return both;
	}

	#store(target: Node | null | undefined, value: Names, fact: Fact): void {
		if (!target) return;
		const global = globalName(target);
		if (global !== undefined) {
			const name = target.type === "Identifier" ? this.#name(global) : global;
			fact.binds.add(name);
			this.#link([name, ...value]);
			return;
		}
		switch (target.type) {
			case "ObjectPattern":
				for (const part of target.properties) {
					if (part.type === "ObjectProperty" && part.computed) this.#value(part.key, fact);
					this.#store(part.type === "RestElement" ? part.argument : part.value, value, fact);
				}
				return;
			case "ArrayPattern":
				for (const part of target.elements) this.#store(part, value, fact);
				return;
			case "AssignmentPattern":
				this.#store(target.left, value.union(this.#value(target.right, fact)), fact);
				return;
			case "RestElement":
				this.#store(target.argument, value, fact);
				return;
			case "VariableDeclaration":
				for (const part of target.declarations) this.#store(part.id, value.union(this.#value(part.init, fact)), fact);
				return;
			default: {
				if (this.#isGiven(rootOf(target))) fact.ambient = true;
				const on = this.#value(target, fact);
				add(fact.touched, on);
				add(fact.tainting, on);
				this.#link(on.union(value));
			}
		}
	}

	#quits(node: Node): boolean {
		return (
			node.type === "CallExpression" &&
			propertyOf(node.callee) === "exit" &&
			"object" in node.callee &&
			globalName(node.callee.object as Node) === "process"
		);
	}

	#study(body: readonly Statement[]): void {
		for (const node of body) this.#statement(node);
	}

	#statement(node: Statement): void {
		const fact = this.#fact(node);
		switch (node.type) {
			case "BlockStatement":
				this.#enter(node.body.flatMap((part) => (part.type === "VariableDeclaration" && part.kind === "var" ? [] : declaredBy(part))));
				this.#study(node.body);
				this.#scopes.pop();
				return;
			case "VariableDeclaration":
				this.#store(node, new Set(), fact);
				return;
			case "FunctionDeclaration":
			case "ClassDeclaration":
				this.#store(node.id, this.#value(node, fact), fact);
				return;
			case "ImportDeclaration":
				for (const name of declaredBy(node)) fact.binds.add(this.#name(name));
				return;
			case "ExpressionStatement":
				this.#value(node.expression, fact);
				if (this.#quits(node.expression)) fact.exits = "leave";
				return;
			case "IfStatement":
				this.#value(node.test, fact);
				this.#study(node.alternate ? [node.consequent, node.alternate] : [node.consequent]);
				return;
			case "WhileStatement":
			case "DoWhileStatement":
				this.#value(node.test, fact);
				this.#study([node.body]);
				return;
			case "ForStatement":
				this.#enter(node.init?.type === "VariableDeclaration" && node.init.kind !== "var" ? declaredBy(node.init) : []);
				if (node.init?.type === "VariableDeclaration") this.#store(node.init, new Set(), fact);
				else this.#value(node.init, fact);
				this.#all([node.test, node.update], fact);
				this.#study([node.body]);
				this.#scopes.pop();
				return;
			case "ForInStatement":
			case "ForOfStatement": {
				const value = this.#value(node.right, fact);
				this.#enter(node.left.type === "VariableDeclaration" && node.left.kind !== "var" ? declaredBy(node.left) : []);
				this.#store(node.left, value, fact);
				this.#study([node.body]);
				this.#scopes.pop();
				return;
			}
			case "LabeledStatement":
				this.#study([node.body]);
				return;
			case "TryStatement":
				this.#statement(node.block);
				if (node.handler) {
					this.#enter(patternNames(node.handler.param));
					this.#store(node.handler.param, new Set(), fact);
					this.#statement(node.handler.body);
					this.#scopes.pop();
				}
				if (node.finalizer) this.#statement(node.finalizer);
				return;
			case "ReturnStatement":
			case "ThrowStatement":
				this.#value(node.argument, fact);
				fact.exits = "leave";
				return;
			case "BreakStatement":
			case "ContinueStatement":
				fact.exits = node.label ? "leave" : "jump";
				return;
			default: {
				const values = this.#parts(node, fact);
				if (node.type !== "SwitchStatement") add(fact.touched, values);
			}
		}
	}

	#parts(node: Node, fact: Fact): Names {
		const out: Names = new Set();
		for (const child of childrenOf(node)) {
			if (isStatement(child)) this.#statement(child);
			else add(out, child.type === "SwitchCase" ? this.#parts(child, fact) : this.#value(child, fact));
		}
		return out;
	}

	#starts(node: Statement): boolean {
		const known = this.#started.get(node);
		if (known !== undefined) return known;
		const fact = this.#fact(node);
		const starts =
			!this.#idle(node) &&
			(fact.calls ||
				meets(fact.loads, this.#tainted) ||
				[...fact.loads].some((name) => this.#hot.has(this.#find(name))) ||
				fact.functions.some(({ body }) => body.some((part) => this.#starts(part))) ||
				kidsOf(node).some((part) => this.#starts(part)));
		this.#started.set(node, starts);
		return starts;
	}

	#everywhere(body: readonly Statement[]): Statement[] {
		return [...insideOf(body)].flatMap((node) => [node, ...this.#fact(node).functions.flatMap((inner) => this.#everywhere(inner.body))]);
	}

	#taint(nodes: readonly Statement[]): void {
		for (let size = -1; size !== this.#tainted.size + this.#spread.size; ) {
			size = this.#tainted.size + this.#spread.size;
			this.#hot = new Set([...this.#spread].map((name) => this.#find(name)));
			this.#started.clear();
			for (const node of nodes) {
				const fact = this.#fact(node);
				const inline = fact.functions.some((inner) => inner.body.some((part) => this.#starts(part)));
				const holds = fact.lazy || meets(fact.values, this.#tainted) || inline;
				if (holds) add(this.#tainted, fact.binds);
				if (holds || fact.passes || meets(fact.awaited, this.#tainted)) add(this.#spread, fact.tainting);
			}
		}
	}

	#retried(node: Statement): Statement[] {
		return node.type === "TryStatement" && node.handler ? node.block.body : [];
	}

	#raising(nodes: readonly Statement[]): ReadonlySet<Node> {
		const names: Names = new Set();
		const collect = (body: readonly Statement[]): void => {
			for (const node of this.#everywhere(body)) add(names, this.#fact(node).loads);
		};
		for (const node of nodes) if (this.#starts(node)) collect(this.#retried(node));
		const found = new Set<Node>();
		for (let size = -1; size !== found.size; ) {
			size = found.size;
			const groups = new Set([...names].map((name) => this.#find(name)));
			for (const node of nodes) {
				const { binds, functions } = this.#fact(node);
				if (found.has(node) || functions.length === 0) continue;
				const called = node.type === "ClassDeclaration" ? [...binds].some((name) => groups.has(this.#find(name))) : meets(binds, names);
				if (!called) continue;
				found.add(node);
				collect([node]);
			}
		}
		return found;
	}

	#effect(node: Node): boolean {
		if (node.type === "AwaitExpression") return this.#effect(node.argument);
		const callee =
			node.type === "CallExpression" || node.type === "OptionalCallExpression"
				? node.callee
				: node.type === "TaggedTemplateExpression"
					? node.tag
					: undefined;
		if (callee === undefined || this.#seed(callee)) return false;
		if (callee.type === "Identifier") return this.#isGiven(callee) && EFFECTS.has(callee.name);
		if (propertyOf(callee) === undefined || !("object" in callee) || !isNode(callee.object)) return false;
		const base = callee.object;
		if (base.type === "Identifier") return this.#bridge(base) || (this.#isGiven(base) && EFFECT_OBJECTS.has(base.name));
		return this.#effect(base);
	}

	#idle(node: Statement): boolean {
		const fact = this.#fact(node);
		if (fact.calls || fact.ambient || fact.touched.size > 0 || fact.functions.length > 0) return false;
		if (node.type === "ExpressionStatement") return fact.binds.size === 0 && this.#effect(node.expression);
		if (node.type !== "VariableDeclaration" || meets(fact.binds, this.#used)) return false;
		return node.declarations.every((part) => part.id.type === "Identifier" && part.init && this.#effect(part.init));
	}

	#keep(node: Statement): void {
		this.#kept.add(node);
		add(this.#need, this.#fact(node).loads);
	}

	#keepWhole(body: readonly Statement[]): void {
		for (const node of this.#everywhere(body)) if (!this.#idle(node)) this.#keep(node);
	}

	#leaves(node: Statement, looping = false): boolean {
		const { exits } = this.#fact(node);
		if (exits === "leave" || (exits === "jump" && !looping)) return true;
		const inside = looping || /^(?:For|While|DoWhile)/.test(node.type);
		return kidsOf(node).some((part) => this.#leaves(part, inside));
	}

	#wanted(node: Statement, groups: Names): boolean {
		for (const part of insideOf([node])) {
			if (this.#idle(part)) continue;
			const { ambient, binds, touched } = this.#fact(part);
			if (ambient || meets(binds, this.#need) || [...touched].some((name) => groups.has(this.#find(name)))) return true;
		}
		return this.#starts(node) || this.#leaves(node);
	}

	#choose(body: readonly Statement[], groups: Names): void {
		for (const node of body.toReversed()) {
			if (this.#idle(node) || (!this.#kept.has(node) && !this.#wanted(node, groups))) continue;
			this.#keep(node);
			for (const inner of this.#fact(node).functions) {
				if (!this.#risky.has(node) && inner.body.some((part) => this.#starts(part))) this.#choose(inner.body, groups);
				else this.#keepWhole(inner.body);
			}
			this.#keepWhole(this.#retried(node));
			this.#choose(kidsOf(node), groups);
		}
	}

	#dropped(body: readonly Statement[]): Statement[] {
		return body.flatMap((node) => {
			if (!this.#kept.has(node)) return [node];
			return [kidsOf(node), ...this.#fact(node).functions.map((inner) => inner.body)].flatMap((part) => this.#dropped(part));
		});
	}

	run(program: readonly Statement[]): Statement[] {
		this.#study(program);
		const nodes = this.#everywhere(program);
		this.#used = new Set(nodes.flatMap((node) => [...this.#fact(node).loads]));
		this.#taint(nodes);
		this.#risky = this.#raising(nodes);
		const last = program.findLastIndex((node) => this.#starts(node));
		const awaits = (node: Statement): boolean => this.#tainted.size > 0 && awaitsOutsideFunctions(node);
		const used = program.filter((node, at) => at <= last || node.type === "FunctionDeclaration" || awaits(node));
		for (const node of used.filter((part) => program.indexOf(part) > last && awaits(part))) this.#keepWhole([node]);
		for (let state = -1; state !== this.#kept.size + this.#need.size; ) {
			state = this.#kept.size + this.#need.size;
			this.#choose(used, new Set([...this.#need, ...this.#forced].map((name) => this.#find(name))));
		}
		return this.#dropped(program);
	}
}

function awaitsOutsideFunctions(node: Node): boolean {
	return node.type === "AwaitExpression" || (!isFunction(node) && childrenOf(node).some(awaitsOutsideFunctions));
}

function readPaths(root: Node, ident: string): KeyPaths {
	const found: KeyPaths = [];
	const chain = (node: Node, called: boolean): string[] | undefined => {
		if (globalName(node) === ident) return [];
		const property = propertyOf(node);
		if (!("object" in node) || !isNode(node.object)) return undefined;
		const base = chain(node.object, false);
		if (base === undefined) return undefined;
		return property === undefined || called ? base : [...base, property];
	};
	const visit = (node: Node, called = false): void => {
		if (node.type === "VariableDeclarator" && node.init && node.id.type === "ObjectPattern") {
			const base = chain(node.init, false);
			const keys = node.id.properties.map((part) =>
				part.type === "ObjectProperty" && !part.computed && part.key.type === "Identifier" ? part.key.name : undefined,
			);
			if (base !== undefined && keys.every((key) => key !== undefined)) {
				for (const key of keys) found.push([...base, key]);
				visit(node.id);
				return;
			}
		}
		const path = chain(node, called);
		if (path !== undefined) {
			found.push(path);
			for (let at: Node = node; "object" in at && isNode(at.object); at = at.object)
				if ("computed" in at && at.computed) visit(at.property as Node);
			return;
		}
		for (const [key, value] of Object.entries(node)) {
			if (SKIPPED_KEYS.has(key)) continue;
			if ((key === "property" || key === "key") && "computed" in node && !node.computed) continue;
			for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(child, key === "callee");
		}
	};
	visit(root);
	const covered = (path: readonly string[]): boolean =>
		found.some((other) => other.length < path.length && other.every((key, at) => key === path[at]));
	const kept = found.filter((path) => !covered(path));
	return kept.length === 0 ? WHOLE : [...new Map(kept.map((path) => [JSON.stringify(path), path])).values()];
}

const parseCell = (code: string) =>
	parse(code, {
		sourceType: "module",
		plugins: ["typescript"],
		allowAwaitOutsideFunction: true,
		allowReturnOutsideFunction: true,
		allowImportExportEverywhere: true,
		allowNewTargetOutsideFunction: true,
	}).program;

function isOpaque(root: Node): boolean {
	for (const node of nodesIn(root)) {
		if (node.type === "Identifier" && OPAQUE.has(node.name)) return true;
		if (node.type === "WithStatement" || node.type === "StaticBlock") return true;
		const uses = childrenOf(node).some((child) => child.type === "Identifier" && child.name === "globalThis");
		if (uses && globalName(node) === undefined) return true;
	}
	return false;
}

const blank = (text: string): string => `;${text.slice(1).replace(/[^\r\n]/g, " ")}`;

export function sliceJsCell(code: string): JsSlice {
	const whole: JsSlice = { code, pathsOf: () => WHOLE };
	try {
		const program = parseCell(code);
		const pathsIn = (sliced: string) => (ident: string) => readPaths(parseCell(sliced), ident);
		const bound = new Set(
			[...nodesIn(program)].flatMap((node) => [...declaredBy(node), ...(isFunction(node) ? node.params.flatMap(patternNames) : [])]),
		);
		if (isOpaque(program) || bound.has("completion") || bound.has("tool") || bound.has("functions"))
			return { code, pathsOf: pathsIn(code) };
		let sliced = code;
		for (const { start, end } of new Slicer(bound).run(program.body)) {
			if (typeof start === "number" && typeof end === "number")
				sliced = sliced.slice(0, start) + blank(sliced.slice(start, end)) + sliced.slice(end);
		}
		return { code: sliced, pathsOf: pathsIn(sliced) };
	} catch {
		return whole;
	}
}
