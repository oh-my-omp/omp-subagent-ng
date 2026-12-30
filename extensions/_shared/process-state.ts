const keyOf = (name: string): symbol => Symbol.for(`omp-subagent-ng.${name}`);

export function processWeakMap<V>(name: string): WeakMap<WeakKey, V> {
	const existing: unknown = Reflect.get(globalThis, keyOf(name));
	if (existing instanceof WeakMap) return existing;
	const created = new WeakMap<WeakKey, V>();
	Reflect.set(globalThis, keyOf(name), created);
	return created;
}
