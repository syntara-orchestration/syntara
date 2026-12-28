"""Conservatively project a filter input to the subtrees a program can read.

A filter often inspects one payload field while the message carries a large
document. Passing the whole document to native CEL converts every value, which
costs time proportional to the message size. This module reads the compiler's
checked AST and records only the static paths the expression can reach. Dynamic
roots, whole-value uses and shadowing fall back to the full input so projection
never changes a filter's outcome.
"""

from dataclasses import dataclass, field
from typing import Any

_INPUT = "input"
_PAYLOAD = "payload"
_VALUE = "value"
_CLOUDEVENTS = "cloudevents"
_DATA = "data"
_SMALL_ROOTS = frozenset({"headers", "key", "metadata"})
_PAYLOAD_SCALARS = frozenset({"state", "error_code"})
_ROOT_LENGTH = 2
_CHILD_LENGTH = 3


@dataclass(frozen=True, slots=True)
class FilterProjection:
    """Which parts of the CEL ``input`` a compiled expression can observe."""

    full: bool = False
    payload_referenced: bool = False
    payload_full: bool = False
    payload_keys: frozenset[str] = frozenset()
    cloudevents_referenced: bool = False
    cloudevents_full: bool = False
    cloudevents_data_full: bool = False
    cloudevents_data_keys: frozenset[str] = frozenset()

    @classmethod
    def everything(cls) -> "FilterProjection":
        """Return a projection that keeps every value, used when analysis cannot prove a subset."""
        return cls(full=True)


@dataclass
class _Scan:
    """Mutable accumulator while walking one checked expression."""

    full: bool = False
    payload_referenced: bool = False
    payload_full: bool = False
    payload_keys: set[str] = field(default_factory=set)
    cloudevents_referenced: bool = False
    cloudevents_full: bool = False
    cloudevents_data_full: bool = False
    cloudevents_data_keys: set[str] = field(default_factory=set)


def _static_path(node: dict[str, Any], shadowed: frozenset[str]) -> tuple[str, ...] | None:
    """Return a fully static ``input.a.b`` path, or ``None`` when any step is dynamic."""
    if "ident_expr" in node:
        name = node["ident_expr"]["name"].lstrip(".")
        return (_INPUT,) if name == _INPUT and name not in shadowed else None
    if "select_expr" in node:
        select = node["select_expr"]
        base = _static_path(select["operand"], shadowed)
        return None if base is None else (*base, select["field"])
    if "call_expr" in node:
        call = node["call_expr"]
        args = call.get("args", [])
        if call.get("function") == "_[_]" and len(args) == _ROOT_LENGTH:
            base = _static_path(args[0], shadowed)
            index = args[1].get("const_expr", {}).get("string_value")
            if base is not None and isinstance(index, str):
                return (*base, index)
    return None


def _record_payload(scan: _Scan, path: tuple[str, ...]) -> None:
    scan.payload_referenced = True
    if len(path) == _ROOT_LENGTH:
        scan.payload_full = True
    elif path[2] == _VALUE:
        if len(path) == _CHILD_LENGTH:
            scan.payload_full = True
        else:
            scan.payload_keys.add(path[3])
    elif path[2] not in _PAYLOAD_SCALARS:
        scan.payload_full = True


def _record_cloudevents(scan: _Scan, path: tuple[str, ...]) -> None:
    scan.cloudevents_referenced = True
    if len(path) == _ROOT_LENGTH:
        scan.cloudevents_full = True
    elif path[2] == _DATA:
        if len(path) == _CHILD_LENGTH:
            scan.cloudevents_data_full = True
        else:
            scan.cloudevents_data_keys.add(path[3])


def _record(scan: _Scan, path: tuple[str, ...]) -> None:
    """Mark the referenced subtree, widening to the whole value on unknown structure."""
    if len(path) == 1:
        scan.full = True
    elif path[1] == _PAYLOAD:
        _record_payload(scan, path)
    elif path[1] == _CLOUDEVENTS:
        _record_cloudevents(scan, path)
    elif path[1] not in _SMALL_ROOTS:
        scan.full = True


