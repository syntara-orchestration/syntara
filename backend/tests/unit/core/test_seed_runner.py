"""Tests for the seed runner's ``--strict`` propagation and CLI exit codes."""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, Any
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest

from syntara.core import seed as seed_module
from syntara.core.seed import SeederRegistration, run_seeders
from syntara.core.seed_context import (
    current_seeder_context_var,
    explicit_seeders_context_var,
    strict_mode_context_var,
)
from syntara.seed.__main__ import _build_parser, _main, main
from syntara.workflows.exceptions import ScheduledTriggerSyncError

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Callable, Coroutine

    from sqlmodel.ext.asyncio.session import AsyncSession


def _session_factory() -> object:
    @asynccontextmanager
    async def _factory() -> AsyncIterator[MagicMock]:
        yield MagicMock()

    return _factory


class TestRunSeedersExplicitSeedersContext:
    """``run_seeders(only=...)`` exposes explicit seeder names to domain seeders."""

    @pytest.mark.asyncio
    async def test_explicit_seeders_visible_and_reset_after(self) -> None:
        seen: list[frozenset[str] | None] = []

        async def probe(_session: AsyncSession) -> None:
            seen.append(explicit_seeders_context_var.get())

        registration = SeederRegistration(name="probe", func=probe, description="probe")
        with patch.object(seed_module, "_SEEDERS", [registration]):
            await run_seeders(_session_factory(), only=["probe"])

        assert seen == [frozenset({"probe"})]
        assert explicit_seeders_context_var.get() is None

    @pytest.mark.asyncio
    async def test_current_seeder_visible_and_reset_after(self) -> None:
        seen: list[str | None] = []

        async def probe(_session: AsyncSession) -> None:
            seen.append(current_seeder_context_var.get())

        registration = SeederRegistration(name="probe", func=probe, description="probe")
        with patch.object(seed_module, "_SEEDERS", [registration]):
            await run_seeders(_session_factory(), only=["probe"])

        assert seen == ["probe"]
        assert current_seeder_context_var.get() is None


