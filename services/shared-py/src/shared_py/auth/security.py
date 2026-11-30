import hashlib
import re
import secrets
import string
from datetime import UTC, datetime, timedelta
from itertools import combinations
from uuid import UUID, uuid4

import jwt
from fastapi import HTTPException
from pwdlib import PasswordHash
from starlette.requests import Request
from starlette.responses import JSONResponse

from shared_py.config import ServiceSettings
from shared_py.db.models import User

password_hasher = PasswordHash.recommended()
COOKIE_PATH = "/api/v1/auth"

# A portable pattern lets Pydantic and generated Zod use the same class rule.
_CLASSES = ("[A-Z]", "[a-z]", "[0-9]", r"[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]")
PASSWORD_PATTERN = re.compile(
    "^(?:"
    + "|".join(
        "".join(r"(?=[\s\S]*" + group + ")" for group in triple)
        for triple in combinations(_CLASSES, 3)
    )
    + ")"
)


class AuthError(HTTPException):
    def __init__(
        self,
        status: int,
        code: str,
        detail: str,
        *,
        clear_cookie: bool = False,
        headers: dict[str, str] | None = None,
    ):
        super().__init__(status, detail, headers=headers)
        self.code = code
        self.clear_cookie = clear_cookie


async def auth_error_response(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, AuthError)
    response = JSONResponse(
        {"code": exc.code, "detail": exc.detail},
        status_code=exc.status_code,
        headers=exc.headers,
    )
    if exc.clear_cookie:
        response.delete_cookie(
            "refresh_token",
            path=COOKIE_PATH,
            httponly=True,
            secure=request.app.state.settings.app_env == "prod",
        )
    return response


def validate_password(password: str, username: str = "") -> str:
    if (
        not 10 <= len(password) <= 64
        or not PASSWORD_PATTERN.match(password)
        or password.casefold() == username.casefold()
    ):
        raise ValueError(
            "Use 10–64 characters from at least three character classes and a password distinct from the username"
        )
    return password


def initial_password(username: str) -> str:
    groups = (
        string.ascii_uppercase,
        string.ascii_lowercase,
        string.digits,
        string.punctuation,
    )
    while True:
        chars: list[str] = [secrets.choice(group) for group in groups]
        chars.extend(secrets.choice("".join(groups)) for _ in range(8))
        secrets.SystemRandom().shuffle(chars)
        password = "".join(chars)
        if password.casefold() != username.casefold():
            return password


def token_hash(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def access_token(settings: ServiceSettings, user: User) -> str:
    now = datetime.now(UTC)
    return jwt.encode(
        {
            "sub": str(user.id),
            "username": user.username,
            "sys_role": user.sys_role,
            "tv": user.token_version,
            "mcp": user.must_change_password,
            "svc": settings.service_name,
            "iat": now,
            "exp": now + timedelta(minutes=settings.jwt_access_token_expire_minutes),
            "jti": str(uuid4()),
        },
        settings.jwt_secret_key,
        algorithm="HS256",
    )


def decode_access(settings: ServiceSettings, raw: str):
    try:
        claims = jwt.decode(
            raw,
            settings.jwt_secret_key,
            algorithms=["HS256"],
            options={
                "require": [
                    "sub",
                    "username",
                    "sys_role",
                    "tv",
                    "mcp",
                    "svc",
                    "iat",
                    "exp",
                    "jti",
                ]
            },
        )
        UUID(claims["sub"])
        if claims["svc"] != settings.service_name:
            raise ValueError("wrong service")
        return claims
    except jwt.ExpiredSignatureError:
        raise AuthError(401, "TOKEN_EXPIRED", "Access token expired") from None
    except (jwt.InvalidTokenError, ValueError, TypeError):
        raise AuthError(401, "INVALID_TOKEN", "Invalid access token") from None
