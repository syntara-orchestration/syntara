"""Offline regressions for the explicit syn Syntara QA entry points."""

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[4]


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SEED = load_module(
    "seed_syntara_qa_test_module",
    ROOT / ".agents/skills/create-pr-test-plan/scripts/seed_syntara_qa.py",
)


def status_for(repo: Path, *, branch: str = "feature/qa", worktree: Path | None = None) -> dict:
    return {
        "record": {
            "id": "0123456789",
            "worktree": str(worktree or repo),
            "branch": branch,
            "state": "running",
            "mode": "full",
            "ports": {"ui": 5273, "api": 5274},
            "names": {"database": "syn_0123456789_g1"},
        },
        "processes": [
            {"name": "ui", "alive": True},
            {"name": "api", "alive": True},
        ],
    }


class SynTargetTests(unittest.TestCase):
    def test_explicit_syn_resolves_the_exact_checkout(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            fake_syn = repo / "syn"
            fake_syn.touch()
            responses = iter([json.dumps([status_for(repo)]), "feature/qa"])
            with (
                patch.object(SEED, "syn_status_command", return_value=[str(fake_syn), "status", "--json"]),
                patch.object(SEED, "run_text", side_effect=lambda *_args, **_kwargs: next(responses)),
            ):
                target = SEED.resolve_syn_target(repo)
            self.assertEqual(target["runtime"], "syn")
            self.assertEqual(target["instance_name"], "0123456789")
            self.assertEqual(target["database"], "syn_0123456789_g1")

    def test_syn_refuses_a_status_record_for_another_checkout(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            other = repo / "other-checkout"
            other.mkdir()
            fake_syn = repo / "syn"
            fake_syn.touch()
            responses = iter([json.dumps([status_for(repo, worktree=other)]), "feature/qa"])
            with (
                patch.object(SEED, "syn_status_command", return_value=[str(fake_syn), "status", "--json"]),
                patch.object(SEED, "run_text", side_effect=lambda *_args, **_kwargs: next(responses)),
            ):
                with self.assertRaisesRegex(SEED.PreflightError, "no instance for checkout"):
                    SEED.resolve_syn_target(repo)

    def test_syn_refuses_branch_mismatch(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            fake_syn = repo / "syn"
            fake_syn.touch()
            responses = iter([json.dumps([status_for(repo, branch="feature/other")]), "feature/qa"])
            with (
                patch.object(SEED, "syn_status_command", return_value=[str(fake_syn), "status", "--json"]),
                patch.object(SEED, "run_text", side_effect=lambda *_args, **_kwargs: next(responses)),
            ):
                with self.assertRaisesRegex(SEED.PreflightError, "branch does not match"):
                    SEED.resolve_syn_target(repo)


class EntrypointTests(unittest.TestCase):
    def test_seed_helper_reports_a_missing_syn(self) -> None:
        with patch.dict(SEED.os.environ, {}, clear=True), patch.object(
            SEED.shutil, "which", return_value=None
        ):
            with self.assertRaisesRegex(SEED.PreflightError, "Cannot find syn"):
                SEED.syn_status_command(Path("/nonexistent-checkout"))

    def test_seed_helper_falls_back_to_the_repo_make_target(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            (repo / "Makefile").write_text("syn:\n\t@echo status\n", encoding="utf-8")
            with (
                patch.dict(SEED.os.environ, {}, clear=True),
                patch.object(
                    SEED.shutil,
                    "which",
                    side_effect=lambda name: "/usr/bin/make" if name == "make" else None,
                ),
            ):
                command = SEED.syn_status_command(repo)
            self.assertEqual(command[:4], ["make", "-s", "-C", str(repo)])
            self.assertIn("ARGS=status --json", command)

    def test_seed_entry_point_defaults_to_syn_and_rejects_unknown_selection(self) -> None:
        self.assertEqual(SEED.build_parser().parse_args([]).runtime, "syn")
        self.assertEqual(SEED.build_parser().parse_args(["--runtime", "syn"]).runtime, "syn")
        with self.assertRaises(SystemExit):
            SEED.build_parser().parse_args(["--runtime", "legacy"])

    def test_fixture_database_override_mismatch_is_rejected_before_connecting(self) -> None:
        target = {
            "instance_name": "0123456789",
            "mode": "full",
            "database": "syn_0123456789_g1",
        }
        with patch.object(SEED, "resolve_syn_target", return_value=target), patch.object(
            SEED.socket, "create_connection", side_effect=AssertionError("must not connect")
        ):
            with self.assertRaisesRegex(SEED.PreflightError, "does not match"):
                SEED.resolve_database_port(Path("/checkout"), "syn_wrong_g1")


if __name__ == "__main__":
    unittest.main()
