import { type ParseResult, parse } from "@babel/parser";
import type { CallExpression, File, FunctionDeclaration, FunctionExpression, Node, TSType, TSTypeAliasDeclaration } from "@babel/types";
import { fromJsonSchema, OmpErrors } from "@oh-my-pi/omptype";
import type { AgentTypes, Json, Schema } from "./kernel.ts";

export type Goal = { readonly schema: Schema | undefined; readonly optional: boolean };

export type Compiled =
	| { readonly ok: true; readonly code: string; readonly goal: Goal }
	| { readonly ok: false; readonly problems: readonly string[] };

type Edit = { readonly start: number; readonly end: number; readonly text: string };
type FlowFunction = Pick<FunctionDeclaration | FunctionExpression, "params">;
type Param = FlowFunction["params"][number];

const TRANSPILER = new Bun.Transpiler({ loader: "ts" });

const isNode = (value: unknown): value is Node =>
	typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

function* nodesIn(node: Node): Generator<Node> {
	yield node;
	for (const value of Object.values(node)) {
		for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) yield* nodesIn(child);
	}
}

export const holdsObject = (value: Json): boolean =>
	typeof value === "object" && value !== null && (!Array.isArray(value) || value.some(holdsObject));

export function mismatch(schema: Schema, value: Json): string | undefined {
	const checked: unknown = fromJsonSchema(schema)(value);
	return checked instanceof OmpErrors ? checked.summary : undefined;
}

export function goalProblem(goal: Goal, value: Json): string | undefined {
	if (goal.schema === undefined) {
		return holdsObject(value)
			? "`goal` is or holds an object, and `flow` does not say its type; write `type Goal = { … }` in the flow file and `function flow(goal: Goal)`"
			: undefined;
	}
	if (value === null && goal.optional) return undefined;
	const problem = mismatch(goal.schema, value);
	if (problem !== undefined && value === null)
		return "`flow` declares a goal, and `start` was called without one; call it again with the `goal` argument";
	return problem === undefined ? undefined : `\`goal\` does not have the type \`flow\` declares: ${problem}`;
}

function flowIn(file: File): FlowFunction | undefined {
	for (const statement of file.program.body) {
		if (statement.type === "FunctionDeclaration" && statement.id?.name === "flow") return statement;
		if (statement.type !== "VariableDeclaration") continue;
		for (const { id, init } of statement.declarations) {
			if (id.type !== "Identifier" || id.name !== "flow") continue;
			if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") return init;
		}
	}
	return undefined;
}

