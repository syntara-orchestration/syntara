"""Canonical loop-iteration Temporal IDs.

A node outside any loop keeps its canvas ID. Inside one or more loops the
Temporal activity ID is the canvas ID plus one ``_iter_{n}`` suffix per
enclosing loop, outermost first.

Loop *control* activities always append their own ``current_index`` after any
enclosing-loop indices (see ``loop_control_activity_id``).

The Approvals API ``approval_node_id`` stays the canvas ID. Iteration identity
for approval rows is ``loop_iteration_path`` (the same index chain).

Examples::

    approval                    # no loop
    approval_iter_3             # single loop, Temporal id, index 3
    approval_iter_1_iter_0      # outer index 1, inner index 0
    outer_iter_0                # top-level loop control, index 0
    inner_iter_1_iter_0         # nested loop control, outer 1, inner 0

``workflow.patched`` keeps in-flight executions on pre-upgrade Temporal IDs
(canvas IDs for ordinary loop-body activities and approvals; own index only for
nested loop control). Parsers also accept legacy ``#iter-N`` row IDs.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any

from temporalio import workflow

from syntara.workflow_core.utils.http_activity_ids import (
    http_occurrence_id,
    parse_http_occurrence_id,
    split_http_retry_id,
)

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

HTTP_EP_CALLBACK_PATCH = "http-ep-callback-v1"
LOOP_ITERATION_UNIQUE_IDS_PATCH = "loop-iteration-unique-ids"
RETRY_LOOP_RECORD_ACTIVITY_PREFIX = "__retry_loop_record__:"


def retry_loop_record_activity_id(loop_node_id: str) -> str:
    """Return a reserved activity ID used to sync one restored logical loop row."""
    return f"{RETRY_LOOP_RECORD_ACTIVITY_PREFIX}{loop_node_id}"


def retry_loop_record_node_id(activity_id: str) -> str | None:
    """Return the logical loop ID for a loop-record restore activity ID."""
    if not activity_id.startswith(RETRY_LOOP_RECORD_ACTIVITY_PREFIX):
        return None
    node_id = activity_id.removeprefix(RETRY_LOOP_RECORD_ACTIVITY_PREFIX)
    return node_id or None


def use_unique_loop_iteration_ids() -> bool:
    """Return True for new executions; False when replaying pre-patch history.

    Outside a Temporal workflow (unit tests) this returns True so helpers
    exercise the unique-id path by default.
    """
    if not workflow.in_workflow():
        return True
    return workflow.patched(LOOP_ITERATION_UNIQUE_IDS_PATCH)


_LOOP_ITERATION_SUFFIX_PATTERN = r"(?:_iter_|#iter-)\d+"
_LOOP_ITER_CHAIN_RE = re.compile(rf"(?:{_LOOP_ITERATION_SUFFIX_PATTERN})+$")
_LOOP_ITER_CAPTURE_RE = re.compile(r"(?:_iter_|#iter-)(\d+)$")


def strip_loop_iteration_suffixes(activity_id: str) -> str:
    """Return the canvas node ID, removing trailing canonical or legacy suffixes."""
    if occurrence := parse_http_occurrence_id(activity_id):
        return occurrence[0]
    return _LOOP_ITER_CHAIN_RE.sub("", split_http_retry_id(activity_id)[0])


def innermost_iteration_index(activity_id: str) -> int | None:
    """Return the last iteration index, or None if the ID has no iteration suffix."""
    if occurrence := parse_http_occurrence_id(activity_id):
        return occurrence[1][-1] if occurrence[1] else None
    match = _LOOP_ITER_CAPTURE_RE.search(split_http_retry_id(activity_id)[0])
    return int(match.group(1)) if match else None


def iteration_indices(activity_id: str) -> list[int]:
    """Return every loop index in a canonical or legacy activity ID, outermost first."""
    if occurrence := parse_http_occurrence_id(activity_id):
        return occurrence[1]
    return [int(value) for value in re.findall(r"(?:_iter_|#iter-)(\d+)", split_http_retry_id(activity_id)[0])]


def loop_iteration_path(activity_id: str) -> list[int]:
    """Return trailing loop indices from a canonical or legacy activity ID."""
    if occurrence := parse_http_occurrence_id(activity_id):
        return occurrence[1]
    activity_id = split_http_retry_id(activity_id)[0]
    base = strip_loop_iteration_suffixes(activity_id)
    suffix = activity_id[len(base) :]
    return [int(index) for index in re.findall(r"(?:_iter_|#iter-)(\d+)", suffix)]


def join_loop_iteration_id(node_id: str, indices: Sequence[int]) -> str:
    """Build ``{node_id}_iter_{i0}_iter_{i1}...`` (empty indices → canvas ID)."""
    if not indices:
        return node_id
    return node_id + "".join(f"_iter_{i}" for i in indices)


def canonical_loop_iteration_id(activity_id: str) -> str:
    """Normalize a legacy ``#iter-N`` ID to the canonical ``_iter_N`` form."""
    if parse_http_occurrence_id(activity_id):
        return split_http_retry_id(activity_id)[0]
    return join_loop_iteration_id(strip_loop_iteration_suffixes(activity_id), loop_iteration_path(activity_id))


