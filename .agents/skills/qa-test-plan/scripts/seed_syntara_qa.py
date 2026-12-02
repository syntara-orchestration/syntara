#!/usr/bin/env python3
"""Seed named Syntara QA fixtures and verify the app remains ready for manual QA."""

from __future__ import annotations

import argparse
import errno
import json
import os
import re
import shlex
import shutil
import socket
import ssl
import stat
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

SYN_DATABASE_PORT = 41432
SYN_DATABASE_NAME = re.compile(r"^syn_[0-9a-f]{10}_g\d+$")

DATABASE_PREFLIGHT = r"""
import asyncio
import sys
from sqlalchemy import text
from syntara.core.database.session import engine

async def main():
    async with engine.connect() as connection:
        await connection.execute(text("SET TRANSACTION READ ONLY"))
        row = (await connection.execute(
            text("SELECT current_database(), inet_server_port()")
        )).one()
    expected_database = sys.argv[1]
    if row[0] != expected_database:
        raise SystemExit(
            f"Connected to database {row[0]!r}; expected {expected_database!r}"
        )
    print(f"database={row[0]} container_port={row[1]}")

asyncio.run(main())
"""

READ_ONLY_VERIFY = r"""
import asyncio
import json
import sys
from sqlalchemy import text
from syntara.core.database.session import engine

async def main():
    query = sys.argv[1]
    expected_rows = int(sys.argv[2])
    async with engine.connect() as connection:
        await connection.execute(text("SET TRANSACTION READ ONLY"))
        result = await connection.execute(text(query))
        rows = [dict(row) for row in result.mappings().all()]
    print(json.dumps(rows, default=str, sort_keys=True))
    if len(rows) != expected_rows:
        raise SystemExit(
            f"Expected {expected_rows} verification rows, got {len(rows)}"
        )

asyncio.run(main())
"""

READ_ONLY_PROBE = r"""
import asyncio
import json
import sys
from sqlalchemy import text
from syntara.core.database.session import engine

async def main():
    query = sys.argv[1]
    expected_rows = int(sys.argv[2])
    async with engine.connect() as connection:
        await connection.execute(text("SET TRANSACTION READ ONLY"))
        result = await connection.execute(text(query))
        rows = [dict(row) for row in result.mappings().fetchmany(expected_rows + 1)]
    print(json.dumps(rows, default=str, sort_keys=True))

asyncio.run(main())
"""

SHARED_FIXTURE_RUNNER = (
    Path(__file__).resolve().parent.parent / "scripts" / "run_syntara_qa_fixture.py"
)
SHARED_FIXTURE_DIRECTORY = (
    Path(__file__).resolve().parent.parent / "fixtures" / "syntara"
)


class PreflightError(RuntimeError):
    """An instance or database precondition was not met."""


def run_text(command: list[str], *, cwd: Path) -> str:
    try:
        result = subprocess.run(command, cwd=cwd, check=True, capture_output=True, text=True)
    except FileNotFoundError as exc:
        raise PreflightError(f"Required command not found: {command[0]}") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout).strip()
        raise PreflightError(
            f"Command failed before seeding: {shlex.join(command)}"
            + (f"\n{detail}" if detail else "")
        ) from exc
    return result.stdout.strip()


def report_elapsed(phase: str, started: float) -> None:
    print(f"{phase}_seconds={time.monotonic() - started:.2f}", flush=True)


def shared_fixture_command(uv: str, names: list[str]) -> list[str] | None:
    present: list[bool] = []
    for name in names:
        fixture_path = SHARED_FIXTURE_DIRECTORY / f"{name}.py"
        try:
            info = fixture_path.lstat()
        except FileNotFoundError:
            present.append(False)
            continue
        if not stat.S_ISREG(info.st_mode):
            raise PreflightError(
                f"Shared fixture {name!r} must be a regular file, not a symlink"
            )
        present.append(True)

    if any(present) and not all(present):
        raise PreflightError(
            "Do not mix shared and Syntara-registered QA seeders in one invocation; "
            "run the shared fixtures together, then run the registered seeders separately"
        )
    if not all(present):
        return None

    return [
        uv,
        "run",
        "--no-sync",
        "python",
        str(SHARED_FIXTURE_RUNNER),
        *[argument for name in names for argument in ("--seeder", name)],
    ]


