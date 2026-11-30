from uuid import uuid4

from kb_server.models import KB_EMBEDDING_DIM, KbDocument, KbDocumentChunk
from sqlalchemy import update


async def test_embedding_slot_guard(service, monkeypatch):
    app, client, roles = service
    monkeypatch.setattr(app.state.settings, "openai_compatible_base_url", "")
    headers = roles["kb_admin"]
    path = "/api/v1/admin/model-slots/embedding"
    config = {
        "slot_type": "embedding",
        "provider": "vllm",
        "model_name": "model-one",
    }
    assert (await client.put(path, headers=headers, json=config)).status_code == 200

    vector = [1.0] + [0.0] * (KB_EMBEDDING_DIM - 1)
    sessions = app.state.db.session_factory
    async with sessions.begin() as session:
        doc = KbDocument(
            title="Embedding guard test", doc_type="paper", sha256=uuid4().hex
        )
        session.add(doc)
        await session.flush()
        embedded_chunk = KbDocumentChunk(
            document_id=doc.id,
            chunk_index=0,
            content_type="text",
            content="Embedded text",
            embedding=vector,
        )
        session.add_all(
            [
                embedded_chunk,
                KbDocumentChunk(
                    document_id=doc.id,
                    chunk_index=1,
                    content_type="text",
                    content="Text awaiting embedding",
                ),
            ]
        )
        await session.flush()
        chunk_id = embedded_chunk.id

    config = {
        **config,
        "max_concurrency": 4,
        "timeout_seconds": 30,
        "extra_config": {"batch_size": 1},
    }
    tuned = await client.put(path, headers=headers, json=config)
    assert tuned.status_code == 200
    assert tuned.json()["max_concurrency"] == 4
    assert tuned.json()["timeout_seconds"] == 30
    assert tuned.json()["extra_config"]["batch_size"] == 1

    def assert_space_conflict(response):
        assert response.status_code == 409
        assert response.json() == {
            "code": "KB_EMBEDDING_SPACE_IN_USE",
            "detail": "Cannot modify or delete embedding vector space while 1 "
            "embedded chunks exist; rebuild vectors first",
        }

    for changes in (
        {"model_name": "model-two"},
        {"base_url": "http://other.test/v1"},
        {"provider": "dashscope"},
        {"extra_config": {"send_dimensions": False}},
        {"slot_type": "chat"},
    ):
        assert_space_conflict(
            await client.put(path, headers=headers, json={**config, **changes})
        )
    assert_space_conflict(await client.delete(path, headers=headers))

    async def set_embedding(value):
        async with sessions.begin() as session:
            await session.execute(
                update(KbDocumentChunk)
                .where(KbDocumentChunk.id == chunk_id)
                .values(embedding=value)
            )

    await set_embedding(None)
    changed = await client.put(
        path, headers=headers, json={**config, "model_name": "model-two"}
    )
    assert changed.status_code == 200
    assert changed.json()["model_name"] == "model-two"
    assert (await client.delete(path, headers=headers)).status_code == 204

    await set_embedding(vector)
    assert_space_conflict(await client.put(path, headers=headers, json=config))
    assert (
        await client.put(path, headers=headers, json={**config, "slot_type": "chat"})
    ).status_code == 200
    assert_space_conflict(await client.put(path, headers=headers, json=config))
