import asyncio
import os
from uuid import uuid4

import pytest
from collab_server.leases import (
    GrantedDocumentLease,
    acquire_agent_lease,
    acquire_document_lease,
    assert_document_lease,
    get_document_lease,
    release_document_lease,
)
from redis.asyncio import Redis
from redis.exceptions import ConnectionError
from shared_py.auth.dependencies import PrincipalContext
from shared_py.auth.security import AuthError
from shared_py.config import get_collab_settings


async def test_redis_elects_one_holder_and_checks_agent_token():
    workspace, document = uuid4(), uuid4()
    editor = PrincipalContext(uuid4(), "editor", "researcher", workspace, "ws_editor")
    owner = PrincipalContext(uuid4(), "owner", "researcher", workspace, "ws_owner")
    key = f"collab:doc_lease:{workspace}:{document}"
    async with Redis.from_url(get_collab_settings().redis_url) as redis:
        try:
            await redis.ping()
        except ConnectionError:
            if os.getenv("CI") == "true":
                pytest.skip("Redis is unavailable")
            raise
        try:
            results = await asyncio.gather(
                acquire_agent_lease(redis, editor, document),
                acquire_document_lease(redis, owner, document, ttl_seconds=120),
                return_exceptions=True,
            )
            successes = [
                result for result in results if isinstance(result, GrantedDocumentLease)
            ]
            failures = [result for result in results if isinstance(result, AuthError)]
            assert len(successes) == len(failures) == 1
            assert failures[0].code == "DOCUMENT_LEASE_CONFLICT"
            assert 0 < await redis.ttl(key) <= 120
            await release_document_lease(redis, owner, document, None, force=True)

            agent = await acquire_agent_lease(redis, editor, document)
            await assert_document_lease(
                redis, editor, document, agent.lease_token, holder_type="agent"
            )
            with pytest.raises(AuthError) as failure:
                await assert_document_lease(redis, editor, document, agent.lease_token)
            assert failure.value.code == "DOCUMENT_LEASE_CONFLICT"
            await release_document_lease(
                redis, editor, document, agent.lease_token, holder_type="agent"
            )
            assert await get_document_lease(redis, workspace, document) is None
        finally:
            await redis.delete(key)
