"""Cross-module seeding state.

Holds the ``strict_mode_context_var`` ContextVar shared between the seeder
runner (:mod:`syntara.core.seed`) and individual seeders (e.g.
:mod:`syntara.workflows.seed_builtin`). It lives in its own leaf module so
domain seeders can read it without importing the runner — which would create
an import cycle, since the runner registers the seeders.
"""

from __future__ import annotations

from contextvars import ContextVar

# Set by run_seeders for the duration of a seed pass. Seeders that can degrade
# gracefully (e.g. a Temporal sync) read it to decide whether to raise instead.
strict_mode_context_var: ContextVar[bool] = ContextVar("seed_strict_mode", default=False)

# Names from ``run_seeders(..., only=[...])`` as entered on the CLI (not transitive deps).
# ``None`` means a full seed pass (all registered seeders).
explicit_seeders_context_var: ContextVar[frozenset[str] | None] = ContextVar(
    "seed_explicit_seeders",
    default=None,
)

# Active seeder name for the duration of each ``run_seeders`` iteration.
current_seeder_context_var: ContextVar[str | None] = ContextVar(
    "seed_current_seeder",
    default=None,
)
