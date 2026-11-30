from collections import defaultdict
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import PurePosixPath
from uuid import UUID

from shared_py.storage import ObjectStorage
from sqlalchemy import func, or_, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from .glossary import GlossaryNormalizer, KeywordTrie, load_glossary_normalizer
from .graph_store import query_neighbors
from .models import KbConflict, KbDocument, KbDocumentChunk, KbTriple
from .retrieval_conflicts import compare_metric_conflicts, triple_visibility
from .retrieval_schemas import (
    EdgeLabel,
    GraphEdgeItem,
    GraphNodeItem,
    GraphProvenanceResponse,
    GraphSubgraphResponse,
    KbTripleInfo,
    ProvenanceChunkItem,
    VertexLabel,
)


def entity_names_in(text: str, names: Sequence[str]) -> set[str]:
    trie = KeywordTrie({name.lower(): name.lower() for name in names})
    matched = {name for _, name in trie.longest_matches(text).values()}
    return {name for name in names if name.lower() in matched}


async def find_seed_entities(
    session: AsyncSession,
    query: str,
    normalized_query: str,
    matched_terms: Sequence[str],
    normalizer: GlossaryNormalizer,
    *,
    approved_only: bool,
) -> list[str]:
    mentions = {term.casefold() for term in matched_terms}
    aliases = [
        alias
        for alias, canonical in normalizer.aliases.items()
        if canonical.casefold() in mentions
    ]
    names = []
    for column in (KbTriple.subject_name, KbTriple.object_name):
        names.extend(
            await session.scalars(
                select(column)
                .join(KbDocument, KbDocument.id == KbTriple.document_id)
                .where(
                    *triple_visibility(approved_only),
                    or_(
                        func.strpos(query.lower(), func.lower(column)) > 0,
                        func.strpos(normalized_query.lower(), func.lower(column)) > 0,
                        func.lower(column).in_(aliases),
                    ),
                )
                .distinct()
            )
        )
    direct = entity_names_in(query, names) | entity_names_in(normalized_query, names)
    direct.update(
        name for name in names if normalizer.normalize_term(name).casefold() in mentions
    )
    return sorted(direct | set(matched_terms))


@dataclass
class GraphHit:
    triple: KbTriple
    hops: int
    frequency: int = 1


def _edge_key(triple: KbTriple) -> tuple[str, str, str, str, str]:
    return (
        triple.subject_type,
        triple.subject_name,
        triple.predicate,
        triple.object_type,
        triple.object_name,
    )


def _path_edges(
    path: list[dict],
) -> Iterator[tuple[str, tuple[str, str, str, str, str]]]:
    for offset in range(1, len(path), 2):
        left, edge, right = path[offset - 1 : offset + 2]
        source, target = (
            (left, right) if edge["start_id"] == left["id"] else (right, left)
        )
        yield (
            str(edge["id"]),
            (
                source["label"],
                source["properties"]["name"],
                edge["label"],
                target["label"],
                target["properties"]["name"],
            ),
        )


async def graph_hits(
    session: AsyncSession,
    seeds: Sequence[str],
    *,
    max_hops: int,
    path_limit: int,
    approved_only: bool = False,
) -> list[GraphHit]:
    paths = [
        list(_path_edges(path))
        for path in await query_neighbors(
            session, seeds, max_hops=max_hops, limit=path_limit
        )
    ]
    edges = {edge_id: key for path in paths for edge_id, key in path}
    if not edges:
        return []

    signature = tuple_(
        KbTriple.subject_type,
        KbTriple.subject_name,
        KbTriple.predicate,
        KbTriple.object_type,
        KbTriple.object_name,
    )
    triples = await session.scalars(
        select(KbTriple)
        .join(KbDocument, KbDocument.id == KbTriple.document_id)
        .where(
            *triple_visibility(approved_only),
            or_(
                KbTriple.age_edge_id.in_(edges),
                KbTriple.age_edge_id.is_(None) & signature.in_(set(edges.values())),
            ),
        )
    )
    by_edge = defaultdict(list)
    ids_by_key = {key: edge_id for edge_id, key in edges.items()}
    for triple in triples:
        by_edge[triple.age_edge_id or ids_by_key[_edge_key(triple)]].append(triple)

    hits: dict[UUID, GraphHit] = {}
    for path in paths:
        for hops, (edge_id, _) in enumerate(path, 1):
            if edge_id not in by_edge:
                break
            for triple in by_edge[edge_id]:
                if hit := hits.get(triple.id):
                    hit.hops = min(hit.hops, hops)
                    hit.frequency += 1
                else:
                    hits[triple.id] = GraphHit(triple, hops)
    return sorted(
        hits.values(), key=lambda hit: (hit.hops, -hit.frequency, hit.triple.id)
    )


