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
    ROOT / ".agents/skills/my-qa-test-plan/scripts/seed_syntara_qa.py",
)
LOGIN = load_module(
    "prepare_browser_login_test_module",
    ROOT / ".agents/skills/my-qa-pr-run/scripts/prepare_browser_login.py",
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
            "names": {"database": "syn2_0123456789_g1"},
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
                patch.object(SEED, "find_syn", return_value=fake_syn),
                patch.object(SEED, "run_text", side_effect=lambda *_args, **_kwargs: next(responses)),
            ):
                target = SEED.resolve_syn_target(repo)
            self.assertEqual(target["runtime"], "syn")
            self.assertEqual(target["instance_name"], "0123456789")
            self.assertEqual(target["database"], "syn2_0123456789_g1")

    def test_syn_refuses_a_status_record_for_another_checkout(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            other = repo / "other-checkout"
            other.mkdir()
            fake_syn = repo / "syn"
            fake_syn.touch()
            responses = iter([json.dumps([status_for(repo, worktree=other)]), "feature/qa"])
            with (
                patch.object(SEED, "find_syn", return_value=fake_syn),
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
                patch.object(SEED, "find_syn", return_value=fake_syn),
                patch.object(SEED, "run_text", side_effect=lambda *_args, **_kwargs: next(responses)),
            ):
                with self.assertRaisesRegex(SEED.PreflightError, "branch does not match"):
                    SEED.resolve_syn_target(repo)


class EntrypointTests(unittest.TestCase):
    def test_seed_helper_finds_the_installed_syn_launcher(self) -> None:
        with patch.dict(SEED.os.environ, {}, clear=True), patch.object(
            SEED.shutil, "which", return_value=None
        ):
            self.assertEqual(SEED.find_syn(), ROOT / "bin/syn")

    def test_both_entry_points_default_to_syn_and_reject_syn2_selection(self) -> None:
        self.assertEqual(SEED.build_parser().parse_args([]).runtime, "syn")
        self.assertEqual(LOGIN.build_parser().parse_args([]).runtime, "syn")
        self.assertEqual(SEED.build_parser().parse_args(["--runtime", "syn"]).runtime, "syn")
        self.assertEqual(LOGIN.build_parser().parse_args(["--runtime", "syn"]).runtime, "syn")
        with self.assertRaises(SystemExit):
            SEED.build_parser().parse_args(["--runtime", "syn2"])
        with self.assertRaises(SystemExit):
            LOGIN.build_parser().parse_args(["--runtime", "syn2"])

    def test_fixture_database_override_mismatch_is_rejected_before_connecting(self) -> None:
        target = {
            "instance_name": "0123456789",
            "mode": "full",
            "database": "syn2_0123456789_g1",
        }
        with patch.object(SEED, "resolve_syn_target", return_value=target), patch.object(
            SEED.socket, "create_connection", side_effect=AssertionError("must not connect")
        ):
            with self.assertRaisesRegex(SEED.PreflightError, "does not match"):
                SEED.resolve_database_port(Path("/checkout"), "syn2_wrong_g1")

    def test_browser_login_requires_exact_local_origin(self) -> None:
        self.assertEqual(LOGIN._validate_origin("http://localhost:5273/"), "http://localhost:5273")
        with self.assertRaises(LOGIN.HandoffError):
            LOGIN._validate_origin("http://127.0.0.1:5273")
        with self.assertRaises(LOGIN.HandoffError):
            LOGIN._validate_origin("http://localhost:5273/?wrong=origin")

    def test_browser_login_refuses_a_different_local_port_before_reading_secret(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            backend = repo / "backend"
            backend.mkdir()
            (backend / "pyproject.toml").touch()
            with (
                patch.object(LOGIN, "_run_git", return_value="feature/qa"),
                patch.object(LOGIN, "resolve_syn_target", return_value={"mode": "full", "ui_port": 5273}),
                patch.object(LOGIN, "_read_secret", side_effect=AssertionError("must not read credentials")),
            ):
                with self.assertRaisesRegex(LOGIN.HandoffError, "origin does not match"):
                    LOGIN._prepare(repo, "feature/qa", "http://localhost:5274", 60)

    def test_browser_login_script_checks_origin_before_credentials(self) -> None:
        script = LOGIN._login_script("http://localhost:5273", "not-a-real-secret")
        self.assertIn("window.location.origin !== expectedOrigin", script)
        self.assertIn("http://localhost:5273", script)
        self.assertLess(
            script.index("window.location.origin !== expectedOrigin"),
            script.index("setInputValue(username"),
        )


if __name__ == "__main__":
    unittest.main()
