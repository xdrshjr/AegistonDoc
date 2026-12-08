import csv
import json
from datetime import date, time
from decimal import Decimal
from io import BytesIO, StringIO
from math import isfinite
from typing import Annotated, Literal, Self
from zipfile import ZipFile

import polars as pl
import polars.selectors as cs
from openpyxl import load_workbook
from pydantic import Field, FiniteFloat, StringConstraints, model_validator
from shared_py.auth.schemas import Schema
from shared_py.auth.security import AuthError

type FileFormat = Literal["csv", "json", "parquet", "xlsx"]
type Scalar = str | int | float | bool | None
type PreviewRow = dict[str, Scalar]
type ChartType = Literal["bar", "line", "scatter", "pie", "histogram"]
type Aggregation = Literal["sum", "mean", "median", "count", "min", "max"]
type ColumnName = Annotated[
    str, StringConstraints(min_length=1, max_length=255, pattern=r"^[^\x00-\x1f\x7f]+$")
]

FORMATS = {"csv", "json", "parquet", "xlsx"}
MAX_UPLOAD_BYTES = 16 * 1024 * 1024
MAX_FRAME_BYTES = 64 * 1024 * 1024
MAX_COLUMNS = 128
MAX_ROWS = 250_000
MAX_CELLS = 2_000_000


class NumericStats(Schema):
    min: float | None
    max: float | None
    mean: float | None
    median: float | None
    std: float | None


class DataTableColumn(Schema):
    name: str
    dtype: str
    numeric: bool
    null_count: int
    unique_count: int
    missing_rate: float


class DataTableSummary(Schema):
    null_count: int = 0
    numeric: dict[str, NumericStats] = Field(default_factory=dict)


class CleanRule(Schema):
    op: Literal[
        "drop_nulls",
        "fill_nulls",
        "deduplicate",
        "trim_whitespace",
        "filter_range",
        "rename_column",
        "cast_numeric",
    ]
    columns: list[ColumnName] = Field(default_factory=list, max_length=MAX_COLUMNS)
    column: ColumnName | None = None
    value: str | bool | int | FiniteFloat | None = None
    min: FiniteFloat | None = None
    max: FiniteFloat | None = None
    new_name: ColumnName | None = None

    @model_validator(mode="after")
    def validate_parameters(self) -> Self:
        if self.op in {"filter_range", "rename_column"} and (
            self.column is None or self.columns
        ):
            raise ValueError("Select exactly one column for this operation")
        if self.op == "filter_range":
            if self.min is None and self.max is None:
                raise ValueError("Provide at least one range bound")
            if self.min is not None and self.max is not None and self.min > self.max:
                raise ValueError("The lower bound must not exceed the upper bound")
        if self.op == "rename_column" and self.new_name is None:
            raise ValueError("Provide the new column name")
        if self.op == "fill_nulls" and (
            self.value is None or isinstance(self.value, str) and len(self.value) > 512
        ):
            raise ValueError("Provide a fill value of at most 512 characters")
        return self


class CleanDataTable(Schema):
    operations: list[CleanRule] = Field(min_length=1, max_length=20)
    preview_only: bool = True
    save_as_new: bool = False


class CleanCounts(Schema):
    row_count: int
    null_count: int


class AggregateDataTable(Schema):
    chart_type: ChartType
    x_column: ColumnName
    y_column: ColumnName | None = None
    group_by: ColumnName | None = None
    aggregation: Aggregation | None = None
    bins: int = Field(default=10, ge=2, le=100)
    limit: int = Field(default=50, ge=1, le=500)

    @model_validator(mode="after")
    def validate_chart(self) -> Self:
        if self.chart_type in {"scatter", "histogram"} and self.aggregation not in (
            {None} if self.chart_type == "scatter" else {None, "count"}
        ):
            raise ValueError("The selected chart uses raw points or bin counts")
        if self.chart_type == "scatter" and not self.y_column:
            raise ValueError("Scatter charts require a numeric Y column")
        if (
            self.chart_type != "histogram"
            and self.aggregation not in {None, "count"}
            and not self.y_column
        ):
            raise ValueError("Provide a numeric Y column for this aggregation")
        return self


class ChartSeries(Schema):
    name: str
    values: list[float | None] = Field(default_factory=list)
    points: list[tuple[float, float]] = Field(default_factory=list)


class ChartStats(Schema):
    row_count: int
    matched_rows: int
    displayed_items: int
    truncated: bool


class ChartData(Schema):
    categories: list[str] = Field(default_factory=list)
    series: list[ChartSeries]
    stats: ChartStats


def _invalid(detail: str) -> AuthError:
    return AuthError(422, "INVALID_DATA_TABLE", detail)


