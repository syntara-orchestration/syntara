"""Reject missing live HTTP inputs before pytest's API-readiness fixtures run."""

import os
import sys
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

BACKEND = Path(__file__).resolve().parents[2]


def configuration_errors() -> list[str]:
    """Report configuration names and problems without exposing credentials."""
    errors = []
    for names in (("AO_API_BASE", "BASE", "APP_BASE_URL"), ("EP_API_URL",), ("E2E_HTTP_BASE_URL",)):
        value = next((os.environ[name] for name in names if os.environ.get(name)), None)
        if not value:
            errors.append("Set " + " or ".join(names))
            continue
        try:
            parsed = urlsplit(value)
            if (
                parsed.scheme != "https"
                or not parsed.hostname
                or parsed.username
                or parsed.password
                or parsed.query
                or parsed.fragment
            ):
                errors.append(names[0] + " must be an HTTPS URL without credentials, query or fragment")
        except ValueError:
            errors.append(names[0] + " must be a valid HTTPS URL")
    for name in ("E2E_HTTP_TARGET_ID", "E2E_HTTP_INTEGRATION_ID"):
        try:
            UUID(os.environ.get(name, ""))
        except ValueError:
            errors.append("Set " + name + " to a deployment resource UUID")
    password_path = os.environ.get("APP_ADMIN_PASSWORD_PATH")
    if not (os.environ.get("ADMIN_PASSWORD") or os.environ.get("APP_ADMIN_PASSWORD")) and not (
        password_path and Path(password_path).is_file() and Path(password_path).read_text().strip()
    ):
        errors.append("Set ADMIN_PASSWORD, APP_ADMIN_PASSWORD or a nonempty APP_ADMIN_PASSWORD_PATH file")
    ca_file = Path(os.environ.get("EP_API_CA_FILE") or BACKEND / ".secrets/certs/ca.pem")
    if not ca_file.is_file():
        errors.append("Set EP_API_CA_FILE to the deployment CA certificate")
    key_file = Path(os.environ.get("EP_AO_JWT_PRIVATE_KEY_FILE") or BACKEND / ".secrets/jwt-primary.pem")
    if not os.environ.get("EP_SERVICE_TOKEN") and not key_file.is_file():
        errors.append("Set EP_SERVICE_TOKEN or EP_AO_JWT_PRIVATE_KEY_FILE for the deployment")
    return errors


def main() -> int:
    """Exit before running any acceptance tests when deployment inputs are absent."""
    errors = configuration_errors()
    if errors:
        print("HTTP acceptance configuration is incomplete:", file=sys.stderr)
        for error in errors:
            print("- " + error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
