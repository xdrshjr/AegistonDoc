import json
from io import BytesIO
from uuid import UUID

import httpx
import polars as pl
import pytest
from collab_server import dataset_frames as frames
from collab_server.main import create_app
from collab_server.models import Dataset
from openpyxl import Workbook
from shared_py.auth.security import AuthError
from shared_py.config import get_collab_settings
from shared_py.db.models import AuditLog
from shared_py.db.session import rls_session_scope
from shared_py.storage import ObjectStorage
from sqlalchemy import select, text

BASE = "/api/v1/datasets"
ROWS = [
    {"group": "A", "value": 1},
    {"group": "B", "value": 2},
    {"group": "C", "value": None},
]
CSV = b"group,value\nA,1\nB,2\nC,\n"


def payload(file_format: frames.FileFormat) -> bytes:
    if file_format == "csv":
        return CSV
    if file_format == "json":
        return json.dumps(ROWS).encode()
    output = BytesIO()
    if file_format == "xlsx":
        workbook = Workbook()
        workbook.active.append(list(ROWS[0]))
        for row in ROWS:
            workbook.active.append(list(row.values()))
        workbook.save(output)
        workbook.close()
    else:
        pl.from_dicts(ROWS).write_parquet(output)
    return output.getvalue()


@pytest.mark.parametrize("file_format", ["csv", "json", "xlsx", "parquet"])
def test_parse_frame_and_statistics(file_format: frames.FileFormat):
    frame = frames.read_frame(payload(file_format), file_format)
    assert frames.preview(frame, 50) == ROWS
    columns, summary = frames.describe(frame)
    assert columns[1].null_count == 1
    assert columns[1].unique_count == 2
    assert columns[1].missing_rate == pytest.approx(1 / 3)
    assert summary.numeric["value"].model_dump() == {
        "min": 1,
        "max": 2,
        "mean": 1.5,
        "median": 1.5,
        "std": pytest.approx(0.70710678),
    }


@pytest.mark.parametrize(
    ("file_format", "content"),
    [
        ("csv", b"a,a\n1,2"),
        ("json", b"[{}"),
        ("xlsx", b"invalid"),
        ("parquet", b"invalid"),
    ],
)
def test_malformed_files_are_validation_errors(
    file_format: frames.FileFormat, content: bytes
):
    with pytest.raises(AuthError) as error:
        frames.read_frame(content, file_format)
    assert error.value.status_code == 422


def test_pipeline_rules_and_constant_histogram():
    source = pl.DataFrame({"group": [" A ", " A ", None], "value": ["1", "1", None]})
    rules = [
        frames.CleanRule(op="trim_whitespace", column="group"),
        frames.CleanRule(op="fill_nulls", column="group", value="missing"),
        frames.CleanRule(op="cast_numeric", column="value"),
        frames.CleanRule(op="rename_column", column="value", new_name="score"),
        frames.CleanRule(op="filter_range", column="score", min=1, max=2),
        frames.CleanRule(op="deduplicate"),
    ]
    clean = frames.clean_frame(source, rules)
    assert frames.preview(clean) == [{"group": "A", "score": 1}]
    assert frames.preview(source)[0]["group"] == " A "
    histogram = frames.aggregate(
        clean, frames.AggregateDataset(chart_type="histogram", x_column="score")
    )
    assert histogram.categories == ["[1, 1]"]
    assert histogram.series[0].values == [1]


@pytest.mark.parametrize("chart", ["bar", "line", "pie", "scatter", "histogram"])
def test_polars_chart_series(chart: frames.ChartType):
    frame = frames.read_frame(
        b"group,x,y\nNorth,1,2\nSouth,1,4\nNorth,2,6\nSouth,3,8\n", "csv"
    )
    request = frames.AggregateDataset(
        chart_type=chart,
        x_column="y" if chart == "histogram" else "x",
        y_column=None if chart == "histogram" else "y",
        group_by=None if chart == "histogram" else "group",
        aggregation="sum" if chart in {"bar", "line", "pie"} else None,
        bins=2,
        limit=4 if chart == "scatter" else 2,
    )
    result = frames.aggregate(frame, request)
    assert result.stats.matched_rows == 4
    if chart == "scatter":
        assert [series.points for series in result.series] == [
            [(1, 2), (2, 6)],
            [(1, 4), (3, 8)],
        ]
    elif chart == "histogram":
        assert result.categories == ["[2, 5)", "[5, 8]"]
        assert result.series[0].values == [2, 2]
    else:
        assert result.stats.truncated
        assert result.categories == ["1", "2"]
        assert [series.values for series in result.series] == [[2, 6], [4, None]]