def _check_columns(names: list[str]) -> None:
    if not 0 < len(names) <= MAX_COLUMNS or len(set(names)) != len(names):
        raise _invalid(f"Expected 1–{MAX_COLUMNS} uniquely named columns")
    if any(
        not name.strip()
        or len(name) > 255
        or any(ord(char) < 32 or ord(char) == 127 for char in name)
        for name in names
    ):
        raise _invalid(
            "Column names must be nonempty, printable, and at most 255 characters"
        )


def _check_shape(rows: int, columns: int) -> None:
    if rows > MAX_ROWS or rows * columns > MAX_CELLS:
        raise _invalid(
            f"Data tables are limited to {MAX_ROWS} rows and {MAX_CELLS} cells"
        )


def _xlsx(content: bytes) -> pl.DataFrame:
    with ZipFile(BytesIO(content)) as archive:
        members = archive.infolist()
        if (
            len(members) > 2000
            or sum(item.file_size for item in members) > MAX_FRAME_BYTES
        ):
            raise _invalid("The expanded XLSX file exceeds the size limit")
    workbook = load_workbook(
        BytesIO(content), read_only=True, data_only=True, keep_links=False
    )
    try:
        sheet = workbook.worksheets[0]
        if sheet.max_column and sheet.max_column > MAX_COLUMNS:
            raise _invalid(f"Data tables are limited to {MAX_COLUMNS} columns")
        # Ignore cached dimensions, which may be inaccurate in externally generated XLSX files.
        sheet.reset_dimensions()  # type: ignore[attr-defined]
        rows = sheet.iter_rows(values_only=True)
        names = [
            str(value).strip() if value is not None else "" for value in next(rows, ())
        ]
        while names and not names[-1]:
            names.pop()
        _check_columns(names)
        width = len(names)
        values = []
        for row in rows:
            if any(value is not None for value in row[width:]):
                raise _invalid("XLSX contains cells beyond the named columns")
            _check_shape(len(values) + 1, width)
            values.append((*row[:width], *(None,) * max(0, width - len(row))))
        return pl.DataFrame(
            values, schema=names, orient="row", infer_schema_length=None, strict=False
        )
    finally:
        workbook.close()


def _json(content: bytes) -> pl.DataFrame:
    rows = json.loads(content)
    if (
        not isinstance(rows, list)
        or not rows
        or not all(isinstance(row, dict) for row in rows)
    ):
        raise _invalid("JSON must contain a nonempty array of row objects")
    names: dict[str, None] = {}
    for row in rows:
        names.update(dict.fromkeys(row))
        _check_shape(len(rows), len(names))
        if len(names) > MAX_COLUMNS:
            raise _invalid(f"Data tables are limited to {MAX_COLUMNS} columns")
    _check_columns(list(names))
    return pl.from_dicts(rows, infer_schema_length=None, strict=False)


def _col(name: str) -> pl.Expr:
    return cs.by_name(name).as_expr()


def _normalize(frame: pl.DataFrame) -> pl.DataFrame:
    expressions = [
        pl.when(_col(name).is_finite()).then(_col(name)).otherwise(None).alias(name)
        for name, dtype in frame.schema.items()
        if dtype.is_float()
    ]
    return frame.with_columns(expressions)


def read_frame(content: bytes, file_format: FileFormat) -> pl.DataFrame:
    if len(content) > MAX_FRAME_BYTES:
        raise _invalid("The stored data table exceeds the size limit")
    try:
        match file_format:
            case "csv":
                names = next(
                    csv.reader(StringIO(content.decode("utf-8-sig")), strict=True), []
                )
                _check_columns(names)
                frame = pl.read_csv(
                    content,
                    n_rows=min(MAX_ROWS, MAX_CELLS // len(names)) + 1,
                    infer_schema_length=None,
                )
            case "json":
                frame = _json(content)
            case "xlsx":
                frame = _xlsx(content)
            case "parquet":
                source = pl.scan_parquet(BytesIO(content))
                names = source.collect_schema().names()
                _check_columns(names)
                _check_shape(source.select(pl.len()).collect().item(), len(names))
                frame = source.collect()
        _check_columns(frame.columns)
        _check_shape(frame.height, frame.width)
        if frame.estimated_size() > MAX_FRAME_BYTES:
            raise _invalid("The expanded data table exceeds the size limit")
        return _normalize(frame)
    except AuthError:
        raise
    except (Exception, pl.exceptions.PanicException) as exc:
        # File decoders raise several implementation-specific exceptions for invalid input.
        raise _invalid(f"Invalid or unsupported {file_format.upper()} data") from exc


def parquet_bytes(frame: pl.DataFrame) -> bytes:
    output = BytesIO()
    try:
        frame.write_parquet(output)
    except (pl.exceptions.PolarsError, ValueError, TypeError) as exc:
        raise _invalid("The data table contains unsupported column values") from exc
    return output.getvalue()


def safe_value(value: object) -> Scalar:
    if isinstance(value, float):
        return value if isfinite(value) else None
    if isinstance(value, int) and abs(value) > 2**53 - 1:
        return str(value)
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, (date, time)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (dict, list)):
        value = json.dumps(value, ensure_ascii=False, default=str)
    if isinstance(value, bytes):
        value = value[:256].hex()
    return str(value).replace("\x00", "\ufffd")[:512]


