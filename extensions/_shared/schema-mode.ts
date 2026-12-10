type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

const constrains = (schema: unknown): boolean => typeof schema === "string" || isFields(schema);

const strictItem = (item: Fields): Fields | undefined =>
	constrains(item.outputSchema) && item.schemaMode === undefined ? { ...item, schemaMode: "strict" } : undefined;

export function strictWhenSchemaGiven(input: Fields): Record<string, unknown> | undefined {
	const tasks = input.tasks;
	if (!Array.isArray(tasks)) return strictItem(input);
	let changed = false;
	const items = tasks.map((item: unknown) => {
		const strict = isFields(item) ? strictItem(item) : undefined;
		if (strict === undefined) return item;
		changed = true;
		return strict;
	});
	return changed ? { ...input, tasks: items } : undefined;
}
