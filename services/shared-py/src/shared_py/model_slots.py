from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator

type CollabSlotType = Literal["chat"]
type KbSlotType = Literal["embedding", "rerank", "chat", "vl"]
type Provider = Literal["dashscope", "vllm", "openai_compatible"]
SlotKey = Annotated[str, Field(min_length=1, max_length=64)]


class SlotConfig[T](BaseModel):
    model_config = ConfigDict(from_attributes=True, extra="forbid")
    slot_type: T
    provider: Provider
    model_name: str = Field(min_length=1, max_length=128)
    base_url: str = Field(default="", max_length=512)
    max_concurrency: int = Field(default=8, gt=0)
    timeout_seconds: int = Field(default=120, gt=0)
    enabled: bool = True
    extra_config: dict[str, Any] = Field(default_factory=dict)

    @field_validator("extra_config")
    @classmethod
    def validate_options(cls, options):
        for key in ("locked", "enable_thinking"):
            if key in options and type(options[key]) is not bool:
                raise ValueError(f"{key} must be boolean")
        if "dimensions" in options and (
            type(options["dimensions"]) is not int or options["dimensions"] < 1
        ):
            raise ValueError("dimensions must be a positive integer")
        if "extra_body" in options and not isinstance(options["extra_body"], dict):
            raise ValueError("extra_body must be an object")
        return options


class SlotWrite[T](SlotConfig[T]):
    api_key: SecretStr | None = None


class SlotView[T](SlotConfig[T]):
    slot_key: SlotKey
    has_api_key: bool


class StoredSlot(SlotConfig[KbSlotType]):
    slot_key: SlotKey
    api_key_encrypted: str | None = Field(default=None, repr=False)

    def public(self):
        return self.model_dump(exclude={"api_key_encrypted"}) | {
            "has_api_key": bool(self.api_key_encrypted)
        }


class Probe(BaseModel):
    slot_key: SlotKey


class ProbeResult[T](BaseModel):
    ok: bool
    slot_type: T
    model_name: str
    latency_ms: int
    detail: str


class RerankItem(BaseModel):
    index: int = Field(ge=0)
    relevance_score: float
    document: str