def preview(frame: pl.DataFrame, limit: int = 50) -> list[PreviewRow]:
    return [
        {name: safe_value(value) for name, value in row.items()}
        for row in frame.head(limit).iter_rows(named=True)
    ]


def counts(frame: pl.DataFrame) -> CleanCounts:
    return CleanCounts(
        row_count=frame.height, null_count=sum(frame.null_count().row(0))
    )


def _number(value: object) -> float | None:
    if isinstance(value, (float, int, Decimal)) and isfinite(value):
        return float(value)
    return None


def describe(frame: pl.DataFrame) -> tuple[list[DataTableColumn], DataTableSummary]:
    columns = []
    numeric = {}
    for name, dtype in frame.schema.items():
        values = frame[name]
        missing = values.null_count()
        columns.append(
            DataTableColumn(
                name=name,
                dtype=str(dtype),
                numeric=dtype.is_numeric(),
                null_count=missing,
                unique_count=values.n_unique() - int(missing > 0),
                missing_rate=missing / frame.height if frame.height else 0,
            )
        )
        if dtype.is_numeric():
            numbers = values.cast(pl.Float64)
            numeric[name] = NumericStats(
                min=_number(numbers.min()),
                max=_number(numbers.max()),
                mean=_number(numbers.mean()),
                median=_number(numbers.median()),
                std=_number(numbers.std()),
            )
    return columns, DataTableSummary(
        null_count=sum(col.null_count for col in columns), numeric=numeric
    )


def _require_columns(frame: pl.DataFrame, names: list[str]) -> None:
    if any(name not in frame.schema for name in names):
        raise _invalid("A selected column does not exist")


def _numeric(frame: pl.DataFrame, name: str) -> pl.Expr:
    if not frame.schema[name].is_numeric():
        raise _invalid(f"Column {name} must be numeric")
    return _col(name).cast(pl.Float64)


def clean_frame(frame: pl.DataFrame, rules: list[CleanRule]) -> pl.DataFrame:
    for rule in rules:
        selected = list(
            dict.fromkeys([*rule.columns, *([rule.column] if rule.column else [])])
        )
        _require_columns(frame, selected)
        names = selected or frame.columns
        try:
            match rule.op:
                case "drop_nulls":
                    frame = frame.drop_nulls(cs.by_name(*names))
                case "deduplicate":
                    frame = frame.unique(subset=cs.by_name(*names), maintain_order=True)
                case "trim_whitespace":
                    if selected and any(
                        frame.schema[name] != pl.String for name in names
                    ):
                        raise _invalid("Whitespace trimming requires text columns")
                    frame = frame.with_columns(
                        _col(name).str.strip_chars()
                        for name in names
                        if frame.schema[name] == pl.String
                    )
                case "fill_nulls":
                    frame = frame.with_columns(
                        _col(name).fill_null(
                            pl.lit(rule.value).cast(frame.schema[name], strict=True)
                            if frame.schema[name] != pl.Null
                            else pl.lit(rule.value)
                        )
                        for name in names
                        if frame[name].null_count()
                    )
                case "cast_numeric":
                    frame = frame.with_columns(
                        _col(name).cast(pl.Float64, strict=False) for name in names
                    )
                case "rename_column":
                    assert rule.column is not None and rule.new_name is not None
                    frame = frame.rename({rule.column: rule.new_name})
                    _check_columns(frame.columns)
                case "filter_range":
                    assert rule.column is not None
                    values = _numeric(frame, rule.column)
                    frame = frame.filter(
                        values.is_between(
                            rule.min if rule.min is not None else float("-inf"),
                            rule.max if rule.max is not None else float("inf"),
                        )
                    )
        except (pl.exceptions.PolarsError, TypeError, ValueError) as exc:
            raise _invalid(f"Invalid data or parameters for {rule.op}") from exc
        if frame.estimated_size() > MAX_FRAME_BYTES:
            raise _invalid("The cleaned data table exceeds the size limit")
    return _normalize(frame)


def _label(value: object) -> str:
    parsed = safe_value(value)
    return "∅" if parsed is None else str(parsed)