def test_rule_column_names_are_literal():
    frame = pl.DataFrame({"*": [1, None], "^x$": [None, 2], "x": [3, 4]})
    cleaned = frames.clean_frame(frame, [frames.CleanRule(op="drop_nulls", column="*")])
    assert frames.preview(cleaned) == [{"*": 1, "^x$": None, "x": 3}]
    chart = frames.aggregate(
        frame, frames.AggregateDataset(chart_type="bar", x_column="^x$")
    )
    assert chart.categories == ["2"]


@pytest.mark.parametrize("file_format", ["csv", "json", "xlsx", "parquet"])
async def test_upload_preview_and_workspace_rls(
    infrastructure_api, file_format: frames.FileFormat
):
    api = infrastructure_api
    ws = api.workspace
    owner = api.headers(ws.owner)
    viewer = api.headers(ws.viewer)
    private = api.headers(ws.owner, ws.private)
    files = {"file": (f"sample.{file_format}", payload(file_format))}
    first = await api.client.post(
        BASE, headers=owner, files=files, data={"name": "Shared"}
    )
    second = await api.client.post(BASE, headers=private, files=files)
    assert first.status_code == second.status_code == 201, (first.text, second.text)
    item = first.json()
    private_id = second.json()["id"]
    path = f"{BASE}/{item['id']}"
    assert item["file_format"] == file_format
    assert item["row_count"] == 3
    assert "storage_key" not in item
    listing = await api.client.get(BASE, headers=viewer)
    assert [row["id"] for row in listing.json()] == [item["id"]]
    detail = await api.client.get(path, headers=viewer, params={"preview_limit": 2})
    assert detail.json()["preview_rows"] == ROWS[:2]
    assert (
        await api.client.get(f"{BASE}/{private_id}", headers=viewer)
    ).status_code == 404
    assert (
        await api.client.get(f"{BASE}/{private_id}", headers=owner)
    ).status_code == 404
    async with rls_session_scope(ws.db.session_factory, ws.viewer.id) as session:
        assert await session.scalar(
            text("""
            SELECT relrowsecurity AND relforcerowsecurity FROM pg_class
            WHERE oid = 'public.datasets'::regclass
        """)
        )
        assert await session.scalar(
            text(
                "SELECT current_user = 'app_user' AND NOT rolbypassrls FROM pg_roles WHERE rolname = current_user"
            )
        )
        assert (
            await session.scalars(
                select(Dataset.id).where(
                    Dataset.id.in_([UUID(item["id"]), UUID(private_id)])
                )
            )
        ).all() == [UUID(item["id"])]


