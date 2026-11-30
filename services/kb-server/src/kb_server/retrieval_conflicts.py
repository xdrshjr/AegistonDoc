from collections import defaultdict
from collections.abc import Collection
from itertools import chain, combinations, product
from uuid import UUID

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from .glossary import GlossaryNormalizer
from .knowledge_ops import conflict_severity
from .models import KbConflict, KbDocument, KbTriple
from .retrieval_schemas import ConflictComparison, ConflictSide


def triple_visibility(approved_only: bool):
    if approved_only:
        return (
            KbTriple.review_status == "approved",
            KbDocument.review_status == "approved",
        )
    return (KbTriple.review_status != "rejected",)


def metric_key(triple: KbTriple, normalizer: GlossaryNormalizer) -> str:
    return normalizer.canonical_metric_key(
        triple.subject_name, triple.predicate, triple.object_name
    )


def _side(triple: KbTriple, title: str, value: str) -> ConflictSide:
    return ConflictSide(
        triple_id=triple.id,
        document_id=triple.document_id,
        document_title=title,
        chunk_id=triple.chunk_id,
        page_no=triple.page_no,
        bbox=triple.bbox,
        value=value,
        unit=triple.metric_unit,
        condition=triple.condition,
    )


def _describe(side: ConflictSide) -> str:
    value = side.value
    if side.unit and not value.casefold().endswith(side.unit.casefold()):
        value += f" {side.unit}"
    return f"{side.document_title} (p. {side.page_no}): {value}"


async def compare_metric_conflicts(
    session: AsyncSession,
    chunk_ids: Collection[UUID],
    document_ids: Collection[UUID],
    normalizer: GlossaryNormalizer,
    *,
    triple_ids: Collection[UUID] = (),
    approved_only: bool = False,
    doc_types: Collection[str] = (),
) -> list[ConflictComparison]:
    if not (chunk_ids or document_ids or triple_ids):
        return []

    metrics = (
        select(KbTriple, KbDocument.title)
        .join(KbDocument, KbDocument.id == KbTriple.document_id)
        .where(
            *triple_visibility(approved_only),
            KbTriple.metric_value.is_not(None),
            KbTriple.metric_value != "",
        )
    )
    if doc_types:
        metrics = metrics.where(KbDocument.doc_type.in_(doc_types))

    anchors = (
        await session.execute(
            metrics.where(
                or_(
                    KbTriple.chunk_id.in_(chunk_ids),
                    KbTriple.document_id.in_(document_ids),
                    KbTriple.id.in_(triple_ids),
                )
            )
        )
    ).all()
    if not anchors:
        return []

    anchor_ids = {triple.id for triple, _ in anchors}
    keys = {metric_key(triple, normalizer) for triple, _ in anchors}
    entities = {
        normalizer.normalize_term(triple.subject_name).casefold()
        for triple, _ in anchors
    }
    aliases = entities | {
        alias
        for alias, canonical in normalizer.aliases.items()
        if canonical.casefold() in entities
    }
    records = list(
        await session.scalars(
            select(KbConflict)
            .where(
                or_(
                    KbConflict.triple_a_id.in_(anchor_ids),
                    KbConflict.triple_b_id.in_(anchor_ids),
                )
            )
            .order_by(KbConflict.id)
        )
    )
    linked_ids = {
        triple_id
        for record in records
        if record.resolution_status == "open"
        for triple_id in (record.triple_a_id, record.triple_b_id)
    }
    candidates = await session.execute(
        metrics.where(
            or_(
                KbTriple.id.in_(anchor_ids | linked_ids),
                func.lower(
                    func.regexp_replace(
                        func.btrim(KbTriple.subject_name), r"\s+", " ", "g"
                    )
                ).in_(aliases),
            )
        ).order_by(KbTriple.id)
    )

    groups: dict[str, list[KbTriple]] = defaultdict(list)
    by_id = {}
    for triple, title in candidates:
        key = metric_key(triple, normalizer)
        if key in keys:
            groups[key].append(triple)
        by_id[triple.id] = (triple, title)

    comparisons: dict[frozenset[UUID], ConflictComparison] = {}
    recorded_pairs = set()
    for record in records:
        pair = frozenset((record.triple_a_id, record.triple_b_id))
        recorded_pairs.add(pair)
        if record.resolution_status != "open" or not pair.issubset(by_id):
            continue
        a, title_a = by_id[record.triple_a_id]
        b, title_b = by_id[record.triple_b_id]
        if a.document_id != b.document_id:
            comparisons[pair] = _comparison(
                metric_key(a, normalizer),
                a,
                b,
                title_a,
                title_b,
                record.severity,
                record=record,
            )

    for key, group in groups.items():
        selected = [triple for triple in group if triple.id in anchor_ids]
        others = [triple for triple in group if triple.id not in anchor_ids]
        for a, b in chain(combinations(selected, 2), product(selected, others)):
            pair = frozenset((a.id, b.id))
            if a.document_id == b.document_id or pair in recorded_pairs:
                continue
            if b.id < a.id:
                a, b = b, a
            assert a.metric_value and b.metric_value
            severity = conflict_severity(
                a.metric_value, a.metric_unit, b.metric_value, b.metric_unit
            )
            if severity:
                comparisons[pair] = _comparison(
                    key, a, b, by_id[a.id][1], by_id[b.id][1], severity
                )
    order = {"high": 0, "medium": 1, "low": 2}
    return sorted(
        comparisons.values(),
        key=lambda item: (
            order[item.severity],
            item.metric_key,
            item.side_a.triple_id,
            item.side_b.triple_id,
        ),
    )


def _comparison(
    key: str,
    a: KbTriple,
    b: KbTriple,
    title_a: str,
    title_b: str,
    severity: str,
    *,
    record: KbConflict | None = None,
) -> ConflictComparison:
    assert severity in ("low", "medium", "high")
    assert a.metric_value and b.metric_value
    side_a = _side(a, title_a, record.value_a if record else a.metric_value)
    side_b = _side(b, title_b, record.value_b if record else b.metric_value)
    return ConflictComparison(
        conflict_id=record.id if record else None,
        metric_key=key,
        subject_name=a.subject_name,
        predicate=a.predicate,
        object_name=a.object_name,
        severity=severity,
        side_a=side_a,
        side_b=side_b,
        summary=f"{a.subject_name} {a.predicate} {a.object_name} differs across sources. "
        f"{_describe(side_a)} versus {_describe(side_b)}.",
    )
