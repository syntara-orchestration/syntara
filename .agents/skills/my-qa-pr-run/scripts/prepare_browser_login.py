#!/usr/bin/env python3
"""Create a short-lived DevTools script for local Syntara QA login.

The generated script contains the worktree's bootstrap password. Never print
or inspect its contents. Pass only its path to Chrome DevTools MCP and clean
it up immediately after execution.
"""

from __future__ import annotations

import argparse
import json
import os
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "my-qa-test-plan" / "scripts"))

from seed_syntara_qa import (  # noqa: E402
    PreflightError,
    resolve_syn_target,
    run_text,
)

TEMP_PREFIX = "syn-qa-login-"
MAX_SECRET_BYTES = 4096
DEFAULT_TTL_SECONDS = 180


class HandoffError(RuntimeError):
    """A safe precondition for preparing the local browser handoff failed."""


def _run_git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", *args], cwd=repo, check=True, capture_output=True, text=True
    )
    return result.stdout.strip()


def _validate_origin(value: str) -> str:
    parsed = urlsplit(value)
    try:
        port = parsed.port
    except ValueError as exc:
        raise HandoffError("The local UI origin has an invalid port") from exc
    if (
        parsed.scheme != "http"
        or parsed.hostname != "localhost"
        or port is None
        or parsed.path not in {"", "/"}
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
    ):
        raise HandoffError("The login handoff requires the exact local http://localhost:<port> UI origin")
    return f"http://localhost:{port}"


def _read_secret(secret_path: Path) -> str:
    for parent in (secret_path.parent.parent, secret_path.parent):
        try:
            parent_info = parent.lstat()
        except OSError as exc:
            raise HandoffError("Could not safely inspect the worktree password directory") from exc
        if (
            not stat.S_ISDIR(parent_info.st_mode)
            or parent_info.st_uid != os.geteuid()
            or stat.S_IMODE(parent_info.st_mode) & 0o022
        ):
            raise HandoffError("The worktree password directory is not privately owned")

    try:
        fd = os.open(secret_path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    except OSError as exc:
        raise HandoffError("Could not safely open the worktree admin password file") from exc

    try:
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_size <= 0
            or info.st_size > MAX_SECRET_BYTES
        ):
            raise HandoffError("The worktree admin password file is not a safe private file")
        payload = os.read(fd, MAX_SECRET_BYTES + 1)
        if len(payload) > MAX_SECRET_BYTES:
            raise HandoffError("The worktree admin password file is too large")
        value = payload.decode("utf-8").rstrip("\r\n")
    except (OSError, UnicodeError) as exc:
        raise HandoffError("Could not safely read the worktree admin password file") from exc
    finally:
        os.close(fd)

    if not value or "\x00" in value:
        raise HandoffError("The worktree admin password file is empty or invalid")
    return value


def _login_script(origin: str, password: str) -> str:
    expected_origin = json.dumps(origin)
    encoded_password = json.dumps(password)
    return f"""(async () => {{
  const expectedOrigin = {expected_origin};
  let passwordValue = {encoded_password};
  try {{
    if (window.location.origin !== expectedOrigin) return {{ status: 'wrong_origin' }};

    const visible = (element) => Boolean(element && element.getClientRects().length);
    const waitFor = async (predicate, timeoutMs = 15000) => {{
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {{
        const value = predicate();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }}
      return null;
    }};

    const loginMode = await waitFor(() => {{
      const username = document.querySelector('#pf-login-username-id');
      if (visible(username)) return {{ form: true }};
      const localLoginLink = [...document.querySelectorAll('button')]
        .find((button) => visible(button) && button.textContent.trim() === 'Sign in using local account');
      return localLoginLink ? {{ localLoginLink }} : null;
    }});
    if (!loginMode) return {{ status: 'login_fields_not_found' }};
    if (loginMode.localLoginLink) loginMode.localLoginLink.click();

    const username = await waitFor(() => {{
      const input = document.querySelector('#pf-login-username-id');
      return visible(input) ? input : null;
    }});
    const password = await waitFor(() => {{
      const input = document.querySelector('#pf-login-password-id');
      return visible(input) ? input : null;
    }});
    if (!username || !password) return {{ status: 'login_fields_not_found' }};

    const setInputValue = (input, value) => {{
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', {{ bubbles: true }}));
      input.dispatchEvent(new Event('change', {{ bubbles: true }}));
    }};

    setInputValue(username, 'admin');
    setInputValue(password, passwordValue);
    const submit = [...document.querySelectorAll('button')]
      .find((button) => visible(button) && button.textContent.trim() === 'Log in');
    if (!submit) return {{ status: 'login_button_not_found' }};
    submit.click();

    const signedIn = await waitFor(() => !document.querySelector('#pf-login-password-id'), 20000);
    return {{ status: signedIn ? 'authenticated' : 'login_not_confirmed' }};
  }} catch {{
    return {{ status: 'handoff_failed' }};
  }} finally {{
    passwordValue = '';
  }}
}})()"""