class TestRunSeedersStrict:
    """``run_seeders(strict=...)`` exposes the flag to seeders for the pass only."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize("strict", [True, False])
    async def test_strict_visible_to_seeder_and_reset_after(self, *, strict: bool) -> None:
        seen: list[bool] = []

        async def probe(_session: AsyncSession) -> None:
            seen.append(strict_mode_context_var.get())

        registration = SeederRegistration(name="probe", func=probe, description="probe")
        with patch.object(seed_module, "_SEEDERS", [registration]):
            await run_seeders(_session_factory(), only=["probe"], strict=strict)

        assert seen == [strict]
        assert strict_mode_context_var.get() is False

    @pytest.mark.asyncio
    async def test_strict_reset_when_seeder_raises(self) -> None:
        async def boom(_session: AsyncSession) -> None:
            msg = "boom"
            raise RuntimeError(msg)

        registration = SeederRegistration(name="boom", func=boom, description="boom")
        with patch.object(seed_module, "_SEEDERS", [registration]), pytest.raises(RuntimeError):
            await run_seeders(_session_factory(), only=["boom"], strict=True)

        assert strict_mode_context_var.get() is False

    @pytest.mark.asyncio
    async def test_strict_reset_restores_outer_value(self) -> None:
        """A lenient pass must restore an outer strict value, not just the default.

        Without an outer value set, a post-run ``False`` assertion passes even if
        ``reset()`` is never called; pinning the restore distinguishes them.
        """
        seen: list[bool] = []

        async def probe(_session: AsyncSession) -> None:
            seen.append(strict_mode_context_var.get())

        registration = SeederRegistration(name="probe", func=probe, description="probe")
        token = strict_mode_context_var.set(True)
        try:
            with patch.object(seed_module, "_SEEDERS", [registration]):
                await run_seeders(_session_factory(), only=["probe"], strict=False)

            assert seen == [False]
            assert strict_mode_context_var.get() is True
        finally:
            strict_mode_context_var.reset(token)


class TestSeedCli:
    """The CLI exposes ``--strict`` and defaults to lenient."""

    def test_strict_flag_defaults_false(self) -> None:
        assert _build_parser().parse_args([]).strict is False

    def test_strict_flag_parsed(self) -> None:
        args = _build_parser().parse_args(["--only", "builtin_workflows", "--strict"])
        assert args.strict is True
        assert args.only == ["builtin_workflows"]


def _strict_contract_probe(seen: list[bool]) -> Callable[[AsyncSession], Coroutine[Any, Any, None]]:
    """Seeder mirroring ``_sync_builtin_schedules``' strict contract.

    A Temporal sync failure raises only in strict mode; otherwise it degrades.
    """

    async def probe(_session: AsyncSession) -> None:
        seen.append(strict_mode_context_var.get())
        if strict_mode_context_var.get():
            workflow_id = "probe-workflow"
            raise ScheduledTriggerSyncError(workflow_id, 1)

    return probe


class TestSeedCliExitCode:
    """``main()`` joins the --strict flag, ContextVar propagation, and exit code.

    The parser (flag parsing) and the ContextVar (strict visibility) are each
    tested in isolation above; these drive the real CLI entry point so the
    documented contract — a failed Schedule sync exits non-zero only under
    ``--strict`` — holds end to end.
    """

    @staticmethod
    def _run_main(argv: list[str], seen: list[bool]) -> None:
        registration = SeederRegistration(
            name="probe",
            func=_strict_contract_probe(seen),
            description="probe",
        )
        with (
            patch.object(seed_module, "_SEEDERS", [registration]),
            patch("sys.argv", ["syntara.seed", "--only", "probe", *argv]),
            patch("syntara.seed.__main__.start_audit_subsystems"),
            patch("syntara.seed.__main__.stop_audit_subsystems", new_callable=AsyncMock),
            patch("syntara.core.database.session.AsyncSessionLocal", _session_factory()),
        ):
            main()

    def test_strict_sync_failure_exits_non_zero(self) -> None:
        """Under ``--strict`` the seeder's sync failure exits with code 1."""
        seen: list[bool] = []
        with pytest.raises(SystemExit) as exc_info:
            self._run_main(["--strict"], seen)

        assert exc_info.value.code == 1
        assert seen == [True]

    def test_lenient_sync_failure_exits_zero(self) -> None:
        """Without ``--strict`` the same failure degrades and the CLI exits 0."""
        seen: list[bool] = []
        self._run_main([], seen)

        assert seen == [False]

    def test_seeding_failed_log_records_strict_flag(self) -> None:
        """The top-level failure log records whether ``--strict`` was set."""
        with (
            patch("syntara.seed.__main__.logger") as mock_logger,
            pytest.raises(SystemExit),
        ):
            self._run_main(["--strict"], [])

        mock_logger.exception.assert_called_once_with("Seeding failed", strict=True)

    def test_strict_failure_still_stops_audit_subsystems(self) -> None:
        """A --strict failure still flushes audit output (stop runs in a finally)."""
        registration = SeederRegistration(
            name="probe",
            func=_strict_contract_probe([]),
            description="probe",
        )
        with (
            patch.object(seed_module, "_SEEDERS", [registration]),
            patch("sys.argv", ["syntara.seed", "--only", "probe", "--strict"]),
            patch("syntara.seed.__main__.start_audit_subsystems"),
            patch("syntara.seed.__main__.stop_audit_subsystems", new_callable=AsyncMock) as mock_stop,
            patch("syntara.core.database.session.AsyncSessionLocal", _session_factory()),
        ):
            with pytest.raises(SystemExit):
                main()

        mock_stop.assert_awaited_once()


class TestSeedCliAuditRegistration:
    """Seed CLI registers audit handlers so security events persist during seeding."""

    @pytest.mark.asyncio
    async def test_main_registers_audit_handlers_after_startup(self) -> None:
        with (
            patch("syntara.seed.__main__.start_audit_subsystems") as mock_start,
            patch("syntara.core.config.base.validate_encryption_key_at_startup") as mock_validate_key,
            patch(
                "syntara.audit.registration.discover_and_register_all_handlers",
            ) as mock_register,
            patch("syntara.seed.__main__.stop_audit_subsystems", new_callable=AsyncMock),
            patch.object(seed_module, "run_seeders", new_callable=AsyncMock),
        ):
            await _main(_build_parser().parse_args([]))

        mock_start.assert_called_once()
        mock_validate_key.assert_called_once()
        mock_register.assert_called_once()

    def test_list_seeders_skips_encryption_key_validation(self) -> None:
        with (
            patch("syntara.seed.__main__.start_audit_subsystems") as mock_start,
            patch("syntara.core.config.base.validate_encryption_key_at_startup") as mock_validate_key,
            patch("syntara.seed.__main__._print_registered_seeders") as mock_print,
            patch("sys.argv", ["syntara.seed", "--list"]),
        ):
            main()

        mock_print.assert_called_once()
        mock_start.assert_not_called()
        mock_validate_key.assert_not_called()