def _walk(node: dict[str, Any], shadowed: frozenset[str], scan: _Scan) -> None:  # noqa: C901, PLR0912
    """Visit every node not already covered by a resolved static path."""
    path = _static_path(node, shadowed)
    if path is not None:
        _record(scan, path)
        return
    if "ident_expr" in node:
        name = node["ident_expr"]["name"].lstrip(".")
        if name == _INPUT and name not in shadowed:
            scan.full = True
        return
    if "select_expr" in node:
        _walk(node["select_expr"]["operand"], shadowed, scan)
        return
    if "call_expr" in node:
        call = node["call_expr"]
        target = call.get("target")
        if target is not None:
            _walk(target, shadowed, scan)
        for arg in call.get("args", []):
            _walk(arg, shadowed, scan)
        return
    if "comprehension_expr" in node:
        comprehension = node["comprehension_expr"]
        _walk(comprehension["iter_range"], shadowed, scan)
        names = (comprehension.get("iter_var"), comprehension.get("iter_var2"), comprehension.get("accu_var"))
        inner = shadowed | frozenset(name for name in names if name)
        for name in ("accu_init", "loop_condition", "loop_step", "result"):
            _walk(comprehension[name], inner, scan)
        return
    if "list_expr" in node:
        for item in node["list_expr"].get("elements", []):
            _walk(item, shadowed, scan)
        return
    if "struct_expr" in node:
        for entry in node["struct_expr"].get("entries", []):
            if "map_key" in entry:
                _walk(entry["map_key"], shadowed, scan)
            _walk(entry["value"], shadowed, scan)


def projection_from_root(root: dict[str, Any]) -> FilterProjection:
    """Derive a conservative projection from a checked expression's root node."""
    scan = _Scan()
    _walk(root, frozenset(), scan)
    if scan.full:
        return FilterProjection.everything()
    return FilterProjection(
        payload_referenced=scan.payload_referenced,
        payload_full=scan.payload_full,
        payload_keys=frozenset(scan.payload_keys),
        cloudevents_referenced=scan.cloudevents_referenced,
        cloudevents_full=scan.cloudevents_full,
        cloudevents_data_full=scan.cloudevents_data_full,
        cloudevents_data_keys=frozenset(scan.cloudevents_data_keys),
    )


def _prune_mapping(value: dict[str, Any], keys: frozenset[str]) -> dict[str, Any]:
    return {key: value[key] for key in keys if key in value}


def _project_payload(result: dict[str, Any], projection: FilterProjection) -> None:
    payload = result.get("payload")
    if not isinstance(payload, dict):
        return
    if not projection.payload_referenced:
        result.pop("payload", None)
    elif projection.payload_full or "value" not in payload:
        return
    elif not projection.payload_keys:
        result["payload"] = {key: item for key, item in payload.items() if key != _VALUE}
    elif isinstance(payload[_VALUE], dict):
        result["payload"] = {**payload, _VALUE: _prune_mapping(payload[_VALUE], projection.payload_keys)}


def _project_cloudevents(result: dict[str, Any], projection: FilterProjection) -> None:
    cloud = result.get("cloudevents")
    if cloud is None:
        return
    if not projection.cloudevents_referenced:
        result["cloudevents"] = None
    elif projection.cloudevents_full or projection.cloudevents_data_full or _DATA not in cloud:
        return
    elif not projection.cloudevents_data_keys:
        result["cloudevents"] = {key: item for key, item in cloud.items() if key != _DATA}
    elif isinstance(cloud[_DATA], dict):
        result["cloudevents"] = {
            **cloud,
            _DATA: _prune_mapping(cloud[_DATA], projection.cloudevents_data_keys),
        }


def apply_projection(data: dict[str, Any], projection: FilterProjection) -> dict[str, Any]:
    """Return ``data`` pruned to ``projection`` without copying referenced leaf values."""
    if projection.full:
        return data
    result = dict(data)
    _project_payload(result, projection)
    _project_cloudevents(result, projection)
    return result