def _chart(
    frame: pl.DataFrame, data: AggregateDataTable, *, x: pl.Expr, y: pl.Expr | None
) -> ChartData:
    source = frame.select(
        x.alias("x"),
        (_col(data.group_by) if data.group_by else pl.lit("")).alias("group"),
        *([y.alias("y")] if y is not None else []),
    ).drop_nulls(["x", *([] if y is None else ["y"])])
    matched = source.height
    groups = (
        source.group_by("group", maintain_order=True)
        .len()
        .sort("len", descending=True, maintain_order=True)
    )
    labels = [(_label(key), key) for key in groups.head(12)["group"].to_list()]
    partitions = (
        source.partition_by("group", as_dict=True)
        if groups.height <= 12
        else (
            source.join(
                groups.head(12).select("group"),
                on="group",
                nulls_equal=True,
                maintain_order="left",
            ).partition_by("group", as_dict=True)
        )
    )
    categories: list[str] = []
    series = []
    truncated = groups.height > 12
    if data.chart_type == "scatter":
        remaining = data.limit
        for label, key in labels:
            part = partitions[(key,)]
            points = [
                tuple(row) for row in part.head(remaining).select("x", "y").iter_rows()
            ]
            if points:
                series.append(ChartSeries(name=label, points=points))
            remaining -= len(points)
        displayed = data.limit - remaining
        truncated |= displayed < matched
    elif data.chart_type == "histogram":
        low = _number(source["x"].min())
        high = _number(source["x"].max())
        if low is not None and high is not None:
            bins = min(data.limit, data.bins) if low != high else 1
            # Compute the step without overflowing for opposite-sign extremes.
            step = high / bins - low / bins if bins > 1 else 0
            edges = [low * (1 - i / bins) + high * (i / bins) for i in range(bins + 1)]
            categories = [
                f"[{edges[i]:.6g}, {edges[i + 1]:.6g}{']' if i == bins - 1 else ')'}"
                for i in range(bins)
            ]
            for label, key in labels:
                bucket = (
                    ((pl.col("x") / bins - low / bins) / (step / bins))
                    .floor()
                    .clip(0, bins - 1)
                    if step and step / bins
                    else pl.lit(0)
                )
                sizes = (
                    partitions[(key,)]
                    .group_by(bucket.cast(pl.Int32).alias("bin"))
                    .len()
                )
                by_bin = dict(sizes.iter_rows())
                series.append(
                    ChartSeries(
                        name=label, values=[by_bin.get(i, 0) for i in range(bins)]
                    )
                )
        displayed = len(categories)
    else:
        measure = pl.col("y")
        value = {
            "sum": measure.sum(),
            "mean": measure.mean(),
            "median": measure.median(),
            "min": measure.min(),
            "max": measure.max(),
            "count": pl.len(),
        }[data.aggregation or ("mean" if y is not None else "count")]
        keys = source["x"].unique(maintain_order=True)
        if (
            frame.schema[data.x_column].is_numeric()
            or frame.schema[data.x_column].is_temporal()
        ):
            keys = keys.sort()
        chosen = keys.head(data.limit).to_list()
        categories = [_label(key) for key in chosen]
        for label, key in labels:
            values = dict(
                partitions[(key,)].group_by("x").agg(value.alias("value")).iter_rows()
            )
            results = [_number(values.get(category)) for category in chosen]
            if data.chart_type == "pie" and any(
                value is not None and value < 0 for value in results
            ):
                raise _invalid("Pie charts require nonnegative values")
            series.append(ChartSeries(name=label, values=results))
        displayed = len(chosen)
        truncated |= keys.len() > data.limit
    return ChartData(
        categories=categories,
        series=series,
        stats=ChartStats(
            row_count=frame.height,
            matched_rows=matched,
            displayed_items=displayed,
            truncated=truncated,
        ),
    )


def aggregate(frame: pl.DataFrame, data: AggregateDataTable) -> ChartData:
    _require_columns(
        frame, [name for name in (data.x_column, data.y_column, data.group_by) if name]
    )
    try:
        for name in (data.x_column, data.group_by):
            if name and frame.schema[name].is_nested():
                raise _invalid("Chart axes and groups require scalar columns")
        x = (
            _numeric(frame, data.x_column)
            if data.chart_type in {"scatter", "histogram"}
            else _col(data.x_column)
        )
        y = (
            _numeric(frame, data.y_column)
            if data.y_column
            and data.chart_type != "histogram"
            and data.aggregation != "count"
            else None
        )
        return _chart(frame, data, x=x, y=y)
    except (pl.exceptions.PolarsError, TypeError, ValueError) as exc:
        raise _invalid("The selected columns could not be aggregated") from exc