function typeReader(aliases: ReadonlyMap<string, TSTypeAliasDeclaration>, problem: (node: Node, text: string) => void) {
	const open = new Set<string>();

	const refuse = (node: Node, text: string): Schema => {
		problem(node, text);
		return {};
	};

	const aliased = <T>(node: Node, name: string, read: (type: TSType) => T, fallback: T): T => {
		const alias = aliases.get(name);
		if (alias === undefined) {
			problem(node, `there is no \`type ${name} = …\` in this file`);
			return fallback;
		}
		if (alias.typeParameters) {
			problem(node, `\`${name}\` is generic; write the type out`);
			return fallback;
		}
		if (open.has(name)) {
			problem(node, `\`${name}\` contains itself, which a flow cannot describe to a subagent`);
			return fallback;
		}
		open.add(name);
		const result = read(alias.typeAnnotation);
		open.delete(name);
		return result;
	};

	const literal = (type: Extract<TSType, { type: "TSLiteralType" }>): Json | undefined => {
		const { literal } = type;
		switch (literal.type) {
			case "StringLiteral":
			case "NumericLiteral":
			case "BooleanLiteral":
				return literal.value;
			case "UnaryExpression":
				return literal.operator === "-" && literal.argument.type === "NumericLiteral" ? -literal.argument.value : undefined;
			default:
				return undefined;
		}
	};

	const object = (type: Extract<TSType, { type: "TSTypeLiteral" }>): Schema => {
		const properties: Record<string, Json> = {};
		const required: string[] = [];
		let others: Schema | undefined;
		for (const member of type.members) {
			if (member.type === "TSIndexSignature" && member.typeAnnotation) {
				others = schemaOf(member.typeAnnotation.typeAnnotation);
				continue;
			}
			if (member.type !== "TSPropertySignature" || !member.typeAnnotation || member.computed) {
				problem(member, "an object type holds only fields such as `name: string`");
				continue;
			}
			const { key } = member;
			const name = key.type === "Identifier" ? key.name : key.type === "StringLiteral" ? key.value : undefined;
			if (name === undefined) {
				problem(member, "a field name is a plain name or a string");
				continue;
			}
			properties[name] = schemaOf(member.typeAnnotation.typeAnnotation);
			if (!member.optional) required.push(name);
		}
		return { type: "object", properties, required, ...(others === undefined ? {} : { additionalProperties: others }) };
	};

	const schemaOf = (type: TSType): Schema => {
		switch (type.type) {
			case "TSStringKeyword":
				return { type: "string" };
			case "TSNumberKeyword":
				return { type: "number" };
			case "TSBooleanKeyword":
				return { type: "boolean" };
			case "TSNullKeyword":
				return { type: "null" };
			case "TSParenthesizedType":
				return schemaOf(type.typeAnnotation);
			case "TSArrayType":
				return { type: "array", items: schemaOf(type.elementType) };
			case "TSTypeLiteral":
				return object(type);
			case "TSLiteralType": {
				const value = literal(type);
				return value === undefined ? refuse(type, "only text, numbers and booleans can be literal types") : { enum: [value] };
			}
			case "TSUnionType": {
				const members = type.types.map(schemaOf);
				const values = members.flatMap((member) => (Array.isArray(member.enum) ? member.enum : []));
				return members.every((member) => member.enum !== undefined) ? { enum: values } : { anyOf: members };
			}
			case "TSTypeOperator":
				return type.operator === "readonly"
					? schemaOf(type.typeAnnotation)
					: refuse(type, `\`${type.operator}\` types cannot be described to a subagent`);
			case "TSTypeReference": {
				if (type.typeName.type !== "Identifier") return refuse(type, "a type is named by one plain name");
				const { name } = type.typeName;
				const args = type.typeArguments?.params ?? [];
				const [first, second] = args;
				if ((name === "Array" || name === "ReadonlyArray") && first && args.length === 1) return { type: "array", items: schemaOf(first) };
				if (name === "Record" && first?.type === "TSStringKeyword" && second && args.length === 2)
					return { type: "object", additionalProperties: schemaOf(second) };
				if (args.length > 0) return refuse(type, `\`${name}<…>\` cannot be described to a subagent; write the type out`);
				return aliased(type, name, schemaOf, {});
			}
			default:
				return refuse(
					type,
					"this type cannot be described to a subagent; use `string`, `number`, `boolean`, `null`, literals, lists, objects and unions of them",
				);
		}
	};

	const resultOf = (type: TSType): Schema => {
		const schema = schemaOf(type);
		const membersOf = (one: Schema): Schema[] =>
			Array.isArray(one.anyOf) ? one.anyOf.flatMap((member: Schema) => membersOf(member)) : [one];
		for (const { type: kind, properties, additionalProperties } of membersOf(schema)) {
			if (kind === "null") problem(type, "a subagent cannot return `null`; return an object that says there is nothing");
			if (typeof properties === "object" && properties !== null && "error" in properties)
				problem(
					type,
					"a result has no field `error` of its own, since a failed call returns `{ error: string }`; name the field differently",
				);
			if (additionalProperties !== undefined)
				problem(
					type,
					"a result with free field names could be mistaken for the `{ error: string }` of a failed call; return it in a field of an object",
				);
		}
		return schema;
	};

	const annotated = (
		param: Param,
	): { readonly name: string | undefined; readonly optional: boolean; readonly type: TSType | undefined } => {
		if (param.type === "AssignmentPattern") {
			const left = param.left.type === "Identifier" || param.left.type === "ObjectPattern" || param.left.type === "ArrayPattern";
			return left ? { ...annotated(param.left as Param), optional: true } : { name: undefined, optional: true, type: undefined };
		}
		const annotation = "typeAnnotation" in param ? param.typeAnnotation : undefined;
		return {
			name: param.type === "Identifier" ? param.name : undefined,
			optional: param.type === "Identifier" && param.optional === true,
			type: annotation?.type === "TSTypeAnnotation" ? annotation.typeAnnotation : undefined,
		};
	};

	const signature = (type: TSType): AgentTypes | undefined => {
		if (type.type === "TSParenthesizedType") return signature(type.typeAnnotation);
		if (type.type === "TSTypeReference" && type.typeName.type === "Identifier" && !type.typeArguments)
			return aliased(type, type.typeName.name, signature, undefined);
		if (type.type !== "TSFunctionType" || !type.returnType) {
			problem(type, "an agent's type is a function type, such as `agent<(slice: Slice) => string[]>(…)`");
			return undefined;
		}
		const inputs = type.params.flatMap((param) => {
			const { name, optional, type: declared } = annotated(param);
			if (name === undefined || declared === undefined) {
				problem(param, "an agent's inputs are plain names with a type, such as `slice: Slice`");
				return [];
			}
			return [{ name, optional, schema: schemaOf(declared) }];
		});
		return { inputs, result: resultOf(type.returnType.typeAnnotation) };
	};

	return { schemaOf, annotated, signature };
}

