import re
from decimal import Decimal, DecimalException
from uuid import UUID

from fastapi.encoders import jsonable_encoder
from sqlalchemy import delete, func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from .glossary import GlossaryNormalizer
from .graph_store import upsert_triple_in_graph
from .models import KbConflict, KbKnowledgeVersion, KbTriple

NUMBER = r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?"
UNIT = r"[A-Za-zµμ%°/]+"
MEASURE = re.compile(
    rf"({NUMBER})\s*({UNIT})?(?:\s*(?:-|–|—|~|至|to|\.\.)\s*({NUMBER})\s*({UNIT})?)?",
    re.IGNORECASE,
)
UNITS = {
    "khz": ("hz", "1000"),
    "mhz": ("hz", "1000000"),
    "ghz": ("hz", "1000000000"),
    "ms": ("s", ".001"),
    "us": ("s", ".000001"),
    "μs": ("s", ".000001"),
}


def _unit(name: str | None) -> tuple[str, str]:
    name = (name or "").strip().casefold()
    return UNITS.get(name, (name, "1"))


def parse_metric(value: str, unit: str | None = None):
    match = MEASURE.fullmatch(value.strip().replace("−", "-"))
    if not match:
        return None
    low, low_unit, high, high_unit = match.groups()
    left, left_scale = _unit(low_unit or high_unit or unit)
    right, right_scale = _unit(high_unit or low_unit or unit)
    if left != right:
        return None
    try:
        return left, sorted(
            (
                Decimal(low) * Decimal(left_scale),
                Decimal(high or low) * Decimal(right_scale),
            )
        )
    except DecimalException:
        return None


def conflict_severity(a, unit_a, b, unit_b):
    left, right = parse_metric(a, unit_a), parse_metric(b, unit_b)
    if left and right:
        if left[0] != right[0]:
            return "high"
        try:
            delta = max(
                abs(x / denominator - y / denominator)
                for x, y in zip(left[1], right[1], strict=True)
                for denominator in [max(abs(x), abs(y)) or 1]
            )
        except DecimalException:
            return "medium"
        if delta >= Decimal(".2"):
            return "high"
        return "medium" if delta >= Decimal(".05") else None
    if _unit(unit_a)[0] != _unit(unit_b)[0]:
        return "high"
    return (
        "medium"
        if "".join(a.split()).casefold() != "".join(b.split()).casefold()
        else None
    )


def snapshot(record):
    return jsonable_encoder(
        {
            col.key: getattr(record, col.key)
            for col in record.__table__.columns
            if col.key != "embedding"
        }
    )


async def record_knowledge_version(
    session: AsyncSession,
    *,
    entity_type: str,
    entity_id: UUID,
    version_no: int | None = None,
    snapshot,
    change_reason="",
    changed_by_id: UUID | None = None,
) -> KbKnowledgeVersion:
    await session.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
        {"key": f"{entity_type}/{entity_id}"},
    )
    latest = await session.scalar(
        select(func.max(KbKnowledgeVersion.version_no)).where(
            KbKnowledgeVersion.entity_type == entity_type,
            KbKnowledgeVersion.entity_id == entity_id,
        )
    )
    version = KbKnowledgeVersion(
        entity_type=entity_type,
        entity_id=entity_id,
        version_no=max(version_no or 1, (latest or 0) + 1),
        snapshot=snapshot,
        change_reason=change_reason,
        changed_by_id=changed_by_id,
    )
    session.add(version)
    await session.flush()
    return version


async def clear_open_conflicts(session: AsyncSession, triple_id: UUID) -> None:
    await session.execute(
        delete(KbConflict).where(
            KbConflict.resolution_status == "open",
            or_(
                KbConflict.triple_a_id == triple_id, KbConflict.triple_b_id == triple_id
            ),
        )
    )


async def detect_and_record_conflicts(
    session: AsyncSession, triple: KbTriple, normalizer: GlossaryNormalizer
) -> list[KbConflict]:
    if not triple.metric_value or triple.review_status == "rejected":
        return []
    key = normalizer.canonical_metric_key(
        triple.subject_name, triple.predicate, triple.object_name
    )
    await session.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"), {"key": key}
    )
    candidates = await session.scalars(
        select(KbTriple).where(
            KbTriple.document_id != triple.document_id,
            func.upper(func.btrim(KbTriple.predicate))
            == triple.predicate.strip().upper(),
            KbTriple.review_status != "rejected",
            KbTriple.metric_value.is_not(None),
        )
    )
    existing = {
        (row.triple_b_id if row.triple_a_id == triple.id else row.triple_a_id): row
        for row in await session.scalars(
            select(KbConflict)
            .where(
                or_(
                    KbConflict.triple_a_id == triple.id,
                    KbConflict.triple_b_id == triple.id,
                )
            )
            .with_for_update()
        )
    }
    conflicts = []
    for other in candidates:
        if not other.metric_value or key != normalizer.canonical_metric_key(
            other.subject_name, other.predicate, other.object_name
        ):
            continue
        severity = conflict_severity(
            triple.metric_value,
            triple.metric_unit,
            other.metric_value,
            other.metric_unit,
        )
        if not severity:
            continue
        a, b = sorted([triple, other], key=lambda t: t.id)
        assert a.metric_value is not None and b.metric_value is not None
        values = {
            "metric_key": key,
            "subject_name": triple.subject_name,
            "predicate": triple.predicate,
            "value_a": a.metric_value,
            "value_b": b.metric_value,
            "severity": severity,
        }
        current = existing.pop(other.id, None)
        if current:
            if current.resolution_status == "open":
                if current.triple_a_id != a.id:
                    values["value_a"], values["value_b"] = (
                        values["value_b"],
                        values["value_a"],
                    )
                for name, value in values.items():
                    setattr(current, name, value)
            continue
        conflict = KbConflict(
            triple_a_id=a.id,
            triple_b_id=b.id,
            **values,
        )
        session.add(conflict)
        conflicts.append(conflict)
    for obsolete in existing.values():
        if obsolete.resolution_status == "open":
            await session.delete(obsolete)
    await session.flush()
    return conflicts


async def sync_triple(session, triple, normalizer):
    triple.subject_name = normalizer.normalize_term(triple.subject_name)
    triple.object_name = normalizer.normalize_term(triple.object_name)
    triple.age_edge_id = await upsert_triple_in_graph(
        session,
        triple.subject_name,
        triple.subject_type,
        triple.predicate,
        triple.object_name,
        triple.object_type,
    )
    await session.flush()
    if triple.metric_value:
        await detect_and_record_conflicts(session, triple, normalizer)
    else:
        await clear_open_conflicts(session, triple.id)