def discover_repo(requested_repo: Path | None) -> Path:
    if requested_repo is not None:
        repo = requested_repo.resolve()
    else:
        output = run_text(["git", "rev-parse", "--show-toplevel"], cwd=Path.cwd())
        repo = Path(output).resolve()
    if not (repo / "backend" / "src" / "syntara" / "seed" / "__main__.py").is_file():
        raise PreflightError(f"{repo} does not contain the Syntara seed CLI")
    return repo


def syn_status_command(repo: Path) -> list[str]:
    """Return the command that prints syn status for this checkout."""
    configured = os.environ.get("SYN_BIN")
    if configured:
        path = Path(configured).expanduser()
        if not path.is_file():
            raise PreflightError(f"syn script does not exist: {path}")
        return [str(path.resolve()), "status", "--json"]
    makefile = repo / "Makefile"
    if (
        makefile.is_file()
        and shutil.which("make") is not None
        and re.search(r"^syn:", makefile.read_text(encoding="utf-8"), re.MULTILINE) is not None
    ):
        return ["make", "-s", "-C", str(repo), "syn", "ARGS=status --json"]
    installed = shutil.which("syn")
    if installed is not None:
        return [installed, "status", "--json"]
    raise PreflightError(
        "Cannot find syn; set SYN_BIN, add syn to PATH, or run from a checkout with the make syn target"
    )


def resolve_syn_target(repo: Path) -> dict[str, Any]:
    """Resolve the running syn instance for this exact checkout without changing it."""
    try:
        statuses = json.loads(run_text(syn_status_command(repo), cwd=repo))
    except json.JSONDecodeError as exc:
        raise PreflightError("syn status --json did not return valid JSON") from exc
    if not isinstance(statuses, list):
        raise PreflightError("syn status --json did not return an instance list")

    expected_worktree = repo.resolve()
    matches: list[dict[str, Any]] = []
    for status in statuses:
        if not isinstance(status, dict):
            continue
        record = status.get("record")
        if not isinstance(record, dict) or not isinstance(record.get("worktree"), str):
            continue
        try:
            same_worktree = Path(record["worktree"]).resolve() == expected_worktree
        except OSError:
            same_worktree = False
        if same_worktree:
            matches.append(status)
    if len(matches) != 1:
        if not matches:
            raise PreflightError(
                f"syn status has no instance for checkout {expected_worktree}; no seeder was run"
            )
        raise PreflightError(
            f"syn status has multiple instances for checkout {expected_worktree}; no seeder was run"
        )

    status = matches[0]
    record = status["record"]
    branch = run_text(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=repo)
    if branch == "HEAD" or record.get("branch") != branch:
        raise PreflightError(
            "The matching syn instance branch does not match the current checkout; no seeder was run"
        )
    if record.get("state") != "running":
        raise PreflightError(
            f"The matching syn instance is not running; state={record.get('state')!r}"
        )

    mode = record.get("mode")
    if not isinstance(mode, str) or mode not in {"full", "mock"}:
        raise PreflightError("The matching syn instance has an unknown mode")
    processes = status.get("processes")
    if not isinstance(processes, list):
        raise PreflightError("syn status did not report process liveness")
    process_state = {
        entry.get("name"): entry.get("alive")
        for entry in processes
        if isinstance(entry, dict) and isinstance(entry.get("name"), str)
    }
    ports = record.get("ports")
    if not isinstance(ports, dict):
        raise PreflightError("syn status did not report instance ports")

    def require_port(name: str) -> int:
        value = ports.get(name)
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 65535:
            raise PreflightError(f"syn status did not report a valid {name} port")
        return value

    if process_state.get("ui") is not True:
        raise PreflightError("The matching syn UI process is not running")
    ui_port = require_port("ui")
    api_port: int | None = None
    mock_port: int | None = None
    database: str | None = None
    if mode == "full":
        if process_state.get("api") is not True:
            raise PreflightError("The matching syn API process is not running")
        api_port = require_port("api")
        names = record.get("names")
        database = names.get("database") if isinstance(names, dict) else None
        if not isinstance(database, str) or SYN_DATABASE_NAME.fullmatch(database) is None:
            raise PreflightError("syn status did not report a valid instance database name")
    else:
        if process_state.get("mock") is not True:
            raise PreflightError("The matching syn mock API process is not running")
        mock_port = require_port("mock")

    instance_id = record.get("id")
    if not isinstance(instance_id, str) or re.fullmatch(r"[0-9a-f]{10}", instance_id) is None:
        raise PreflightError("syn status did not report a valid instance ID")
    return {
        "runtime": "syn",
        "instance_name": instance_id,
        "branch": branch,
        "mode": mode,
        "ui_port": ui_port,
        "api_port": api_port,
        "mock_port": mock_port,
        "database": database,
    }


