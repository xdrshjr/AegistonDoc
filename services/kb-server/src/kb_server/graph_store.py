"""Transaction-scoped access to the signal processing graph."""

import json
import re
from collections.abc import Sequence
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from .models import KbTriple

KB_GRAPH_NAME = "kb_kg"
VERTEX_LABELS = ("Metric", "Algorithm", "Device", "Literature")
EDGE_LABELS = ("APPLIES_TO", "MEASURES", "CITES", "USES", "ACHIEVES", "BELONGS_TO")

# Matching a whole JSON string protects literal "::vertex" inside properties.
_AGTYPE_TOKEN = re.compile(r'"(?:\\.|[^"\\])*"|::(?:vertex|edge|path|numeric)\b')


async def ensure_age_search_path(session: AsyncSession) -> None:
    await session.execute(text('SET LOCAL search_path = ag_catalog, "$user", public'))


async def lock_graph_writes(session: AsyncSession) -> None:
    # AGE MERGE alone cannot enforce uniqueness between concurrent writers.
    await session.execute(text("SELECT pg_advisory_xact_lock(hashtext('kb_kg.merge'))"))


def parse_agtype(raw: Any) -> Any:
    if not isinstance(raw, str):
        return raw
    return json.loads(_AGTYPE_TOKEN.sub(lambda m: m[0] if m[0][0] == '"' else "", raw))


def _literal(value: str) -> str:
    # JSON supplies Cypher-compatible control and backslash escapes. Encoding $
    # also prevents entity data from terminating the outer SQL dollar quote.
    escaped = json.dumps(value, ensure_ascii=False)[1:-1]
    return "'" + escaped.replace("'", "\\'").replace("$", "\\u0024") + "'"


async def _query(session: AsyncSession, query: str):
    await ensure_age_search_path(session)
    connection = await session.connection()
    return await connection.exec_driver_sql(
        f"SELECT ag_catalog.agtype_out(result)::text FROM ag_catalog.cypher('{KB_GRAPH_NAME}', "
        f"$cypher${query}$cypher$) AS (result ag_catalog.agtype)"
    )


async def upsert_triple_in_graph(
    session: AsyncSession,
    subject_name: str,
    subject_type: str,
    predicate: str,
    object_name: str,
    object_type: str,
) -> str:
    if subject_type not in VERTEX_LABELS or object_type not in VERTEX_LABELS:
        raise ValueError("Unknown vertex label")
    if predicate not in EDGE_LABELS:
        raise ValueError("Unknown edge label")
    await lock_graph_writes(session)
    result = await _query(
        session,
        f"MERGE (s:{subject_type} {{name: {_literal(subject_name)}}}) "
        f"MERGE (o:{object_type} {{name: {_literal(object_name)}}}) "
        f"MERGE (s)-[r:{predicate}]->(o) RETURN id(r)",
    )
    return str(parse_agtype(result.scalar_one()))


async def remove_unused_edges(session: AsyncSession, edge_ids) -> None:
    if not edge_ids:
        return
    await lock_graph_writes(session)
    live = await session.scalars(
        select(KbTriple.age_edge_id).where(KbTriple.age_edge_id.in_(edge_ids))
    )
    unused = set(edge_ids).difference(live)
    if unused:
        ids = ", ".join(str(int(value)) for value in unused)
        await _query(session, f"MATCH ()-[r]->() WHERE id(r) IN [{ids}] DELETE r")


async def query_neighbors(
    session: AsyncSession,
    entity_names: Sequence[str],
    max_hops: int = 2,
    limit: int = 30,
) -> list[list[dict[str, Any]]]:
    """Return alternating vertices and edges along paths from the named entities."""
    if type(max_hops) is not int or max_hops < 1:
        raise ValueError("max_hops must be a positive integer")
    if type(limit) is not int or limit < 0:
        raise ValueError("limit must be a nonnegative integer")
    if not entity_names or not limit:
        return []
    names = ", ".join(_literal(name) for name in entity_names)
    result = await _query(
        session,
        f"MATCH p=(s)-[*1..{max_hops}]-(n) WHERE s.name IN [{names}] "
        f"RETURN p ORDER BY length(p), id(s), id(n) LIMIT {limit}",
    )
    return [parse_agtype(value) for value in result.scalars()]