def _cleanup_directory(directory: Path) -> None:
    temp_root = Path(tempfile.gettempdir()).absolute()
    candidate = Path(os.path.abspath(directory))
    try:
        if candidate.parent != temp_root or not candidate.name.startswith(TEMP_PREFIX):
            raise HandoffError("Refusing to clean a path outside the QA handoff directory")
        directory_info = candidate.lstat()
        if (
            not stat.S_ISDIR(directory_info.st_mode)
            or directory_info.st_uid != os.geteuid()
            or stat.S_IMODE(directory_info.st_mode) != 0o700
        ):
            raise HandoffError("Refusing to clean a handoff directory with unexpected ownership or mode")
        script = candidate / "login_once.js"
        try:
            script_info = script.lstat()
        except FileNotFoundError:
            candidate.rmdir()
            return
        if (
            not stat.S_ISREG(script_info.st_mode)
            or script_info.st_uid != os.geteuid()
            or stat.S_IMODE(script_info.st_mode) != 0o600
        ):
            raise HandoffError("Refusing to clean a handoff script with unexpected ownership or mode")
        script.unlink()
        candidate.rmdir()
    except FileNotFoundError:
        return


def _expire_directory(directory: Path, ttl_seconds: int) -> None:
    time.sleep(ttl_seconds)
    _cleanup_directory(directory)


def _prepare(
    repo: Path, expected_branch: str, origin: str, ttl_seconds: int
) -> Path:
    repo = repo.resolve()
    secret_path = repo / "backend" / ".secrets" / "admin-password"
    if not (repo / "backend" / "pyproject.toml").is_file():
        raise HandoffError("The selected checkout does not look like a Syntara worktree")
    try:
        branch = _run_git(repo, "rev-parse", "--abbrev-ref", "HEAD")
    except subprocess.CalledProcessError as exc:
        raise HandoffError("Could not identify the current Syntara worktree branch") from exc
    if branch != expected_branch:
        raise HandoffError("The current worktree branch does not match the PR branch")
    local_origin = _validate_origin(origin)
    try:
        instance = resolve_syn_target(repo)
        if instance.get("mode") != "full":
            raise HandoffError("The browser login handoff requires a full-mode syn instance")
        ui_port = instance.get("ui_port")
    except (OSError, PreflightError) as exc:
        raise HandoffError("Could not verify the matching running syn instance") from exc
    if local_origin != f"http://localhost:{ui_port}":
        raise HandoffError("The UI origin does not match the current syn status")
    secret = _read_secret(secret_path)

    directory = Path(tempfile.mkdtemp(prefix=TEMP_PREFIX, dir=tempfile.gettempdir()))
    os.chmod(directory, 0o700)
    try:
        subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--expire", str(directory), str(ttl_seconds)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            start_new_session=True,
        )
    except OSError:
        _cleanup_directory(directory)
        raise HandoffError("Could not start the temporary handoff cleanup") from None

    script_path = directory / "login_once.js"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(script_path, flags, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as script_file:
            script_file.write(_login_script(local_origin, secret))
            script_file.flush()
            os.fsync(script_file.fileno())
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        _cleanup_directory(directory)
        raise HandoffError("Could not prepare the local browser handoff") from None
    finally:
        del secret
    return script_path


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Prepare or remove a short-lived local browser login handoff without printing credentials."
    )
    parser.add_argument("--repo", type=Path, help="Syntara PR worktree root")
    parser.add_argument("--expected-branch", help="Exact PR head branch name")
    parser.add_argument("--origin", help="Exact UI origin, such as http://localhost:5273")
    parser.add_argument("--runtime", choices=("syn",), default="syn", help=argparse.SUPPRESS)
    parser.add_argument("--ttl-seconds", type=int, default=DEFAULT_TTL_SECONDS)
    parser.add_argument("--cleanup", type=Path, help="Remove a handoff directory returned by this script")
    parser.add_argument("--expire", nargs=2, metavar=("DIRECTORY", "SECONDS"), help=argparse.SUPPRESS)
    return parser


def main() -> int:
    args = build_parser().parse_args()
    if args.expire:
        try:
            _expire_directory(Path(args.expire[0]), int(args.expire[1]))
            return 0
        except (HandoffError, OSError, ValueError):
            return 1
    if args.cleanup:
        try:
            _cleanup_directory(args.cleanup)
            print("handoff_cleaned=true")
            return 0
        except (HandoffError, OSError) as exc:
            print(f"prepare_browser_login: {exc}", file=sys.stderr)
            return 2
    if args.repo is None or args.expected_branch is None or args.origin is None:
        print("prepare_browser_login: --repo, --expected-branch, and --origin are required", file=sys.stderr)
        return 2
    if args.ttl_seconds < 30 or args.ttl_seconds > 600:
        print("prepare_browser_login: --ttl-seconds must be between 30 and 600", file=sys.stderr)
        return 2
    try:
        script_path = _prepare(
            args.repo, args.expected_branch, args.origin, args.ttl_seconds
        )
    except (HandoffError, OSError) as exc:
        print(f"prepare_browser_login: {exc}", file=sys.stderr)
        return 2
    print(json.dumps({"source_path": str(script_path), "cleanup_directory": str(script_path.parent)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