async def graph_items(
    session: AsyncSession, triples: Sequence[KbTriple]
) -> tuple[list[GraphNodeItem], list[GraphEdgeItem]]:
    if not triples:
        return [], []
    ids = [triple.id for triple in triples]
    conflicts = defaultdict(set)
    for row in await session.scalars(
        select(KbConflict).where(
            KbConflict.resolution_status == "open",
            or_(KbConflict.triple_a_id.in_(ids), KbConflict.triple_b_id.in_(ids)),
        )
    ):
        conflicts[row.triple_a_id].add(row.id)
        conflicts[row.triple_b_id].add(row.id)

    edges = []
    nodes: dict[str, GraphNodeItem] = {}
    node_conflicts = defaultdict(set)
    for triple in triples:
        source = f"{triple.subject_type}:{triple.subject_name}"
        target = f"{triple.object_type}:{triple.object_name}"
        for node_id, name, label in (
            (source, triple.subject_name, triple.subject_type),
            (target, triple.object_name, triple.object_type),
        ):
            if node_id not in nodes:
                nodes[node_id] = GraphNodeItem.model_validate(
                    {"id": node_id, "name": name, "label": label}
                )
        for node_id in {source, target}:
            nodes[node_id].degree += 1
            node_conflicts[node_id].update(conflicts.get(triple.id, ()))
        edges.append(
            GraphEdgeItem.model_validate(
                {
                    "id": str(triple.id),
                    "source": source,
                    "target": target,
                    "predicate": triple.predicate,
                    "triple_id": triple.id,
                    "document_id": triple.document_id,
                    "chunk_id": triple.chunk_id,
                    "page_no": triple.page_no,
                    "bbox": triple.bbox,
                    "metric_value": triple.metric_value,
                    "metric_unit": triple.metric_unit,
                    "condition": triple.condition,
                    "review_status": triple.review_status,
                }
            )
        )
    for node_id, node in nodes.items():
        node.open_conflict_count = len(node_conflicts[node_id])
    return list(nodes.values()), edges


async def _entity_variants(
    session: AsyncSession, entity_name: str, normalizer: GlossaryNormalizer
) -> list[str]:
    canonical = normalizer.normalize_term(entity_name).casefold()
    names = set()
    for column in (KbTriple.subject_name, KbTriple.object_name):
        names.update(
            await session.scalars(
                select(column)
                .where(
                    func.lower(column).in_(
                        {entity_name.casefold(), canonical}
                        | {
                            alias
                            for alias, name in normalizer.aliases.items()
                            if name.casefold() == canonical
                        }
                    ),
                    KbTriple.review_status != "rejected",
                )
                .distinct()
            )
        )
    return sorted(names | {entity_name, normalizer.normalize_term(entity_name)})


