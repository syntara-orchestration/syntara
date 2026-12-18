from enum import Enum


class KafkaSubscribeParametersPayloadMode(str, Enum):
    DATA = "data"
    MESSAGE = "message"

    def __str__(self) -> str:
        return str(self.value)
