from uuid import uuid4

import pytest
from pydantic import ValidationError
from shared_py.auth import (
    AuthError,
    access_token,
    decode_access,
    initial_password,
    password_hasher,
    validate_password,
)
from shared_py.auth.schemas import ChangePasswordRequest, RegisterRequest
from shared_py.config import CollabSettings, KbSettings
from shared_py.db.models import User


@pytest.mark.parametrize(
    "username,password",
    [("user", "Aa3!"), ("user", "aaaaaaaaaaa"), ("UserName123!", "username123!")],
)
def test_registration_password_policy(username, password):
    with pytest.raises(ValidationError):
        RegisterRequest(
            username=username,
            password=password,
            invite_code="sample",
            display_name="Test",
        )


def test_one_time_password_and_hash():
    password = initial_password("user")
    assert len(password) == 12 and validate_password(password) == password
    assert all(
        any(test(c) for c in password)
        for test in (str.isupper, str.islower, str.isdigit, lambda c: not c.isalnum())
    )
    hashed = password_hasher.hash(password)
    assert hashed.startswith("$argon2id$") and password_hasher.verify(password, hashed)
    assert not password_hasher.verify("wrong", hashed)
    with pytest.raises(ValidationError):
        ChangePasswordRequest(old_password=password, new_password=password)


def test_access_token_service_expiry_and_signature():
    user = User(
        id=uuid4(),
        username="test",
        sys_role="sys_admin",
        must_change_password=False,
        token_version=4,
    )
    settings = CollabSettings()
    raw = access_token(settings, user)
    claims = decode_access(settings, raw)
    assert (
        claims["sub"] == str(user.id)
        and claims["tv"] == 4
        and claims["svc"] == settings.service_name
    )
    assert claims["exp"] - claims["iat"] == 900 and claims["jti"]
    for config in (
        KbSettings(jwt_secret_key=settings.jwt_secret_key),
        CollabSettings(jwt_secret_key="x" * 32),
    ):
        with pytest.raises(AuthError):
            decode_access(config, raw)
    with pytest.raises(AuthError, match="expired"):
        decode_access(
            settings,
            access_token(CollabSettings(jwt_access_token_expire_minutes=-1), user),
        )
