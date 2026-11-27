from pathlib import Path

import pytest
from shared_py import CollabSettings, KbSettings, get_collab_settings


def test_settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    defaults = KbSettings()
    assert defaults.database_url.endswith("/kb_dev")
    assert defaults.migration_database_url == defaults.kb_migration_database_url
    assert defaults.phoenix_enabled and defaults.jwt_access_token_expire_minutes == 15
    (tmp_path / ".env").write_text(
        "DEV_POSTGRES_PASSWORD=ignored\ncollab_server_port=8123\nLOG_LEVEL=ERROR\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("LOG_LEVEL", "DEBUG")
    get_collab_settings.cache_clear()
    try:
        settings = get_collab_settings()
        assert settings is get_collab_settings()
        assert settings.collab_server_port == 8123 and settings.log_level == "DEBUG"
        assert settings.database_url == settings.collab_database_url
        assert settings.migration_database_url == settings.collab_migration_database_url
    finally:
        get_collab_settings.cache_clear()


@pytest.mark.parametrize(
    ("jwt", "sidecar", "field"),
    [
        (
            CollabSettings.model_fields["jwt_secret_key"].default,
            "strong",
            "JWT_SECRET_KEY",
        ),
        ("short", "strong", "JWT_SECRET_KEY"),
        (
            "j" * 32,
            KbSettings.model_fields["internal_sidecar_secret"].default,
            "INTERNAL_SIDECAR_SECRET",
        ),
    ],
)
def test_production_secrets(jwt: str, sidecar: str, field: str) -> None:
    with pytest.raises(ValueError, match=field):
        KbSettings(app_env="prod", jwt_secret_key=jwt, internal_sidecar_secret=sidecar)
