#!/usr/bin/env python3
"""Run shared Syntara QA fixtures from the installed QA skill catalog."""

from __future__ import annotations

import argparse
import asyncio
import importlib.util
import inspect
import re
import stat
import sys
from pathlib import Path
from types import ModuleType

sys.dont_write_bytecode = True

FIXTURE_DIRECTORY = Path(__file__).resolve().parent.parent / "fixtures" / "syntara"
FIXTURE_NAME = re.compile(r"qa_[a-z0-9_]+\Z")


def load_fixture(name: str) -> ModuleType:
    if FIXTURE_NAME.fullmatch(name) is None:
        raise ValueError(f"Invalid shared QA fixture name: {name!r}")
    path = FIXTURE_DIRECTORY / f"{name}.py"
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f"Shared QA fixture {name!r} is not a regular file")

    spec = importlib.util.spec_from_file_location(f"syntara_qa_fixture_{name}", path)
    if spec is None or spec.loader is None:
        raise ValueError(f"Could not load shared QA fixture {name!r}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    if not inspect.iscoroutinefunction(getattr(module, "seed", None)):
        raise ValueError(f"Shared QA fixture {name!r} must define async def seed(connection)")
    return module


async def run_fixtures(names: list[str]) -> int:
    backend_src = Path.cwd() / "src"
    if (backend_src / "syntara").is_dir():
        sys.path.insert(0, str(backend_src))
    from syntara.core.database.session import engine

    loaded = [(name, load_fixture(name)) for name in names]
    async with engine.begin() as connection:
        for name, module in loaded:
            await module.seed(connection)
    print(f"shared_fixtures_applied={','.join(names)}", flush=True)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run named shared Syntara QA fixtures in one database transaction."
    )
    parser.add_argument("--seeder", action="append", required=True)
    return parser


def main() -> int:
    args = build_parser().parse_args()
    if len(args.seeder) != len(set(args.seeder)):
        print("shared QA fixture names must be unique", file=sys.stderr)
        return 2
    try:
        return asyncio.run(run_fixtures(args.seeder))
    except Exception as exc:
        print(
            f"shared Syntara QA fixture run failed ({type(exc).__name__}); no fixture changes were committed",
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
