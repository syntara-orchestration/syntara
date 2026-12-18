"""Provide real broker operations for the opt-in Kafka Playwright tests.

The frontend E2E test invokes this helper to create and delete its disposable
Kafka test topic, inspect consumer assignments, and send or read a record.
"""

import asyncio
import base64
import json
import os
import ssl
import sys
from pathlib import Path

from aiokafka import AIOKafkaConsumer, AIOKafkaProducer
from aiokafka.admin import AIOKafkaAdminClient, NewTopic
from aiokafka.errors import GroupCoordinatorNotAvailableError, GroupIdNotFound, for_code
from aiokafka.protocol.group import MemberAssignment


async def has_consumer(admin: AIOKafkaAdminClient, topic: str, group_id: str) -> bool:
    """Check whether the expected group owns a partition of the fixture topic."""
    try:
        responses = await admin.describe_consumer_groups([group_id])
    except GroupCoordinatorNotAvailableError:
        return False

    for response in responses:
        for error, described_group, _, protocol_type, _, members, *_ in response.groups:
            if described_group != group_id or error == GroupIdNotFound.errno:
                continue
            if error:
                msg = f"Could not describe consumer group {group_id}"
                raise for_code(error)(msg)
            return protocol_type == "consumer" and any(
                assigned_topic == topic and partitions
                for member in members
                if member[-1]
                for assigned_topic, partitions in MemberAssignment.decode(
                    member[-1]
                ).assignment
            )
    return False


async def main() -> None:
    action, topic, *arguments = sys.argv[1:]
    root = Path(__file__).resolve().parents[5]
    options = {
        "bootstrap_servers": os.getenv(
            "SYNTARA_E2E_KAFKA_CLIENT_BOOTSTRAP",
            os.getenv("SYNTARA_E2E_KAFKA_BOOTSTRAP", "localhost:9093"),
        ),
        "security_protocol": "SASL_SSL",
        "sasl_mechanism": "PLAIN",
        "sasl_plain_username": "fixture",
        "sasl_plain_password": "disposable-local-only",
        "ssl_context": ssl.create_default_context(
            cafile=root / "backend/.secrets/certs/ca.pem"
        ),
    }
    if action == "consume":
        consumer = AIOKafkaConsumer(
            topic, auto_offset_reset="earliest", enable_auto_commit=False, **options
        )
        await consumer.start()
        try:
            record = await asyncio.wait_for(consumer.getone(), timeout=30)
            print(
                json.dumps(
                    {
                        "value": base64.b64encode(record.value).decode(),
                        "key": base64.b64encode(record.key).decode()
                        if record.key is not None
                        else None,
                        "headers": [
                            [
                                name,
                                base64.b64encode(value).decode()
                                if value is not None
                                else None,
                            ]
                            for name, value in record.headers
                        ],
                        "topic": record.topic,
                        "partition": record.partition,
                        "offset": str(record.offset),
                    }
                )
            )
        finally:
            await consumer.stop()
        return
    if action == "send":
        producer = AIOKafkaProducer(**options)
        await producer.start()
        try:
            record = await producer.send_and_wait(topic, b'{"source":"subscribe-ui"}')
            print(json.dumps({"partition": record.partition, "offset": record.offset}))
        finally:
            await producer.stop()
        return
    admin = AIOKafkaAdminClient(**options)
    await admin.start()
    try:
        if action == "create":
            await admin.create_topics(
                [NewTopic(topic, num_partitions=1, replication_factor=1)]
            )
        elif action == "delete":
            await admin.delete_topics([topic])
        elif action == "has-consumer":
            (group_id,) = arguments
            print(json.dumps(await has_consumer(admin, topic, group_id)))
        else:
            raise ValueError(f"Unknown fixture action: {action}")
    finally:
        await admin.close()


asyncio.run(main())
