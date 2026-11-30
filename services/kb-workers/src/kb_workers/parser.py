import base64
import hashlib
import html
import io
import json
import mimetypes
import os
import re
import shutil
import subprocess
from html.parser import HTMLParser
from importlib import import_module
from importlib.util import find_spec
from itertools import groupby
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Any, Literal

from fastapi import HTTPException
from pydantic import BaseModel, Field
from pypdf import PdfReader

type BBox = Annotated[list[float], Field(min_length=4, max_length=4)]

MAX_TEXT_CHUNK_CHARS = 3000
CHUNK_OVERLAP = 200
_WHITESPACE = re.compile(r"\s+")


class ParsedChunk(BaseModel):
    chunk_index: int = 0
    content_type: Literal["text", "formula", "table", "figure"]
    section_path: str = ""
    content: str
    latex_content: str | None = None
    structured_data: dict[str, Any] = Field(default_factory=dict)
    page_no: int = Field(default=1, ge=1)
    bbox: BBox | None = None
    figure_bytes: bytes | None = None
    figure_mime_type: str | None = None
    figure_oss_key: str | None = None


class ParsedDocument(BaseModel):
    page_count: int = Field(ge=1)
    parser_engine: str
    chunks: list[ParsedChunk]
    metadata: dict[str, Any] = Field(default_factory=dict)


class ChartSummaryDTO(BaseModel):
    title: str
    chart_type: str
    summary: str
    extracted_metrics: list[dict[str, str]]
    devices_mentioned: list[str]


def sort_dual_column_blocks(blocks, page_width=612.0):
    def box(block):
        return (block.get("bbox") if isinstance(block, dict) else block.bbox) or [
            0,
            0,
            page_width,
            0,
        ]

    result = []
    columns = []
    middle = page_width / 2

    def flush():
        result.extend(
            sorted(
                columns,
                key=lambda item: (box(item)[0] >= middle, box(item)[1], box(item)[0]),
            )
        )
        columns.clear()

    for item in sorted(blocks, key=lambda item: box(item)[1]):
        x0, _, x1, _ = box(item)
        if x0 < middle < x1:
            flush()
            result.append(item)
        else:
            columns.append(item)
    flush()
    return result


def _table(headers, rows):
    def markdown(row):
        return "| " + " | ".join(str(cell).replace("|", r"\|") for cell in row) + " |"

    def html_row(row, tag):
        return (
            "<tr>"
            + "".join(f"<{tag}>{html.escape(str(cell))}</{tag}>" for cell in row)
            + "</tr>"
        )

    data = {
        "headers": headers,
        "rows": rows,
        "html": "<table>"
        + html_row(headers, "th")
        + "".join(html_row(row, "td") for row in rows)
        + "</table>",
    }
    data["markdown"] = "\n".join(
        markdown(row) for row in [headers, ["---"] * len(headers), *rows]
    )
    return data


_CONTINUED = re.compile(r"\bcont(?:inued|\.)|续表", re.IGNORECASE)


def merge_cross_page_tables(chunks):
    result = []
    for item in chunks:
        if item.content_type == "table":
            data = item.structured_data
            data.setdefault("continued_pages", [item.page_no])
            data.setdefault("page_bboxes", {str(item.page_no): item.bbox})
            marker = (
                result[-1]
                if len(result) > 1
                and result[-1].content_type == "text"
                and result[-1].page_no == item.page_no
                and len(result[-1].content.splitlines()) == 1
                and _CONTINUED.search(result[-1].content)
                else None
            )
            previous = result[-2 if marker else -1] if result else None
            if previous and previous.content_type == "table":
                prior = previous.structured_data
                if (
                    prior["continued_pages"][-1] + 1 == item.page_no
                    and data.get("headers")
                    and len(data["headers"]) == len(prior.get("headers", []))
                ):
                    rows = list(data["rows"])
                    if data["headers"] != prior["headers"] and not _CONTINUED.search(
                        " ".join(data["headers"])
                    ):
                        rows.insert(0, data["headers"])
                    prior.update(_table(prior["headers"], prior["rows"] + rows))
                    prior["continued_pages"].extend(data["continued_pages"])
                    prior["page_bboxes"].update(data["page_bboxes"])
                    previous.content = prior["markdown"]
                    if marker:
                        result.pop()
                    continue
        item.chunk_index = len(result)
        result.append(item)
    return result


