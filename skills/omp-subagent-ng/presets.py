import json
import re

_SPEC_KEYS = frozenset(("boxes", "inputs", "noEscape"))
_ARRAY_INDEX = re.compile(r"0|[1-9][0-9]*")
_MAX_ARRAY_INDEX = 2**32 - 2


def _out():
    return {"type": "object"}


def _or(value, fallback):
    return fallback if value is None else value


def _defined(mapping):
    return {key: value for key, value in mapping.items() if value is not None}


def _fanned(box):
    return any(ref.endswith("[]") for ref in _or(box.get("in"), {}).values())


def _result_of(box):
    return {"out": _out()} if box.get("command") is None else {}


def _named(kind, spec):
    name = spec.get("name") if isinstance(spec, dict) else None
    if not isinstance(name, str) or name == "":
        raise ValueError(f"{kind}: every spec needs a non-empty `name`")
    return name, {key: value for key, value in spec.items() if key != "name"}


def _rest(spec):
    return spec.get("name"), {key: value for key, value in spec.items() if key != "name"}


def _gate_of(spec, checked):
    name, box = _rest(spec)
    inputs = {source: f"{source}[]" if _fanned(built) else source for source, built in checked}
    return _or(name, "gate"), {
        **_result_of(box),
        **box,
        "in": {**inputs, **_or(box.get("in"), {})},
        "checks": [source for source, _ in checked],
    }


def _reduce_of(spec, sources):
    name, box = _rest(spec)
    return _or(name, "reduce"), {
        **_result_of(box),
        **box,
        "in": {**{source: source for source in sources}, **_or(box.get("in"), {})},
    }


def _spec(boxes, options):
    result = {"boxes": boxes}
    if options.get("inputs") is not None:
        result["inputs"] = options["inputs"]
    if options.get("noEscape") is not None:
        result["noEscape"] = options["noEscape"]
    return result


def _js_text(value):
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        try:
            number = float(value)
        except OverflowError:
            return "null"
        return repr(number + 0.0)
    if isinstance(value, str):
        return json.dumps(value)
    if isinstance(value, list):
        return "[" + ",".join(_js_text(item) for item in value) + "]"
    indexed = sorted(
        (key for key in value if _ARRAY_INDEX.fullmatch(key) and int(key) <= _MAX_ARRAY_INDEX),
        key=int,
    )
    named = [key for key in value if not (_ARRAY_INDEX.fullmatch(key) and int(key) <= _MAX_ARRAY_INDEX)]
    return "{" + ",".join(json.dumps(key) + ":" + _js_text(value[key]) for key in indexed + named) + "}"


def _json_value(value):
    return json.loads(json.dumps(value, allow_nan=False))


def spec_of(value):
    if isinstance(value, dict) and isinstance(value.get("boxes"), dict) and all(key in _SPEC_KEYS for key in value):
        return value
    return {"boxes": value}


def merge(*specs):
    boxes = {}
    inputs = {}
    texts = {}
    no_escape = None
    for each in map(spec_of, specs):
        for name, box in each["boxes"].items():
            if name in boxes:
                raise ValueError(f"merge: two specs define box `{name}`; give one of them another `name`")
            boxes[name] = box
        for name, value in _or(each.get("inputs"), {}).items():
            text = _js_text(_json_value(value))
            if name in inputs and texts[name] != text:
                raise ValueError(f"merge: two specs give input `{name}` different values")
            inputs[name] = value
            texts[name] = text
        if each.get("noEscape") is not None:
            if no_escape is not None and no_escape != each["noEscape"]:
                raise ValueError("merge: one spec turns `noEscape` on and another off")
            no_escape = each["noEscape"]
    return _spec(boxes, {"inputs": inputs or None, "noEscape": no_escape})


def swarm(options, *workers):
    if not workers:
        raise ValueError("swarm: give at least one worker")
    boxes = {}
    built = []
    request = options.get("request")
    served = "" if request is None else "\n\nThe request the work serves:\n\n{{request}}"
    for worker in workers:
        name, box = _named("swarm", worker)
        full = _defined(
            {
                "agent": "flow:worker",
                "model": options.get("model"),
                "out": _out(),
                "isolated": True,
                **box,
                "raises": list(dict.fromkeys(["question", *_or(box.get("raises"), [])])),
            }
        )
        boxes[name] = full
        boxes[f"{name}_ruling"] = _defined(
            {
                "agent": "flow:adjudicator",
                "model": _or(options.get("rulingModel"), options.get("model")),
                "brief": _or(options.get("rulingBrief"), f"Rule on what the worker `{name}` raised.\n\n{{{{raised}}}}{served}"),
                "in": {"raised": f"{name}!question", **({} if request is None else {"request": request})},
                "out": _out(),
                "raises": ["ask_user"],
                "isolated": False,
            }
        )
        built.append((name, full))
    if options.get("gate") is not None:
        name, box = _gate_of(options["gate"], built)
        boxes[name] = box
    if options.get("reduce") is not None:
        name, box = _reduce_of(options["reduce"], [name for name, _ in built])
        boxes[name] = box
    return _spec(boxes, options)


def loop(options, *agents):
    if not agents:
        raise ValueError("loop: give at least one agent")
    over = options.get("over")
    if not isinstance(over, str) or not over.endswith("[]"):
        raise ValueError('loop: `over` is the `[]` reference every agent fans out over, for example "input.items[]"')
    if options.get("check") is None:
        raise ValueError("loop: `check` is the box that checks every agent's item at each path")
    alias = _or(options.get("as"), "item")
    boxes = {}
    built = []
    for agent in agents:
        name, box = _named("loop", agent)
        full = _defined(
            {
                "agent": "flow:worker",
                "model": options.get("model"),
                "out": _out(),
                "isolated": True,
                "bound": options.get("rounds"),
                **box,
                "in": {alias: over, **_or(box.get("in"), {})},
            }
        )
        boxes[name] = full
        built.append((name, full))
    gate, box = _gate_of({"name": "check", **options["check"]}, built)
    boxes[gate] = box
    if options.get("reduce") is not None:
        name, reduce = _reduce_of(options["reduce"], [gate])
        boxes[name] = reduce
    return _spec(boxes, options)
