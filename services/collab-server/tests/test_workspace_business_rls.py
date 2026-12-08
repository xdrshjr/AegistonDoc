from uuid import uuid4

import pytest
from shared_py.db.session import rls_session_scope
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

TABLES = [
    (
        "documents",
        "title, created_by_id, updated_by_id",
        "'Draft', :owner, :owner",
        "title",
    ),
    ("chat_threads", "title, created_by_id", "'Thread', :owner", "title"),
    (
        "project_memories",
        "scope, memory_key, content_markdown",
        "'glossary', 'key', 'Glossary'",
        "content_markdown",
    ),
    (
        "data_tables",
        "name, file_format, storage_key, created_by_id",
        "'Data', 'csv', 'files/data.csv', :owner",
        "name",
    ),
]


@pytest.mark.parametrize(("table", "columns", "values", "update_column"), TABLES)
async def test_force_rls_under_app_user(
    workspace, table: str, columns: str, values: str, update_column: str
):
    db = workspace.db
    insert = text(
        f"INSERT INTO public.{table} (id, workspace_id, {columns}) VALUES (:id, :ws, {values})"
    )
    team_row, private_row = uuid4(), uuid4()
    common = {
        "owner": workspace.owner.id,
        "team_row": team_row,
        "private_row": private_row,
    }
    async with rls_session_scope(db.session_factory, workspace.owner.id) as session:
        assert await session.scalar(
            text("""
            SELECT rolname = 'app_user' AND NOT rolsuper AND NOT rolbypassrls
            FROM pg_roles WHERE rolname = current_user
        """)
        )
        assert await session.scalar(
            text("""
            SELECT relrowsecurity AND relforcerowsecurity
            FROM pg_class JOIN pg_namespace ON pg_namespace.oid = relnamespace
            WHERE nspname = 'public' AND relname = :table
        """),
            {"table": table},
        )
        await session.execute(insert, {**common, "id": team_row, "ws": workspace.team})
        await session.execute(
            insert, {**common, "id": private_row, "ws": workspace.private}
        )

    read = text(f"SELECT id FROM public.{table} WHERE id IN (:team_row, :private_row)")
    async with db.session_factory.begin() as session:
        assert not (await session.scalars(read, common)).all()
    async with rls_session_scope(db.session_factory, workspace.viewer.id) as session:
        assert (await session.scalars(read, common)).all() == [team_row]
        for sql in (
            f"UPDATE public.{table} SET {update_column} = 'Denied' WHERE id = :team_row RETURNING id",
            f"DELETE FROM public.{table} WHERE id = :team_row RETURNING id",
        ):
            assert not (await session.scalars(text(sql), common)).all()
    with pytest.raises(DBAPIError) as denied:
        async with rls_session_scope(
            db.session_factory, workspace.viewer.id
        ) as session:
            await session.execute(
                insert, {**common, "id": uuid4(), "ws": workspace.team}
            )
    assert getattr(denied.value.orig, "sqlstate", None) == "42501"

    async with rls_session_scope(db.session_factory, workspace.editor.id) as session:
        assert (
            await session.scalar(
                text(f"""
            UPDATE public.{table} SET {update_column} = 'Edited'
            WHERE id = :team_row RETURNING {update_column}
        """),
                common,
            )
            == "Edited"
        )
    with pytest.raises(DBAPIError) as denied:
        async with rls_session_scope(
            db.session_factory, workspace.editor.id
        ) as session:
            await session.execute(
                text(
                    f"UPDATE public.{table} SET workspace_id = :ws WHERE id = :team_row"
                ),
                {**common, "ws": workspace.private},
            )
    assert getattr(denied.value.orig, "sqlstate", None) == "42501"


async def test_preference_privacy_and_document_references(workspace):
    db, shared, personal, doc_id = workspace.db, uuid4(), uuid4(), uuid4()
    params = {
        "shared": shared,
        "personal": personal,
        "doc": doc_id,
        "team": workspace.team,
        "private": workspace.private,
        "owner": workspace.owner.id,
    }
    async with rls_session_scope(db.session_factory, workspace.owner.id) as session:
        await session.execute(
            text("""
            INSERT INTO public.documents (id, workspace_id, title, created_by_id, updated_by_id)
            VALUES (:doc, :team, 'Draft', :owner, :owner)
        """),
            params,
        )
        await session.execute(
            text("""
            INSERT INTO public.project_memories (id, workspace_id, document_id, scope, owner_user_id, memory_key, content_markdown)
            VALUES (:shared, :team, :doc, 'glossary', NULL, 'key', 'Shared'),
                   (:personal, :team, :doc, 'user_preference', :owner, 'key', 'Private')
        """),
            params,
        )
        await session.execute(
            text("""
            INSERT INTO public.chat_threads (id, workspace_id, document_id, title, created_by_id)
            VALUES (:shared, :team, :doc, 'Thread', :owner)
        """),
            params,
        )

    memories = text(
        "SELECT content_markdown FROM public.project_memories WHERE id IN (:shared, :personal)"
    )
    async with rls_session_scope(db.session_factory, workspace.owner.id) as session:
        assert set(await session.scalars(memories, params)) == {"Shared", "Private"}
    for actor in (workspace.editor, workspace.viewer):
        async with rls_session_scope(db.session_factory, actor.id) as session:
            assert list(await session.scalars(memories, params)) == ["Shared"]
            assert not await session.scalar(
                text(
                    "DELETE FROM public.project_memories WHERE id = :personal RETURNING id"
                ),
                params,
            )
    with pytest.raises(DBAPIError) as denied:
        async with rls_session_scope(
            db.session_factory, workspace.editor.id
        ) as session:
            await session.execute(
                text("""
                INSERT INTO public.project_memories (id, workspace_id, scope, owner_user_id, memory_key, content_markdown)
                VALUES (:id, :team, 'user_preference', :owner, 'key', 'Forged ownership')
            """),
                {**params, "id": uuid4()},
            )
    assert getattr(denied.value.orig, "sqlstate", None) == "42501"

    with pytest.raises(DBAPIError) as invalid_reference:
        async with rls_session_scope(db.session_factory, workspace.owner.id) as session:
            await session.execute(
                text(
                    "UPDATE public.chat_threads SET workspace_id = :private WHERE id = :shared"
                ),
                params,
            )
    assert getattr(invalid_reference.value.orig, "sqlstate", None) == "23503"

    async with rls_session_scope(db.session_factory, workspace.editor.id) as session:
        await session.execute(
            text("DELETE FROM public.documents WHERE id = :doc"), params
        )
    async with rls_session_scope(db.session_factory, workspace.owner.id) as session:
        for table in ("chat_threads", "project_memories"):
            assert (
                await session.execute(
                    text(f"""
                SELECT workspace_id, document_id FROM public.{table} WHERE id = :shared
            """),
                    params,
                )
            ).one() == (workspace.team, None)
