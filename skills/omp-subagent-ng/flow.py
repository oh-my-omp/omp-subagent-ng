def _omp_subagent_ng_flow(path):
    import importlib.util
    import inspect
    import json
    import os
    import sys
    from types import SimpleNamespace

    spec = importlib.util.spec_from_file_location("omp_subagent_ng_presets", os.path.join(os.path.dirname(path), "presets.py"))
    presets = importlib.util.module_from_spec(spec)
    writes = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec.loader.exec_module(presets)
    finally:
        sys.dont_write_bytecode = writes

    def encode(value):
        return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)

    async def call(args):
        encode(args)
        result = await tool.flow(args)
        if isinstance(result, str):
            return result, None
        if result.get("hasError"):
            raise RuntimeError(result.get("text"))
        return result.get("text"), result.get("details")

    async def verdict(args):
        text, _ = await call(args)
        print(text)

    def sealed(args, no_escape):
        return args if no_escape is None else {**args, "noEscape": no_escape}

    def merged(spec, inputs):
        return {**(spec.get("inputs") or {}), **(inputs or {})}

    def chosen(no_escape, spec):
        return spec.get("noEscape") if no_escape is None else no_escape

    async def define(boxes, *, no_escape=None):
        await verdict(sealed({"op": "define", "boxes": boxes}, no_escape))

    async def supply(name, value):
        await verdict({"op": "supply", "name": name, "value": encode(value)})

    async def use(spec, *, no_escape=None, inputs=None):
        full = presets.spec_of(spec)
        texts = {name: encode(value) for name, value in merged(full, inputs).items()}
        await define(full["boxes"], no_escape=chosen(no_escape, full))
        for name, text in texts.items():
            await verdict({"op": "supply", "name": name, "value": text})

    async def execute(spec, *, no_escape=None, inputs=None):
        full = presets.spec_of(spec)
        given = merged(full, inputs)
        args = {"op": "execute", "boxes": full["boxes"], **({"inputs": given} if given else {})}
        await verdict(sealed(args, chosen(no_escape, full)))

    async def run():
        await verdict({"op": "run"})

    async def stop(reason=None):
        await verdict({"op": "stop"} if reason is None else {"op": "stop", "reason": reason})

    async def status():
        await verdict({"op": "status"})

    async def retract(*keys):
        await verdict({"op": "retract", "keys": list(keys)})

    async def keep(*keys):
        await verdict({"op": "keep", "keys": list(keys)})

    async def retry(*keys):
        await verdict({"op": "retry", "keys": list(keys)})

    async def answer(key, value):
        await verdict({"op": "answer", "keys": [key], "value": encode(value)})

    async def tell(keys, note, closure):
        if not isinstance(note, str) or note.strip() == "":
            raise ValueError("flow.tell(keys, note, closure): `note` says what the closure returns and why the sessions get it")
        if not callable(closure):
            raise TypeError("flow.tell(keys, note, closure): pass the value as a closure, `lambda: value`")
        value = closure()
        if inspect.isawaitable(value):
            value = await value
        if value is None:
            raise ValueError("flow.tell: the closure returned None; nothing was sent")
        addressed = list(keys) if isinstance(keys, (list, tuple)) else [keys]
        await verdict({"op": "tell", "keys": addressed, "note": note, "value": encode(value)})

    async def agree(key):
        await verdict({"op": "agree", "keys": [key]})

    async def disagree(key, reason):
        await verdict({"op": "disagree", "keys": [key]} if reason is None else {"op": "disagree", "keys": [key], "reason": reason})

    async def value(key):
        _, details = await call({"op": "value", "keys": [key]})
        return details["values"][key]

    return SimpleNamespace(
        define=define,
        use=use,
        execute=execute,
        presets=SimpleNamespace(swarm=presets.swarm, loop=presets.loop),
        merge=presets.merge,
        supply=supply,
        run=run,
        stop=stop,
        status=status,
        retract=retract,
        keep=keep,
        retry=retry,
        answer=answer,
        tell=tell,
        agree=agree,
        disagree=disagree,
        value=value,
    )


flow = _omp_subagent_ng_flow(__file__)
del _omp_subagent_ng_flow
