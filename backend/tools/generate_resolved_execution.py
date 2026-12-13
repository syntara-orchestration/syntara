"""Generate AO's resolved-execution registry document from an SDK registration manifest."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any


def main() -> None:
    """Write a registry binding snapshot for the selected compiled step."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("registration_manifest", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--step-identity", required=True)
    args = parser.parse_args()

    manifest: Any = json.loads(args.registration_manifest.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict) or manifest.get("kind") != "RegistrationManifest":
        parser.error("input must be an SDK RegistrationManifest JSON file")
    steps = manifest.get("steps")
    if not isinstance(steps, dict):
        parser.error("registration manifest has no steps object")

    matches = [
        (revision, step)
        for revision, step in steps.items()
        if isinstance(step, dict) and step.get("stepIdentity") == args.step_identity
    ]
    if len(matches) != 1:
        parser.error(f"expected exactly one compiled step for {args.step_identity!r}; found {len(matches)}")

    revision, step = matches[0]
    schema_digests = step.get("schemaDigests")
    if not isinstance(schema_digests, dict):
        parser.error("compiled step has no schemaDigests object")
    binding = {
        "abi": step.get("abi"),
        "entry_point": step.get("entryPoint"),
        "runtime_kind": "custom-runner",
        "schema_digests": schema_digests,
        "step_identity": args.step_identity,
        "step_revision_id": revision,
    }
    if not all(isinstance(binding[key], str) and binding[key] for key in ("abi", "entry_point")):
        parser.error("compiled step is missing its ABI or entry point")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({"bindings": [binding]}, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
