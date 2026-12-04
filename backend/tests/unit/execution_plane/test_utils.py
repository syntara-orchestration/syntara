"""Unit tests for shared Execution Plane utilities."""

from syntara.execution_plane import utils


def test_supported_node_types_include_script_and_aap_job_template() -> None:
    assert utils.execution_plane_supported_node_types() == frozenset(
        {"script_python", "script_bash", "aap_job_template"}
    )