async def get_subgraph(
    session: AsyncSession,
    *,
    entity_name: str | None,
    q: str | None,
    entity_types: Sequence[VertexLabel],
    predicates: Sequence[EdgeLabel],
    max_hops: int,
    limit: int,
) -> GraphSubgraphResponse:
    query = select(KbTriple).where(KbTriple.review_status != "rejected")
    if entity_name:
        normalizer = await load_glossary_normalizer(session)
        seeds = await _entity_variants(session, entity_name, normalizer)
        hits = await graph_hits(
            session, seeds, max_hops=max_hops, path_limit=max(200, limit * 5)
        )
        ranking = {hit.triple.id: index for index, hit in enumerate(hits)}
        query = query.where(KbTriple.id.in_(ranking))
    if q:
        query = query.where(
            or_(
                KbTriple.subject_name.icontains(q, autoescape=True),
                KbTriple.object_name.icontains(q, autoescape=True),
            )
        )
    if entity_types:
        query = query.where(
            or_(
                KbTriple.subject_type.in_(entity_types),
                KbTriple.object_type.in_(entity_types),
            )
        )
    if predicates:
        query = query.where(KbTriple.predicate.in_(predicates))

    if entity_name:
        triples = sorted(
            await session.scalars(query), key=lambda triple: ranking[triple.id]
        )
        total = len(triples)
    else:
        total = (
            await session.scalar(select(func.count()).select_from(query.subquery()))
            or 0
        )
        triples = list(await session.scalars(query.order_by(KbTriple.id).limit(limit)))
    nodes, edges = await graph_items(session, triples[:limit])
    return GraphSubgraphResponse(nodes=nodes, edges=edges, total_triples=total)


async def get_provenance(
    session: AsyncSession,
    storage: ObjectStorage,
    *,
    entity_name: str | None,
    triple_id: UUID | None,
) -> GraphProvenanceResponse:
    normalizer = await load_glossary_normalizer(session)
    query = select(KbTriple).where(KbTriple.review_status != "rejected")
    if triple_id is not None:
        query = query.where(KbTriple.id == triple_id)
    if entity_name:
        names = await _entity_variants(session, entity_name, normalizer)
        query = query.where(
            or_(KbTriple.subject_name.in_(names), KbTriple.object_name.in_(names))
        )
    triples = list(await session.scalars(query.order_by(KbTriple.id)))
    conflicts = await compare_metric_conflicts(
        session, (), (), normalizer, triple_ids=[triple.id for triple in triples]
    )
    chunk_ids = {triple.chunk_id for triple in triples if triple.chunk_id}
    chunk_ids.update(
        side.chunk_id
        for conflict in conflicts
        for side in (conflict.side_a, conflict.side_b)
        if side.chunk_id
    )
    chunks = []
    if chunk_ids:
        rows = (
            await session.execute(
                select(KbDocumentChunk, KbDocument)
                .options(defer(KbDocumentChunk.embedding))
                .join(KbDocument, KbDocument.id == KbDocumentChunk.document_id)
                .where(KbDocumentChunk.id.in_(chunk_ids))
                .order_by(KbDocumentChunk.document_id, KbDocumentChunk.chunk_index)
            )
        ).all()
        download_urls: dict[str, str] = {}
        for chunk, doc in rows:
            if doc.oss_key and doc.oss_key not in download_urls:
                download_urls[doc.oss_key] = storage.presign_get(
                    doc.oss_key,
                    download_filename=doc.file_name or None,
                    content_type=doc.mime_type,
                ).url
            figure_url = None
            if chunk.figure_oss_key:
                figure_url = storage.presign_get(
                    chunk.figure_oss_key,
                    download_filename=PurePosixPath(chunk.figure_oss_key).name,
                ).url
            chunks.append(
                ProvenanceChunkItem(
                    chunk_id=chunk.id,
                    document_id=doc.id,
                    document_title=doc.title,
                    file_name=doc.file_name,
                    mime_type=doc.mime_type,
                    page_no=chunk.page_no,
                    bbox=chunk.bbox,
                    content_type=chunk.content_type,
                    section_path=chunk.section_path,
                    content=chunk.content,
                    latex_content=chunk.latex_content,
                    figure_oss_key=chunk.figure_oss_key,
                    download_url=download_urls.get(doc.oss_key),
                    figure_url=figure_url,
                )
            )
    return GraphProvenanceResponse(
        entity_name=entity_name,
        triples=[KbTripleInfo.model_validate(triple) for triple in triples],
        chunks=chunks,
        conflicts=conflicts,
    )
