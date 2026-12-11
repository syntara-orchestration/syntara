from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Literal, TypeVar, cast

from attrs import define as _attrs_define

from ..types import UNSET, Unset

T = TypeVar("T", bound="OpenShiftConfiguration")


@_attrs_define
class OpenShiftConfiguration:
    """Non-secret connection settings for an OpenShift cluster.

    Attributes:
        base_url (str): OpenShift Kubernetes API URL
        ca_certificate (str): PEM-encoded CA certificate required to trust the OpenShift API's TLS connections.
        integration_type (Literal['openshift'] | Unset):  Default: 'openshift'.
        allow_http (bool | Unset): Allow HTTP (unencrypted) connections. When false, loopback HTTP is still permitted
            for MCP, AAP, and LLM integrations; OpenShift requires HTTPS for all addresses, including loopback. Default:
            False.
        insecure_skip_tls_verify (bool | Unset): Disable TLS certificate verification for connections to this
            integration. Default: False.
    """

    base_url: str
    ca_certificate: str
    integration_type: Literal["openshift"] | Unset = "openshift"
    allow_http: bool | Unset = False
    insecure_skip_tls_verify: bool | Unset = False

    def to_dict(self) -> dict[str, Any]:
        base_url = self.base_url

        ca_certificate = self.ca_certificate

        integration_type = self.integration_type

        allow_http = self.allow_http

        insecure_skip_tls_verify = self.insecure_skip_tls_verify

        field_dict: dict[str, Any] = {}

        field_dict.update(
            {
                "base_url": base_url,
                "ca_certificate": ca_certificate,
            }
        )
        if integration_type is not UNSET:
            field_dict["integration_type"] = integration_type
        if allow_http is not UNSET:
            field_dict["allow_http"] = allow_http
        if insecure_skip_tls_verify is not UNSET:
            field_dict["insecure_skip_tls_verify"] = insecure_skip_tls_verify

        return field_dict

    @classmethod
    def from_dict(cls: type[T], src_dict: Mapping[str, Any]) -> T:
        d = dict(src_dict)
        base_url = d.pop("base_url")

        ca_certificate = d.pop("ca_certificate")

        integration_type = cast(Literal["openshift"] | Unset, d.pop("integration_type", UNSET))
        if integration_type != "openshift" and not isinstance(integration_type, Unset):
            raise ValueError(f"integration_type must match const 'openshift', got '{integration_type}'")

        allow_http = d.pop("allow_http", UNSET)

        insecure_skip_tls_verify = d.pop("insecure_skip_tls_verify", UNSET)

        openshift_configuration = cls(
            base_url=base_url,
            ca_certificate=ca_certificate,
            integration_type=integration_type,
            allow_http=allow_http,
            insecure_skip_tls_verify=insecure_skip_tls_verify,
        )

        return openshift_configuration