function parsed(source: string): ParseResult<File> | string {
	try {
		return parse(source, { sourceType: "module", plugins: ["typescript"] });
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

export function compileFlow(source: string): Compiled {
	const file = parsed(source);
	if (typeof file === "string") return { ok: false, problems: [`the flow file is not valid TypeScript: ${file}`] };
	const problems: string[] = [];
	const problem = (node: Node, text: string): void => {
		problems.push(`line ${node.loc?.start.line ?? "?"}: ${text}`);
	};

	const aliases = new Map<string, TSTypeAliasDeclaration>();
	const calls: CallExpression[] = [];
	for (const node of nodesIn(file.program)) {
		if (node.type === "TSTypeAliasDeclaration") aliases.set(node.id.name, node);
		if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "agent") calls.push(node);
		if (node.type === "ImportDeclaration") problem(node, 'a flow file has no `import` statements; use `await import("…")` outside `flow`');
		if (node.type.startsWith("Export")) problem(node, "a flow file exports nothing; define `function flow(goal)` without `export`");
	}
	const reader = typeReader(aliases, problem);

	const edits: Edit[] = [];
	for (const call of calls) {
		const args = call.typeArguments;
		if (!args) continue;
		const [type] = args.params;
		const types = args.type === "TSTypeParameterInstantiation" && type ? reader.signature(type as TSType) : undefined;
		const last = call.arguments.at(-1);
		if (types === undefined) continue;
		if (call.arguments.length < 2 || call.arguments.length > 3 || call.arguments.some((argument) => argument.type === "SpreadElement")) {
			problem(call, "agent takes its role, its task and optional options, written out one by one");
			continue;
		}
		if (args.start == null || args.end == null || last?.end == null) continue;
		edits.push({ start: args.start, end: args.end, text: "" });
		edits.push({ start: last.end, end: last.end, text: `${call.arguments.length === 2 ? ", undefined" : ""}, ${JSON.stringify(types)}` });
	}

	const flow = flowIn(file);
	if (flow === undefined) problems.push("the file defines no `function flow(goal)`");
	const param = flow?.params[0];
	const goal = param === undefined ? undefined : reader.annotated(param);
	const schema = goal?.type === undefined ? undefined : reader.schemaOf(goal.type);
	if (problems.length > 0) return { ok: false, problems };

	let code = source;
	for (const edit of edits.sort((a, b) => b.start - a.start)) code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
	return { ok: true, code: TRANSPILER.transformSync(code), goal: { schema, optional: goal?.optional ?? true } };
}
