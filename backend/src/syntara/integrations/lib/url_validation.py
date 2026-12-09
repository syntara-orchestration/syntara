"""URL validation for integration base_url fields with SSRF protection."""

from syntara.core.config.base import get_settings
from syntara.core.lib.url_validation import validate_url_no_ssrf
from syntara.integrations.lib.in_cluster import in_cluster_kubernetes_api_hosts


def validate_integration_url_no_ssrf(url: str, *, allow_http: bool = False) -> None:
    """Validate an integration base_url to mitigate SSRF attacks.

    Thin wrapper over the shared core SSRF policy (:func:`validate_url_no_ssrf`) bound to
    the ``integration_url_allowed_hosts`` allowlist — no policy logic is duplicated here,
    so the two domains cannot drift. Private, reserved, and loopback addresses
    (127.0.0.0/8, ::1, localhost) are rejected unless the hostname is allowlisted, so a
    local integration (e.g. an MCP server on localhost) is an explicit opt-in rather than
    an always-on bypass. Cloud metadata endpoints are always blocked.

    The in-cluster Kubernetes API hostnames are additionally allowed when running inside
    a cluster: the cluster Automation Orchestrator itself runs on is a supported
    integration target, and its only address is the in-cluster API Service, a private
    ClusterIP on every platform (managed offerings also resolve the external API hostname
    to private load-balancer addresses from inside the cluster). The check still resolves
    the hostname, fails closed on resolution failure, and only ever carries
    caller-supplied credentials — never the pod's own identity — so allowing the endpoint
    discloses nothing the credential holder did not already have. Outside a cluster the
    names do not resolve, the auto-allow is inert, and the standard allowlist rules apply.

    The distinct name (vs. the workflow-oriented core ``validate_url_no_ssrf``) keeps the
    policy difference — a different allowlist setting and https-by-default — explicit at
    call sites.

    Args:
        url: The URL to validate.
        allow_http: If True, allow HTTP scheme (from integration security settings).

    Raises:
        ValueError: If the URL fails validation.

    """
    validate_url_no_ssrf(
        url,
        allowed_hosts=[*get_settings().integration_url_allowed_hosts, *in_cluster_kubernetes_api_hosts()],
        allow_http=allow_http,
    )


def validate_integration_configuration_no_ssrf(configuration: object) -> None:
    """Apply the integration SSRF policy to a configuration's address.

    Single choke point routed through by every boundary that turns a stored
    integration address into an outbound request — write time (create/patch) and
    each runtime resolve/connect path (AAP proxy, workflow AAP resolution, LLM
    invocation, MCP tool connect). It reads ``base_url`` and the per-type
    ``allow_http`` flag off the configuration and delegates to
    :func:`validate_integration_url_no_ssrf`, so the policy (allowlist +
    https-by-default) lives in one place and cannot drift per call site.

    Because the check resolves DNS on every call, running it again at request time
    is defense in depth against DNS re-pointing after write time and against rows
    created before write-time validation existed.

    Configurations without a ``base_url`` (e.g. an LLM provider using its default
    endpoint) are a no-op, unless they expose ``bootstrap_servers``. Each Kafka
    broker is checked as ``https://host:port``, or ``http://host:port`` when
    ``allow_http`` is set.

    Args:
        configuration: An integration configuration exposing ``base_url`` or
            ``bootstrap_servers``, and optionally ``allow_http``.

    Raises:
        ValueError: If an address resolves to a private, reserved, or cloud
            metadata address (and is not allowlisted).

    """
    allow_http = bool(getattr(configuration, "allow_http", False))
    base_url = getattr(configuration, "base_url", None)
    if base_url:
        validate_integration_url_no_ssrf(base_url, allow_http=allow_http)
        return

    bootstrap_servers = getattr(configuration, "bootstrap_servers", None)
    if not bootstrap_servers:
        return
    scheme = "http" if allow_http else "https"
    for server in bootstrap_servers:
        validate_integration_url_no_ssrf(f"{scheme}://{server}", allow_http=allow_http)
