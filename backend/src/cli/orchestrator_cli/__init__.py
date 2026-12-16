"""Dynamic CLI for the Automation Orchestrator API — built at runtime from the OpenAPI spec."""

from __future__ import annotations

import os
import ssl
from pathlib import Path  # noqa: TC003 - Typer resolves this annotation at runtime
from typing import Annotated

import httpx

from .benchmark import note, phase

with phase("startup.import.typer"):
    import typer

with phase("startup.import.auth"):
    from .auth import load_token

with phase("startup.import.commands"):
    from .commands import set_dynamic_commands

with phase("startup.import.spec"):
    from .spec import load_spec

with phase("startup.load_spec"):
    _spec = load_spec()

with phase("startup.create_app"):
    app = typer.Typer(
        name="orchestrator",
        help=(
            "Automation Orchestrator API command-line client.\n\n"
            "Set APP_CLI_BENCHMARK=1 to print per-phase execution timings to stderr "
            "for a single invocation."
        ),
        no_args_is_help=True,
    )

_TLS_TRUST_ENVIRONMENT_VARIABLES = ("SSL_CERT_FILE", "SSL_CERT_DIR")

with phase("startup.set_dynamic_commands"):
    set_dynamic_commands(app, _spec)


@app.callback()
def main(
    ctx: typer.Context,
    base_url: str = typer.Option(
        None,
        "--base-url",
        envvar="APP_CLI_URL",
        help="Automation Orchestrator base URL (e.g. http://localhost:8000).",
    ),
    token: str | None = typer.Option(
        None,
        "--token",
        envvar="APP_CLI_TOKEN",
        help="API bearer token.",
    ),
    ca_bundle: Annotated[
        Path | None,
        typer.Option(
            "--ca-bundle",
            envvar="APP_CLI_CA_BUNDLE",
            exists=True,
            file_okay=True,
            dir_okay=False,
            readable=True,
            resolve_path=True,
            help="CA bundle to trust when verifying the server certificate.",
        ),
    ] = None,
    insecure_skip_tls_verify: Annotated[  # noqa: FBT002 - Typer boolean option
        bool,
        typer.Option(
            "--insecure-skip-tls-verify",
            envvar="APP_CLI_INSECURE_SKIP_TLS_VERIFY",
            help="Disable server certificate verification. Insecure; use only for local development.",
        ),
    ] = False,
) -> None:
    """Automation Orchestrator API command-line client."""
    with phase("startup.main_callback"):
        ctx.ensure_object(dict)
        if ca_bundle is not None and insecure_skip_tls_verify:
            msg = "--ca-bundle cannot be combined with --insecure-skip-tls-verify"
            raise typer.BadParameter(msg)
        resolved_url = (base_url or "http://localhost:8000").rstrip("/")
        ctx.obj["base_url"] = resolved_url
        note("base_url", resolved_url)
        if token is None:
            with phase("startup.load_token"):
                token = load_token(resolved_url)
        else:
            note("token_source", "option_or_env")
        ctx.obj["token"] = token
        if insecure_skip_tls_verify:
            typer.echo(
                "Warning: TLS certificate verification is disabled. "
                "Credentials and tokens may be exposed to an impostor server.",
                err=True,
            )
            ctx.obj["verify_ssl"] = False
        elif ca_bundle is not None:
            try:
                ssl_context = ssl.create_default_context(cafile=ca_bundle)
            except (OSError, ssl.SSLError) as exc:
                msg = f"unable to load CA bundle: {exc}"
                raise typer.BadParameter(msg, param_hint="--ca-bundle") from None
            ctx.obj["verify_ssl"] = ssl_context
        elif any(os.environ.get(name) for name in _TLS_TRUST_ENVIRONMENT_VARIABLES):
            try:
                ctx.obj["verify_ssl"] = httpx.create_ssl_context()
            except (OSError, ssl.SSLError):
                typer.echo(
                    "Error: TLS trust configuration is invalid. Check SSL_CERT_FILE and SSL_CERT_DIR.",
                    err=True,
                )
                raise typer.Exit(1) from None
        else:
            ctx.obj["verify_ssl"] = True