def resolve_database_port(
    repo: Path, database_override: str | None
) -> tuple[str, int, str]:
    target = resolve_syn_target(repo)
    if target["mode"] != "full":
        raise PreflightError("Fixture database checks require the matching syn instance to use full mode")
    instance_name = target["instance_name"]
    database = target["database"]
    if database_override is not None and database_override != database:
        raise PreflightError(
            "The requested database does not match the exact syn checkout instance"
        )
    mapped_db_port = SYN_DATABASE_PORT

    try:
        with socket.create_connection(("localhost", mapped_db_port), timeout=2):
            pass
    except OSError as exc:
        if isinstance(exc, PermissionError) or exc.errno in {errno.EACCES, errno.EPERM}:
            raise PreflightError(
                f"Port access to localhost:{mapped_db_port} was denied. "
                f"Retry with permitted local-service access; no seeder was run."
            ) from exc
        raise PreflightError(
            f"Postgres for {instance_name!r} is not accepting connections on "
            f"localhost:{mapped_db_port}; no seeder was run. ({exc})"
        ) from exc
    return instance_name, mapped_db_port, database


def request_status(url: str, *, json_body: dict[str, str] | None = None) -> int:
    """Return an HTTP status without reading or printing response bodies."""
    data = json.dumps(json_body).encode() if json_body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    request = Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
    try:
        if url.startswith("https://"):
            with urlopen(request, timeout=5, context=ssl._create_unverified_context()) as response:
                return response.status
        with urlopen(request, timeout=5) as response:
            return response.status
    except HTTPError as exc:
        exc.close()
        return exc.code
    except (OSError, URLError) as exc:
        raise PreflightError(f"HTTP readiness probe failed for {url}: {exc}") from exc


def check_app_readiness(repo: Path, instance_name: str, database: str) -> None:
    """Check the matching UI and database-backed API endpoints after fixture verification."""
    target = resolve_syn_target(repo)
    if (
        target["instance_name"] != instance_name
        or target["mode"] != "full"
        or target["database"] != database
    ):
        raise PreflightError("The matching syn database instance changed after fixture verification")
    ui_port = target["ui_port"]
    api_port = target["api_port"]

    ui_status = request_status(f"http://localhost:{ui_port}")
    if ui_status != 200:
        raise PreflightError(f"UI readiness probe returned HTTP {ui_status}; expected 200")
    print(f"ui_http={ui_status}")

    api_base = f"https://localhost:{api_port}/api/v1"
    health_status = request_status(f"https://localhost:{api_port}/healthz/ready")
    if health_status != 200:
        raise PreflightError(
            f"syn API readiness probe returned HTTP {health_status}; expected 200"
        )
    print(f"api_health_http={health_status}")
    providers_status = request_status(f"{api_base}/auth/providers")
    if providers_status != 200:
        raise PreflightError(
            f"Auth-provider readiness probe returned HTTP {providers_status}; expected 200. "
            "Inspect API logs and dependency status before diagnosing credentials."
        )
    print(f"auth_providers_http={providers_status}")

    probe_id = uuid.uuid4().hex
    login_status = request_status(
        f"{api_base}/auth/login",
        json_body={
            "username": f"__qa_readiness_{probe_id}__",
            "password": f"invalid-{probe_id}",
        },
    )
    if login_status != 401:
        raise PreflightError(
            f"Dummy login readiness probe returned HTTP {login_status}; expected 401. "
            "Inspect API logs and dependency status; do not treat HTTP 500 as a bad password."
        )
    print(f"dummy_login_http={login_status} (expected 401)")


