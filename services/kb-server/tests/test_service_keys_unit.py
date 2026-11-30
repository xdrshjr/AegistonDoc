import hashlib
import re
from datetime import UTC, datetime, timedelta

import pytest
from kb_server.m2m_auth import is_ip_allowed
from kb_server.service_keys import CreateServiceApiKeyRequest, generate_service_key
from pydantic import ValidationError


def test_generated_keys():
    prefixes = set()
    for _ in range(16):
        prefix, raw, digest = generate_service_key()
        assert re.fullmatch(r"kb_live_[0-9a-f]{12}", prefix)
        assert re.fullmatch(prefix + "_[A-Za-z0-9_-]{32}", raw)
        assert prefix not in prefixes
        prefixes.add(prefix)
        assert digest == hashlib.sha256(raw.encode()).hexdigest()


def test_create_normalization():
    data = CreateServiceApiKeyRequest(
        name="  Retriever  ",
        scopes=["kb:qa", "kb:retrieve", "kb:qa"],
        allowed_ips=[" 127.0.0.1 ", "2001:db8::ab/64"],
    )
    assert data.name == "Retriever"
    assert data.scopes == ["kb:qa", "kb:retrieve"]
    assert data.allowed_ips == ["127.0.0.1/32", "2001:db8::/64"]
    assert data.rate_limit_rpm == 120


@pytest.mark.parametrize(
    "invalid",
    [
        {"name": "   "},
        {"allowed_ips": ["192.0.2.1/33"]},
        {"scopes": []},
        {"scopes": ["kb:admin"]},
        {"rate_limit_rpm": 0},
        {"rate_limit_rpm": 60001},
        {"expires_at": datetime.now(UTC) - timedelta(seconds=1)},
        {"expires_at": "2099-01-01T00:00:00"},
    ],
)
def test_invalid_create(invalid):
    with pytest.raises(ValidationError):
        CreateServiceApiKeyRequest.model_validate(
            {"name": "Key", "scopes": ["kb:qa"], **invalid}
        )


@pytest.mark.parametrize(
    ("peer", "networks", "allowed"),
    [
        (None, [], True),
        ("127.0.0.1", ["127.0.0.1"], True),
        ("127.1.2.3", ["127.0.0.0/8"], True),
        ("2001:db8::2", ["2001:db8::/64"], True),
        ("::ffff:127.0.0.1", ["127.0.0.1"], True),
        ("192.0.2.2", ["192.0.2.1"], False),
        (None, ["127.0.0.0/8"], False),
        ("invalid", ["::/0"], False),
    ],
)
def test_ip_allowlist(peer, networks, allowed):
    assert is_ip_allowed(peer, networks) is allowed