async def test_clean_save_copy_delete_and_audit(infrastructure_api):
    api = infrastructure_api
    ws = api.workspace
    editor = api.headers(ws.editor)
    viewer = api.headers(ws.viewer)
    files = {"file": ("sample.csv", CSV)}
    created = await api.client.post(BASE, headers=editor, files=files)
    assert created.status_code == 201, created.text
    dataset_id = UUID(created.json()["id"])
    path = f"{BASE}/{dataset_id}"
    storage: ObjectStorage = api.app.state.storage

    async def stored_key() -> str:
        async with rls_session_scope(ws.db.session_factory, ws.viewer.id) as session:
            key = await session.scalar(
                select(Dataset.storage_key).where(Dataset.id == dataset_id)
            )
            assert key
            return key

    old = await stored_key()
    assert await storage.exists(old)
    assert (await api.client.post(BASE, headers=viewer, files=files)).status_code == 403
    assert (await api.client.delete(path, headers=viewer)).status_code == 403
    rules = {"operations": [{"op": "drop_nulls", "columns": ["value"]}]}
    preview = await api.client.post(path + "/clean", headers=viewer, json=rules)
    assert preview.status_code == 200, preview.text
    assert preview.json()["before"] == {"row_count": 3, "null_count": 1}
    assert preview.json()["after"] == {"row_count": 2, "null_count": 0}
    assert preview.json()["dataset"] is None
    assert (await api.client.get(path, headers=viewer)).json()["row_count"] == 3

    write = {**rules, "preview_only": False}
    assert (
        await api.client.post(path + "/clean", headers=viewer, json=write)
    ).status_code == 403
    assert (
        await api.client.post(
            path + "/clean", headers=viewer, json={**write, "save_as_new": True}
        )
    ).status_code == 403
    saved = await api.client.post(path + "/clean", headers=editor, json=write)
    assert saved.status_code == 200, saved.text
    assert saved.json()["dataset"]["row_count"] == 2
    assert saved.json()["dataset"]["summary_json"]["null_count"] == 0
    new = await stored_key()
    assert new != old and await storage.exists(new) and not await storage.exists(old)
    copied = await api.client.post(
        path + "/clean",
        headers=editor,
        json={
            "operations": [{"op": "filter_range", "column": "value", "min": 2}],
            "preview_only": False,
            "save_as_new": True,
        },
    )
    assert copied.status_code == 200, copied.text
    assert copied.json()["dataset"]["id"] != str(dataset_id)
    assert copied.json()["dataset"]["row_count"] == 1
    assert (await api.client.get(path, headers=viewer)).json()["row_count"] == 2
    assert (await api.client.delete(path, headers=editor)).status_code == 204
    assert not await storage.exists(new)
    assert (await api.client.get(path, headers=viewer)).status_code == 404
    async with ws.db.session_factory.begin() as session:
        actions = await session.scalars(
            select(AuditLog.action).where(AuditLog.resource_id == str(dataset_id))
        )
        assert set(actions) == {"dataset.create", "dataset.clean", "dataset.delete"}


async def test_upload_body_limit_applies_to_chunked_requests():
    async def upload():
        yield b"x" * (frames.MAX_UPLOAD_BYTES + 256 * 1024)

    settings = get_collab_settings().model_copy(update={"phoenix_enabled": False})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(settings)), base_url="http://test"
    ) as client:
        response = await client.post(
            BASE,
            content=upload(),
            headers={"Content-Type": "multipart/form-data; boundary=example"},
        )
    assert response.status_code == 413


async def test_chart_queries_and_invalid_uploads(infrastructure_api):
    api = infrastructure_api
    ws = api.workspace
    owner = api.headers(ws.owner)
    viewer = api.headers(ws.viewer)
    created = await api.client.post(
        BASE,
        headers=owner,
        files={
            "file": (
                "observations.csv",
                b"group,x,y\nNorth,1,2\nSouth,1,4\nNorth,2,6\nSouth,3,8\n",
            ),
        },
    )
    assert created.status_code == 201, created.text
    path = BASE + "/" + created.json()["id"] + "/aggregate"
    for chart in ["bar", "line", "pie"]:
        result = await api.client.post(
            path,
            headers=viewer,
            json={
                "chart_type": chart,
                "x_column": "x",
                "y_column": "y",
                "group_by": "group",
                "aggregation": "sum",
                "limit": 2,
            },
        )
        assert result.status_code == 200, result.text
        data = result.json()
        assert data["categories"] == ["1", "2"]
        assert [series["values"] for series in data["series"]] == [[2, 6], [4, None]]
        assert data["stats"]["truncated"]
    result = await api.client.post(
        path,
        headers=viewer,
        json={
            "chart_type": "scatter",
            "x_column": "x",
            "y_column": "y",
            "group_by": "group",
        },
    )
    assert result.status_code == 200, result.text
    assert result.json()["series"][0]["points"] == [[1, 2], [2, 6]]
    result = await api.client.post(
        path,
        headers=viewer,
        json={
            "chart_type": "histogram",
            "x_column": "y",
            "bins": 2,
        },
    )
    assert result.status_code == 200, result.text
    assert result.json()["series"][0]["values"] == [2, 2]
    invalid = await api.client.post(
        path,
        headers=viewer,
        json={
            "chart_type": "scatter",
            "x_column": "group",
            "y_column": "y",
        },
    )
    assert invalid.status_code == 422
    for filename, content, status in [
        ("broken.xlsx", b"not a zip", 422),
        ("unknown.txt", b"data", 415),
        ("huge.csv", b"x" * (frames.MAX_UPLOAD_BYTES + 1), 413),
    ]:
        response = await api.client.post(
            BASE, headers=owner, files={"file": (filename, content)}
        )
        assert response.status_code == status, response.text