def validate_read_only_query(query: str) -> None:
    normalized = query.strip()
    if not re.match(r"(?is)^(select|with)\b", normalized):
        raise PreflightError("--verify-sql must start with SELECT or WITH")
    if ";" in normalized.rstrip(";"):
        raise PreflightError("--verify-sql must contain only one SQL statement")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Resolve the current Syntara syn database, check fixture rows before seeding, "
            "run named shared or registered QA seeders when needed, verify with a read-only SELECT, "
            "and check readiness. "
            "Use --check-only for a no-seed readiness recheck."
        )
    )
    parser.add_argument("--repo", type=Path, help="Syntara repository root; defaults to the current Git checkout")
    parser.add_argument("--runtime", choices=("syn",), default="syn", help=argparse.SUPPRESS)
    parser.add_argument(
        "--seeder",
        action="append",
        help="qa_* shared fixture or Syntara-registered seeder; repeat for more fixtures",
    )
    parser.add_argument(
        "--verify-sql",
        help="Single SELECT/WITH query filtered to the exact fixture states and safe fields",
    )
    parser.add_argument("--expect-rows", type=int, help="Expected number of rows from --verify-sql")
    parser.add_argument(
        "--database",
        help=(
            "Expected database name; defaults to the exact checkout database"
        ),
    )
    parser.add_argument("--dry-run", action="store_true", help="Resolve and display the target without seeding")
    parser.add_argument(
        "--check-only",
        action="store_true",
        help="Verify branch DB, UI, and auth readiness without running seeders",
    )
    return parser


