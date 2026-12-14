from enum import Enum


class ListIntegrationCatalogIntegrationTypeEqType0(str, Enum):
    ANSIBLE_AUTOMATION_PLATFORM = "ansible_automation_platform"
    KAFKA = "kafka"
    LLM_PROVIDER = "llm_provider"
    MCP_SERVER = "mcp_server"
    OPENSHIFT = "openshift"

    def __str__(self) -> str:
        return str(self.value)