class TestSeedCliLifecycleFailures:
    """Startup and shutdown failures are logged without replacing a seeding error."""

    @pytest.mark.asyncio
    async def test_startup_failure_logged_before_cleanup(self) -> None:
        error = RuntimeError("startup failed")
        events = MagicMock()
        with (
            patch("syntara.seed.__main__.start_audit_subsystems", side_effect=error),
            patch("syntara.seed.__main__.stop_audit_subsystems", new_callable=AsyncMock) as mock_stop,
            patch("syntara.seed.__main__.logger") as mock_logger,
            patch.object(seed_module, "run_seeders", new_callable=AsyncMock) as mock_run,
        ):
            events.attach_mock(mock_logger.exception, "failure")
            events.attach_mock(mock_stop, "stop")
            with pytest.raises(RuntimeError) as exc_info:
                await _main(_build_parser().parse_args([]))

        assert exc_info.value is error
        assert events.mock_calls == [call.failure("Seeding failed", strict=False), call.stop()]
        mock_run.assert_not_awaited()
        mock_stop.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_shutdown_failure_logged_and_propagated(self) -> None:
        error = RuntimeError("shutdown failed")
        with (
            patch("syntara.seed.__main__.start_audit_subsystems"),
            patch("syntara.seed.__main__.stop_audit_subsystems", new_callable=AsyncMock, side_effect=error),
            patch("syntara.seed.__main__.logger") as mock_logger,
            patch.object(seed_module, "run_seeders", new_callable=AsyncMock),
        ):
            with pytest.raises(RuntimeError) as exc_info:
                await _main(_build_parser().parse_args([]))

        assert exc_info.value is error
        mock_logger.exception.assert_called_once_with("Seeding shutdown failed", strict=False)

    @pytest.mark.asyncio
    @pytest.mark.parametrize("primary_stage", ["startup", "seeding"])
    async def test_shutdown_failure_preserves_primary_error(self, primary_stage: str) -> None:
        primary = RuntimeError("primary failure")
        cleanup = RuntimeError("shutdown failed")
        with (
            patch("syntara.seed.__main__.start_audit_subsystems") as mock_start,
            patch("syntara.seed.__main__.stop_audit_subsystems", new_callable=AsyncMock, side_effect=cleanup),
            patch("syntara.seed.__main__.logger") as mock_logger,
            patch.object(seed_module, "run_seeders", new_callable=AsyncMock) as mock_run,
        ):
            if primary_stage == "startup":
                mock_start.side_effect = primary
            else:
                mock_run.side_effect = primary
            with pytest.raises(RuntimeError) as exc_info:
                await _main(_build_parser().parse_args(["--strict"]))

        assert exc_info.value is primary
        assert mock_logger.exception.call_args_list == [
            call("Seeding failed", strict=True),
            call("Seeding shutdown failed", strict=True),
        ]

    @pytest.mark.parametrize("strict", [True, False])
    def test_failure_logged_before_shutdown(self, *, strict: bool) -> None:
        """An otherwise unlogged error is recorded once before logging shuts down."""

        async def missing_admin(_session: AsyncSession) -> None:
            msg = "No admin user found"
            raise RuntimeError(msg)

        registration = SeederRegistration(name="probe", func=missing_admin, description="probe")
        events = MagicMock()
        argv = ["syntara.seed", "--only", "probe"]
        if strict:
            argv.append("--strict")
        with (
            patch.object(seed_module, "_SEEDERS", [registration]),
            patch("sys.argv", argv),
            patch("syntara.seed.__main__.start_audit_subsystems"),
            patch("syntara.seed.__main__.stop_audit_subsystems", new_callable=AsyncMock) as mock_stop,
            patch("syntara.seed.__main__.logger") as mock_logger,
            patch("syntara.core.database.session.AsyncSessionLocal", _session_factory()),
        ):
            events.attach_mock(mock_logger.exception, "failure")
            events.attach_mock(mock_stop, "stop")
            with pytest.raises(SystemExit) as exc_info:
                main()

        assert exc_info.value.code == 1
        assert events.mock_calls == [call.failure("Seeding failed", strict=strict), call.stop()]
        mock_stop.assert_awaited_once()