def main() -> int:
    args = build_parser().parse_args()
    try:
        repo = discover_repo(args.repo)
        if args.check_only:
            if args.seeder or args.verify_sql is not None or args.expect_rows is not None or args.dry_run:
                raise PreflightError("--check-only cannot be combined with seeding or --dry-run options")
            instance_name, db_port, database = resolve_database_port(repo, args.database)
            backend = repo / "backend"
            uv = os.environ.get("UV_BIN") or shutil.which("uv")
            if uv is None:
                raise PreflightError("Cannot find uv; add it to PATH or set UV_BIN")
            environment = os.environ.copy()
            environment["APP_DB_PORT"] = str(db_port)
            environment["APP_DB_HOST"] = "127.0.0.1"
            environment["APP_DB_NAME"] = database
            preflight = [uv, "run", "--no-sync", "python", "-c", DATABASE_PREFLIGHT, database]
            print(f"repo={repo}", flush=True)
            print("runtime=syn", flush=True)
            print(f"branch_instance={instance_name}", flush=True)
            print(f"APP_DB_PORT={db_port}", flush=True)
            preflight_started = time.monotonic()
            subprocess.run(preflight, cwd=backend, env=environment, check=True)
            report_elapsed("database_preflight", preflight_started)
            print("runtime_readiness_verification:", flush=True)
            readiness_started = time.monotonic()
            check_app_readiness(repo, instance_name, database)
            report_elapsed("runtime_readiness", readiness_started)
            return 0

        if not args.seeder:
            raise PreflightError("At least one --seeder is required unless using --check-only")
        if args.verify_sql is None:
            raise PreflightError("--verify-sql is required when running seeders")
        if args.expect_rows is None:
            raise PreflightError("--expect-rows is required when running seeders")
        if args.expect_rows < 0:
            raise PreflightError("--expect-rows must be zero or greater")
        invalid_seeders = [name for name in args.seeder if re.fullmatch(r"qa_[a-z0-9_]+", name) is None]
        if invalid_seeders:
            raise PreflightError(
                f"Only narrowly scoped qa_* fixture seeders are allowed: {invalid_seeders}"
            )
        validate_read_only_query(args.verify_sql)
        instance_name, db_port, database = resolve_database_port(repo, args.database)
        backend = repo / "backend"
        uv = os.environ.get("UV_BIN") or shutil.which("uv")
        if uv is None:
            raise PreflightError("Cannot find uv; add it to PATH or set UV_BIN")

        environment = os.environ.copy()
        environment["APP_DB_PORT"] = str(db_port)
        environment["APP_DB_HOST"] = "127.0.0.1"
        environment["APP_DB_NAME"] = database
        seed = shared_fixture_command(uv, args.seeder)
        if seed is None:
            seed = [uv, "run", "--no-sync", "python", "-m", "syntara.seed", "--only", *args.seeder]
        preflight = [uv, "run", "--no-sync", "python", "-c", DATABASE_PREFLIGHT, database]
        print(f"repo={repo}", flush=True)
        print("runtime=syn", flush=True)
        print(f"branch_instance={instance_name}", flush=True)
        print(f"APP_DB_PORT={db_port}", flush=True)
        preflight_started = time.monotonic()
        subprocess.run(preflight, cwd=backend, env=environment, check=True)
        report_elapsed("database_preflight", preflight_started)

        probe = [
            uv,
            "run",
            "--no-sync",
            "python",
            "-c",
            READ_ONLY_PROBE,
            args.verify_sql,
            str(args.expect_rows),
        ]
        if args.dry_run:
            seed_env = f"APP_DB_PORT={db_port}"
            seed_env += f" APP_DB_HOST=127.0.0.1 APP_DB_NAME={shlex.quote(database)}"
            print(f"dry_run_seed_command={seed_env} {shlex.join(seed)}", flush=True)
            print(f"dry_run_verification=read-only SELECT; expected_rows={args.expect_rows}", flush=True)
            return 0

        print("pre_seed_read_only_verification:", flush=True)
        probe_started = time.monotonic()
        probed = subprocess.run(
            probe,
            cwd=backend,
            env=environment,
            check=False,
            capture_output=True,
            text=True,
        )
        report_elapsed("pre_seed_verification", probe_started)
        if probed.returncode != 0:
            if probed.stdout.strip():
                print(probed.stdout.strip(), file=sys.stderr)
            if probed.stderr.strip():
                print(probed.stderr.strip(), file=sys.stderr)
            return probed.returncode
        try:
            existing_rows = json.loads(probed.stdout)
        except json.JSONDecodeError as exc:
            raise PreflightError("Pre-seed verification did not return valid JSON rows") from exc
        if not isinstance(existing_rows, list):
            raise PreflightError("Pre-seed verification did not return a row list")
        print(json.dumps(existing_rows, default=str, sort_keys=True), flush=True)

        verify = [
            uv,
            "run",
            "--no-sync",
            "python",
            "-c",
            READ_ONLY_VERIFY,
            args.verify_sql,
            str(args.expect_rows),
        ]
        if len(existing_rows) == args.expect_rows:
            print(
                f"seed_skipped=fixture_state_already_matches ({len(existing_rows)} rows)",
                flush=True,
            )
        else:
            seed_env = f"APP_DB_PORT={db_port}"
            seed_env += f" APP_DB_HOST=127.0.0.1 APP_DB_NAME={shlex.quote(database)}"
            print(f"seed_command={seed_env} {shlex.join(seed)}", flush=True)
            seed_started = time.monotonic()
            seeded = subprocess.run(seed, cwd=backend, env=environment, check=False)
            report_elapsed("seeding", seed_started)
            if seeded.returncode != 0:
                return seeded.returncode
            print("read_only_verification:", flush=True)
            verify_started = time.monotonic()
            verified = subprocess.run(verify, cwd=backend, env=environment, check=False)
            report_elapsed("post_seed_verification", verify_started)
            if verified.returncode != 0:
                return verified.returncode

        print("post_seed_runtime_verification:", flush=True)
        readiness_started = time.monotonic()
        check_app_readiness(repo, instance_name, database)
        report_elapsed("runtime_readiness", readiness_started)
        return 0
    except (OSError, PreflightError, subprocess.CalledProcessError) as exc:
        print(f"seed_syntara_qa: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
