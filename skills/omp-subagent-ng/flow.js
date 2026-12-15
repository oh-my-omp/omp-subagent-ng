await (async () => {
	const presets = await import(`data:text/javascript,${encodeURIComponent(await read("skill://omp-subagent-ng/presets.js"))}`);
	const call = async (args) => {
		const result = await tool.flow(args);
		const text = typeof result === "string" ? result : result.text;
		if (typeof result !== "string" && result.hasError) throw new Error(text);
		return { text, details: typeof result === "string" ? undefined : result.details };
	};
	const verdict = async (args) => {
		const { text } = await call(args);
		print(text);
	};
	const sealed = (noEscape) => (noEscape === undefined ? {} : { noEscape });
	const define = (boxes, opts) => verdict({ op: "define", boxes, ...sealed(opts?.noEscape) });
	const supply = (name, value) => verdict({ op: "supply", name, value: JSON.stringify(value) });
	globalThis.flow = {
		define,
		use: async (spec, opts) => {
			const full = presets.specOf(spec);
			await define(full.boxes, { noEscape: opts?.noEscape ?? full.noEscape });
			for (const [name, value] of Object.entries({ ...full.inputs, ...opts?.inputs })) await supply(name, value);
		},
		execute: (spec, opts) => {
			const full = presets.specOf(spec);
			const inputs = { ...full.inputs, ...opts?.inputs };
			return verdict({
				op: "execute",
				boxes: full.boxes,
				...(Object.keys(inputs).length > 0 ? { inputs } : {}),
				...sealed(opts?.noEscape ?? full.noEscape),
			});
		},
		presets: { swarm: presets.swarm, loop: presets.loop },
		merge: presets.merge,
		supply,
		run: () => verdict({ op: "run" }),
		stop: (reason) => verdict({ op: "stop", reason }),
		status: () => verdict({ op: "status" }),
		retract: (...keys) => verdict({ op: "retract", keys }),
		keep: (...keys) => verdict({ op: "keep", keys }),
		retry: (...keys) => verdict({ op: "retry", keys }),
		answer: (key, value) => verdict({ op: "answer", keys: [key], value: JSON.stringify(value) }),
		tell: async (keys, note, closure) => {
			if (typeof note !== "string" || note.trim() === "")
				throw new Error("flow.tell(keys, note, closure): `note` says what the closure returns and why the sessions get it");
			if (typeof closure !== "function") throw new Error("flow.tell(keys, note, closure): pass the value as a closure, `() => value`");
			const value = await closure();
			if (value === undefined) throw new Error("flow.tell: the closure returned undefined; nothing was sent");
			await verdict({ op: "tell", keys: [keys].flat(), note, value: JSON.stringify(value) });
		},
		agree: (key) => verdict({ op: "agree", keys: [key] }),
		disagree: (key, reason) => verdict({ op: "disagree", keys: [key], reason }),
		value: async (key) => (await call({ op: "value", keys: [key] })).details.values[key],
	};
})();
