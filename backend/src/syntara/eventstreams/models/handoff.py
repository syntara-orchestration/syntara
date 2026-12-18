"""Unresolved Temporal start attempts; never store payloads or secrets here."""

from typing import ClassVar
from uuid import UUID

from sqlmodel import Field

from syntara.core.models.base import BaseResource
from syntara.core.models.base.base_resource import AuditLevel


class EventSourceHandoff(BaseResource, table=True):
    """Retain a source until acceptance has its normal Execution evidence.

    One row per attempt prevents a rejected concurrent attempt from clearing
    another attempt's uncertain result. Confirmed Execution persistence settles
    every attempt for that stable execution identity in the same transaction.
    """

    __tablename__ = "event_source_handoffs"
    __auditable__: ClassVar[AuditLevel] = AuditLevel.NONE

    source_id: UUID = Field(foreign_key="event_subscription_sources.id", ondelete="RESTRICT", index=True)
    execution_id: UUID = Field(index=True)