class _HTMLRows(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows = []
        self.cell = None

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.rows.append([])
        if tag in {"th", "td"}:
            self.cell = []

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag in {"th", "td"} and self.cell is not None and self.rows:
            self.rows[-1].append("".join(self.cell).strip())
            self.cell = None


def _read_table(body):
    if "<table" in body.lower():
        parser = _HTMLRows()
        parser.feed(body)
        rows = parser.rows
    else:
        rows = [
            [
                c.strip().replace(r"\|", "|")
                for c in re.split(
                    r"(?<!\\)\|", line.strip().removeprefix("|").removesuffix("|")
                )
            ]
            for line in body.splitlines()
            if "|" in line and not re.fullmatch(r"[\s:|\-]+", line)
        ]
    return (
        _table(rows[0], rows[1:])
        if rows
        else {"headers": [], "rows": [], "markdown": body, "html": html.escape(body)}
    )


def _picture(uri, root=None):
    match = re.fullmatch(r"data:(image/[\w.+-]+);base64,(.*)", uri, re.DOTALL)
    if match:
        return base64.b64decode(match[2], validate=True), match[1]
    if root and uri:
        path = (Path(root) / uri).resolve()
        if path.is_relative_to(Path(root).resolve()) and path.is_file():
            return path.read_bytes(), mimetypes.guess_type(path)[0]
    return None, None


def _document(chunks, engine, pages, widths):
    ordered = []
    for page, group in groupby(
        sorted(chunks, key=lambda c: c.page_no), lambda c: c.page_no
    ):
        ordered.extend(sort_dual_column_blocks(group, widths.get(page, 612)))
    section = ""
    for chunk in ordered:
        if chunk.structured_data.get("heading"):
            section = chunk.content
        chunk.section_path = section
    return ParsedDocument(
        page_count=pages, parser_engine=engine, chunks=merge_cross_page_tables(ordered)
    )


class MinerUAdapter:
    def parse_content_list(self, items, root=None, page_width=1000, *, page_count=1):
        chunks = []
        pages = page_count
        for item in items:
            page = item.get("page_idx", 0) + 1
            pages = max(page, pages)
            kind = item.get("type")
            content = item.get("text", "")
            data = {}
            image = mime = latex = None
            if kind == "text":
                if item.get("text_level"):
                    data["heading"] = True
            elif kind in {"equation", "interline_equation"}:
                latex = item.get("latex") or content
                kind, content = "formula", latex
            elif kind == "table":
                data = _read_table(item.get("table_body", ""))
                content = data["markdown"]
            elif kind == "image":
                kind = "figure"
                caption = item.get("img_caption", [])
                content = caption if isinstance(caption, str) else " ".join(caption)
                image, mime = _picture(item.get("img_path", ""), root)
            else:
                continue
            chunks.append(
                ParsedChunk(
                    content_type=kind,
                    content=content,
                    latex_content=latex,
                    structured_data=data,
                    page_no=page,
                    bbox=item.get("bbox"),
                    figure_bytes=image,
                    figure_mime_type=mime,
                )
            )
        return _document(
            chunks, "mineru", pages, dict.fromkeys(range(1, pages + 1), page_width)
        )

    def convert(self, path, root, command):
        subprocess.run(
            [command, "-p", str(path), "-o", str(root)],
            check=True,
            timeout=600,
            capture_output=True,
        )
        result = next(root.rglob("*content_list.json"))
        return self.parse_content_list(
            json.loads(result.read_text(encoding="utf-8")),
            result.parent,
            page_count=len(PdfReader(path).pages),
        )


class DoclingAdapter:
    def parse_json(self, doc, root=None):
        chunks = []
        widths = {}
        pages = doc.get("pages", {})
        texts = {
            item.get("self_ref"): item.get("text", "") for item in doc.get("texts", [])
        }
        for group in ("texts", "tables", "pictures"):
            for item in doc.get(group, []):
                label = item.get("label")
                if label in {"page_header", "page_footer", "caption"}:
                    continue
                for prov in item.get("prov") or [{}]:
                    page = prov.get("page_no", 1)
                    size = pages.get(str(page), pages.get(page, {})).get("size", {})
                    widths[page] = size.get("width", 612)
                    b = prov.get("bbox")
                    bbox = None
                    if b:
                        top, bottom = b["t"], b["b"]
                        if b.get("coord_origin") == "BOTTOMLEFT":
                            height = size.get("height", 792)
                            top, bottom = height - top, height - bottom
                        bbox = [b["l"], min(top, bottom), b["r"], max(top, bottom)]
                    content = item.get("text", "")
                    kind = "formula" if label == "formula" else "text"
                    image = mime = None
                    data = {}
                    if label in {"title", "section_header"}:
                        data["heading"] = True
                    if group == "tables":
                        kind = "table"
                        table = item["data"]
                        grid = [
                            [""] * table["num_cols"] for _ in range(table["num_rows"])
                        ]
                        for cell in table.get("table_cells", []):
                            grid[cell["start_row_offset_idx"]][
                                cell["start_col_offset_idx"]
                            ] = cell["text"]
                        data = _table(grid[0], grid[1:]) if grid else _table([], [])
                        content = data["markdown"]
                    elif group == "pictures":
                        kind = "figure"
                        content = " ".join(
                            texts.get(ref.get("$ref"), "")
                            for ref in item.get("captions", [])
                        )
                        image, mime = _picture(
                            (item.get("image") or {}).get("uri", ""), root
                        )
                    chunks.append(
                        ParsedChunk(
                            content_type=kind,
                            content=content,
                            latex_content=content if kind == "formula" else None,
                            page_no=page,
                            bbox=bbox,
                            structured_data=data,
                            figure_bytes=image,
                            figure_mime_type=mime,
                        )
                    )
        return _document(chunks, "docling", max([*map(int, pages), *widths, 1]), widths)

    def convert(self, path):
        converter_module = import_module("docling.document_converter")
        options = import_module(
            "docling.datamodel.pipeline_options"
        ).PdfPipelineOptions(generate_picture_images=True)
        formats = import_module("docling.datamodel.base_models").InputFormat
        converter = converter_module.DocumentConverter(
            format_options={
                formats.PDF: converter_module.PdfFormatOption(pipeline_options=options)
            }
        )
        return self.parse_json(
            converter.convert(path).document.export_to_dict(), path.parent
        )


_BLOCK = re.compile(
    r"(?P<formula>\$\$.*?\$\$|\\\[.*?\\\]|\\begin\{equation\}.*?\\end\{equation\})"
    r"|(?P<figure>!\[(?P<caption>[^]]*)\]\((?P<uri>[^)]*)\))"
    r"|(?P<table>^[ \t]*\|[^\n]*(?:\n[ \t]*\|[^\n]*)*"
    r"|^[^\n|]+\|[^\n]*\n[ \t:\-|]+(?=\n|$)(?:\n[^\n]*\|[^\n]*)*)",
    re.DOTALL | re.MULTILINE,
)


def _pdf_table_lines(text):
    """Convert runs of short, consistently aligned PDF cells to Markdown."""
    output = []
    run = []
    columns = []

    def flush():
        if len(run) > 1:
            output.append(
                _table(run[0][1], [cells for _, cells in run[1:]])["markdown"]
            )
        else:
            output.extend(line for line, _ in run)
        run.clear()

    for line in text.splitlines():
        cells = list(re.finditer(r"\S.*?(?= {3,}\S|$)", line.rstrip()))
        starts = [cell.start() for cell in cells]
        values = [cell[0] for cell in cells]
        if "|" in line or len(values) < 2 or any(len(value) > 45 for value in values):
            flush()
            columns = []
            output.append(line)
            continue
        if len(starts) != len(columns) or any(
            abs(a - b) > 2 for a, b in zip(starts, columns)
        ):
            flush()
            columns = starts
        run.append((line, values))
    flush()
    return "\n".join(output)


def _pdf_page(page, number):
    width, height = float(page.mediabox.width), float(page.mediabox.height)
    x_origin, y_origin = map(float, page.mediabox.lower_left)
    placements = {}
    inline_images = 0

    def find_images(operator, operands, matrix, _text_matrix):
        nonlocal inline_images
        if operator not in (b"Do", b"INLINE IMAGE"):
            return
        a, b, c, d, e, f = matrix
        xs = [x - x_origin for x in (e, e + a, e + c, e + a + c)]
        ys = [height - (y - y_origin) for y in (f, f + b, f + d, f + b + d)]
        if operator == b"Do":
            key = str(operands[0])
        else:
            key = f"~{inline_images}~"
            inline_images += 1
        placements.setdefault(key, []).append([min(xs), min(ys), max(xs), max(ys)])

    if len(page.images):
        plain = page.extract_text(visitor_operand_before=find_images)
    else:
        plain = page.extract_text()
    layout = page.extract_text(
        extraction_mode="layout", layout_mode_space_vertically=False
    )
    text = _pdf_table_lines(layout or plain)
    figures = []
    keys = page.images.keys()
    for key in keys:
        image = page.images[key]
        boxes = placements.get(key) if isinstance(key, str) else None
        for bbox in boxes or [[0, 0, width, height]]:
            figures.append(
                ParsedChunk(
                    content_type="figure",
                    content=image.name,
                    page_no=number,
                    bbox=bbox,
                    figure_bytes=image.data,
                    figure_mime_type=mimetypes.guess_type(image.name)[0],
                )
            )
    return text, figures, width, height


class BuiltinDocumentParser:
    def _text(self, text, page, width, height):
        chunks = []
        section = ""
        lines = text.count("\n") + 1

        def append(kind, body, start, end, **extra):
            body = body.strip()
            if not body and kind == "text":
                return
            # Approximate line coordinates for plain text with no layout metadata.
            bbox = [
                0,
                height * text.count("\n", 0, start) / lines,
                width,
                height * (1 + text.count("\n", 0, end)) / lines,
            ]
            chunks.append(
                ParsedChunk(
                    content_type=kind,
                    content=body,
                    page_no=page,
                    bbox=bbox,
                    section_path=section,
                    **extra,
                )
            )

        def append_text(start, stop):
            nonlocal section
            body = text[start:stop].lstrip()
            if body.startswith("#"):
                section = body.splitlines()[0].lstrip("# ")
            while stop - start > MAX_TEXT_CHUNK_CHARS:
                end = start + MAX_TEXT_CHUNK_CHARS
                # Prefer natural breaks in the latter half of the window.
                search_start = start + MAX_TEXT_CHUNK_CHARS // 2
                paragraph = text.rfind("\n\n", search_start, end)
                newline = text.rfind("\n", search_start, end)
                if paragraph >= 0:
                    end = paragraph + 2
                elif newline >= 0:
                    end = newline + 1
                else:
                    end = max(
                        (
                            m.end()
                            for m in _WHITESPACE.finditer(text, search_start, end)
                        ),
                        default=end,
                    )
                append("text", text[start:end], start, end)
                start = end - CHUNK_OVERLAP
                if not text[start - 1].isspace():
                    boundary = _WHITESPACE.search(text, start, end)
                    if boundary:
                        start = boundary.end()
            append("text", text[start:stop], start, stop)

        start = 0
        for match in _BLOCK.finditer(text):
            append_text(start, match.start())
            span = match.span()
            if match["formula"]:
                append("formula", match[0], *span, latex_content=match[0])
            elif match["table"]:
                data = _read_table(match[0])
                append("table", data["markdown"], *span, structured_data=data)
            else:
                image, mime = _picture(match["uri"])
                append(
                    "figure",
                    match["caption"],
                    *span,
                    figure_bytes=image,
                    figure_mime_type=mime,
                )
            start = match.end()
        append_text(start, len(text))
        return chunks

    def parse(self, raw: bytes, mime_type="text/plain"):
        chunks = []
        if mime_type == "application/pdf" or raw.lstrip().startswith(b"%PDF-"):
            reader = PdfReader(io.BytesIO(raw))
            for num, page in enumerate(reader.pages, 1):
                text, figures, width, height = _pdf_page(page, num)
                chunks.extend(self._text(text, num, width, height))
                chunks.extend(figures)
            count = len(reader.pages)
        else:
            pages = raw.decode("utf-8-sig").split("\f")
            for num, body in enumerate(pages, 1):
                chunks.extend(self._text(body, num, 612, 792))
            count = len(pages)
        return ParsedDocument(
            page_count=count,
            parser_engine="builtin",
            chunks=merge_cross_page_tables(chunks),
        )


def parse_document(raw, mime_type):
    errors = {}
    command = None
    if os.getenv("KB_MINERU_ENABLED", "").lower() in {"true", "1"}:
        command = shutil.which("mineru") or shutil.which("magic-pdf")
    if (mime_type == "application/pdf" or raw.lstrip().startswith(b"%PDF-")) and (
        command or find_spec("docling")
    ):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "input.pdf"
            path.write_bytes(raw)
            if command:
                try:
                    return MinerUAdapter().convert(path, root, command)
                except (
                    OSError,
                    ValueError,
                    KeyError,
                    TypeError,
                    StopIteration,
                    subprocess.SubprocessError,
                ) as exc:
                    errors["mineru"] = type(exc).__name__
            if find_spec("docling"):
                try:
                    return DoclingAdapter().convert(path)
                except Exception as exc:  # noqa: BLE001 - Optional converter failures fall back to the builtin parser.
                    errors["docling"] = type(exc).__name__
    parsed = BuiltinDocumentParser().parse(raw, mime_type)
    if errors:
        parsed.metadata["adapter_errors"] = errors
    return parsed


async def enrich_figures_with_vl(
    parsed, storage, model_hub, doc_id, *, created_keys=None
):
    for chunk in parsed.chunks:
        if chunk.content_type != "figure" or not chunk.figure_bytes:
            continue
        mime = chunk.figure_mime_type or "application/octet-stream"
        ext = mimetypes.guess_extension(mime) or ".bin"
        digest = hashlib.sha256(chunk.figure_bytes).hexdigest()
        chunk.figure_oss_key = (
            f"kb/figures/{doc_id}/p{chunk.page_no}_c{chunk.chunk_index}_{digest}{ext}"
        )
        if created_keys is None or not await storage.exists(chunk.figure_oss_key):
            await storage.put_bytes(
                chunk.figure_oss_key, chunk.figure_bytes, content_type=mime
            )
            if created_keys is not None:
                created_keys.append(chunk.figure_oss_key)
        try:
            model = await model_hub.get_chat_model("vision_vl")
        except HTTPException as exc:
            if exc.status_code not in (404, 409):
                raise
            chunk.structured_data["vl_status"] = "unconfigured"
            continue
        encoded = base64.b64encode(chunk.figure_bytes).decode("ascii")
        response = await model.with_structured_output(ChartSummaryDTO).ainvoke(
            [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            "text": "Summarize this signal processing figure and identify labeled devices and metrics.",
                        },
                        {
                            "type": "image_url",
                            "image_url": {"url": f"data:{mime};base64,{encoded}"},
                        },
                    ],
                }
            ]
        )
        summary = ChartSummaryDTO.model_validate(response)
        chunk.content = summary.summary
        chunk.structured_data.update(
            vl_summary=summary.model_dump(), vl_status="summarized"
        )
    return parsed