def legacy_loop_iteration_id(activity_id: str) -> str:
    """Return the legacy activity-name form for a canonical or legacy occurrence ID."""
    base = strip_loop_iteration_suffixes(activity_id)
    return base + "".join(f"#iter-{index}" for index in loop_iteration_path(activity_id))


def loop_iteration_id_aliases(activity_id: str) -> tuple[str, ...]:
    """Return exact canonical and legacy IDs for the same loop occurrence."""
    canonical_id = canonical_loop_iteration_id(activity_id)
    legacy_id = legacy_loop_iteration_id(canonical_id)
    if occurrence := parse_http_occurrence_id(canonical_id):
        node_id, path = occurrence
        # Legacy IDs cannot identify occurrences of an authored suffix reliably.
        if strip_loop_iteration_suffixes(node_id) == node_id and not node_id.startswith("__internal__"):
            return tuple(dict.fromkeys((canonical_id, join_loop_iteration_id(node_id, path), legacy_id)))
        return (canonical_id,)
    return (canonical_id, legacy_id) if canonical_id != legacy_id else (canonical_id,)


def loop_index_chain(
    node_id: str,
    loop_body_map: Mapping[str, str],
    node_control_data: Mapping[str, Mapping[str, Any]],
) -> list[int]:
    """Return enclosing-loop ``current_index`` values, outermost first.

    Walks ``loop_body_map`` from ``node_id`` toward outer loops. A visited set
    stops cycles. Missing control data counts as index 0.
    """
    indices: list[int] = []
    seen: set[str] = set()
    parent_loop_id = loop_body_map.get(node_id)
    while parent_loop_id is not None and parent_loop_id not in seen:
        seen.add(parent_loop_id)
        control = node_control_data.get(parent_loop_id, {})
        raw = control.get("current_index", 0)
        indices.append(0 if raw is None else int(raw))
        parent_loop_id = loop_body_map.get(parent_loop_id)
    indices.reverse()
    return indices


def approval_temporal_activity_id(
    node_id: str,
    loop_body_map: Mapping[str, str],
    node_control_data: Mapping[str, Mapping[str, Any]],
) -> str:
    """Temporal activity ID for an approval node.

    New executions use the loop-index chain. Pre-patch in-flight executions
    keep the canvas node ID so replay matches history.
    """
    if not use_unique_loop_iteration_ids():
        return node_id
    return join_loop_iteration_id(node_id, loop_index_chain(node_id, loop_body_map, node_control_data))


def loop_body_temporal_activity_id(
    node_id: str,
    loop_body_map: Mapping[str, str],
    node_control_data: Mapping[str, Mapping[str, Any]],
) -> str:
    """Temporal ID for an ordinary activity, including its full loop path.

    Histories created before the unique-ID patch keep the canvas ID so replay
    schedules the same Temporal command.
    """
    if not use_unique_loop_iteration_ids():
        return node_id
    path = loop_index_chain(node_id, loop_body_map, node_control_data)
    return join_loop_iteration_id(node_id, path)


def loop_control_activity_id(
    node_id: str,
    current_index: int,
    loop_body_map: Mapping[str, str],
    node_control_data: Mapping[str, Mapping[str, Any]],
) -> str:
    """Temporal activity ID for a loop control node.

    Top-level loops are ``{node_id}_iter_{current_index}`` on both code paths.
    Nested loops prepend enclosing indices on the new path; pre-patch replay
    uses only ``current_index``.
    """
    if use_unique_loop_iteration_ids():
        enclosing = loop_index_chain(node_id, loop_body_map, node_control_data)
        return join_loop_iteration_id(node_id, [*enclosing, current_index])
    return join_loop_iteration_id(node_id, [current_index])


def _is_iteration_suffix(remainder: str) -> bool:
    return _LOOP_ITER_CHAIN_RE.fullmatch(remainder) is not None


def http_temporal_activity_id(
    node_id: str,
    loop_body_map: Mapping[str, str],
    node_control_data: Mapping[str, Mapping[str, Any]],
) -> str:
    """Build the HTTP ID used for dispatch and restoration of its occurrence."""
    return http_occurrence_id(node_id, loop_index_chain(node_id, loop_body_map, node_control_data))


def matches_loop_iteration_id(stored_id: str, canvas_or_activity_id: str) -> bool:
    """Return True if ``stored_id`` is this canvas node or a loop-iteration ID for it.

    Matches suffixed stored ids against a canvas query, and legacy canvas stored
    ids against a suffixed query (pre-upgrade rows expired after deploy).
    """
    stored_id = split_http_retry_id(stored_id)[0]
    canvas_or_activity_id = split_http_retry_id(canvas_or_activity_id)[0]
    if stored_id == canvas_or_activity_id:
        return True
    if occurrence := parse_http_occurrence_id(stored_id):
        return canvas_or_activity_id == occurrence[0]
    if occurrence := parse_http_occurrence_id(canvas_or_activity_id):
        return stored_id == occurrence[0]
    if stored_id.startswith(canvas_or_activity_id) and _is_iteration_suffix(stored_id[len(canvas_or_activity_id) :]):
        return True
    return canvas_or_activity_id.startswith(stored_id) and _is_iteration_suffix(canvas_or_activity_id[len(stored_id) :])
