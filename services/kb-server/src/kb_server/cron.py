import re
from datetime import UTC, datetime

BOUNDS = ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7))


def _field(field: str, low: int, high: int) -> set[int]:
    result = set()
    for item in field.split(","):
        if not re.fullmatch(r"(?:\*|[0-9]+-[0-9]+)(?:/[0-9]+)?|[0-9]+", item):
            raise ValueError(f"Invalid cron field: {item}")
        span, _, step_text = item.partition("/")
        step = int(step_text or "1")
        if span == "*":
            start, end = low, high
        else:
            first, _, last = span.partition("-")
            start, end = int(first), int(last or first)
        if not low <= start <= end <= high or step < 1:
            raise ValueError(f"Invalid cron range: {item}")
        result.update(range(start, end + 1, step))
    return result


def _parse(expr: str):
    fields = expr.split()
    if len(fields) != 5:
        raise ValueError("Expected five cron fields")
    return [_field(field, *bounds) for field, bounds in zip(fields, BOUNDS)]


def validate_cron_expr(expr: str) -> str:
    _parse(expr)
    return " ".join(expr.split())


def _minute(dt: datetime) -> datetime:
    return (
        (dt if dt.tzinfo else dt.replace(tzinfo=UTC))
        .astimezone(UTC)
        .replace(second=0, microsecond=0)
    )


def is_cron_due(expr: str, now: datetime, last_run_at: datetime | None) -> bool:
    minute, hour, day, month, weekday = _parse(expr)
    current = _minute(now)
    if last_run_at and current <= _minute(last_run_at):
        return False
    dom = current.day in day
    dow = current.isoweekday() in weekday or (
        current.isoweekday() == 7 and 0 in weekday
    )
    fields = expr.split()
    matches_day = (
        (dom and dow)
        if fields[2].startswith("*") or fields[4].startswith("*")
        else (dom or dow)
    )
    return (
        current.minute in minute
        and current.hour in hour
        and current.month in month
        and matches_day
    )
