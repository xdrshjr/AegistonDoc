from functools import cache
from pathlib import Path
from typing import ClassVar, Literal, Self

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class ServiceSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
        hide_input_in_errors=True,
    )
    service_name: ClassVar[str]
    app_env: Literal["dev", "prod"] = "dev"
    bootstrap_admin_username: str = ""
    bootstrap_admin_password: str = Field(default="", repr=False)
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] = "INFO"
    log_dir: Path = Path("./logs")
    collab_server_host: str = "127.0.0.1"
    collab_server_port: int = 8000
    kb_server_host: str = "127.0.0.1"
    kb_server_port: int = 8001
    docx_sidecar_host: str = "127.0.0.1"
    docx_sidecar_port: int = 3000
    docx_sidecar_base_url: str = "http://127.0.0.1:3000"
    collab_database_url: str = (
        "postgresql+asyncpg://app_user:postgres@127.0.0.1:5432/collab_dev"
    )
    kb_database_url: str = (
        "postgresql+asyncpg://app_user:postgres@127.0.0.1:5432/kb_dev"
    )
    collab_migration_database_url: str = (
        "postgresql+asyncpg://postgres:postgres@127.0.0.1:5432/collab_dev"
    )
    kb_migration_database_url: str = (
        "postgresql+asyncpg://postgres:postgres@127.0.0.1:5432/kb_dev"
    )
    redis_url: str = "redis://127.0.0.1:6379/0"
    celery_broker_url: str = "redis://127.0.0.1:6379/1"
    celery_result_backend: str = "redis://127.0.0.1:6379/2"
    jwt_secret_key: str = "dev-only-change-me-in-production-at-least-32-bytes"
    jwt_access_token_expire_minutes: int = 15
    jwt_refresh_token_expire_days: int = 7
    internal_sidecar_secret: str = "dev-only-change-me-internal-sidecar-secret"
    kb_open_api_base_url: str = "http://127.0.0.1:8001"
    kb_service_api_key: str = ""
    storage_backend: Literal["local", "oss"] = "local"
    local_storage_dir: Path = Path("./.storage")
    storage_presign_expire_seconds: int = 900
    oss_endpoint: str = "https://oss-cn-hangzhou.aliyuncs.com"
    oss_region: str = "cn-hangzhou"
    oss_bucket: str = ""
    oss_access_key_id: str = ""
    oss_access_key_secret: str = ""
    dashscope_api_key: str = ""
    dashscope_base_url: str = "https://dashscope.aliyuncs.com/compatible-mode/v1"
    openai_compatible_base_url: str = ""
    openai_compatible_api_key: str = ""
    phoenix_enabled: bool = True
    phoenix_port: int = 6006
    phoenix_collector_endpoint: str = "http://127.0.0.1:6006/v1/traces"

    @model_validator(mode="after")
    def validate_production_secrets(self) -> Self:
        if self.app_env == "prod":
            if len(self.jwt_secret_key.strip()) < 32 or self.jwt_secret_key.startswith(
                "dev-only-change-me"
            ):
                raise ValueError(
                    "JWT_SECRET_KEY must be a production secret of at least 32 characters"
                )
            if (
                not self.internal_sidecar_secret.strip()
                or self.internal_sidecar_secret.startswith("dev-only-change-me")
            ):
                raise ValueError("INTERNAL_SIDECAR_SECRET must be a production secret")
        return self


class CollabSettings(ServiceSettings):
    service_name = "collab-server"
    document_lease_ttl_seconds: int = Field(default=120, ge=15, le=600)
    document_conversion_timeout_seconds: int = Field(default=30, ge=1, le=120)
    stream_ttl_seconds: int = Field(default=3600, ge=1)
    stream_max_len: int = Field(default=4096, ge=1)
    stream_heartbeat_ms: int = Field(default=15000, ge=100, le=60000)
    sandbox_backend: Literal["auto", "bwrap", "local"] = "auto"
    sandbox_timeout_seconds: float = Field(default=30, gt=0, le=300)
    sandbox_max_output_bytes: int = Field(default=262144, ge=1, le=16777216)

    @property
    def database_url(self) -> str:
        return self.collab_database_url

    @property
    def migration_database_url(self) -> str:
        return self.collab_migration_database_url


@cache
def get_collab_settings() -> CollabSettings:
    return CollabSettings()


class KbSettings(ServiceSettings):
    service_name = "kb-server"

    @property
    def database_url(self) -> str:
        return self.kb_database_url

    @property
    def migration_database_url(self) -> str:
        return self.kb_migration_database_url


@cache
def get_kb_settings() -> KbSettings:
    return KbSettings()
