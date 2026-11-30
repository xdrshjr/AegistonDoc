import io
from itertools import pairwise
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException
from kb_server.glossary import GlossaryNormalizer, Term
from kb_server.knowledge_ops import conflict_severity, parse_metric
from kb_workers.extractor import (
    ExtractedTriple,
    embed_chunks,
    extract_triples_for_chunks,
    resolve_embedding_model,
)
from kb_workers.parser import (
    CHUNK_OVERLAP,
    MAX_TEXT_CHUNK_CHARS,
    BuiltinDocumentParser,
    DoclingAdapter,
    MinerUAdapter,
    ParsedChunk,
    enrich_figures_with_vl,
    merge_cross_page_tables,
    sort_dual_column_blocks,
)
from pydantic import ValidationError
from pypdf import PdfWriter
from pypdf.generic import (
    DecodedStreamObject,
    DictionaryObject,
    NameObject,
    NumberObject,
)


def test_dual_column_order():
    blocks = [
        {"text": name, "bbox": bbox}
        for name, bbox in [
            ("right", [340, 60, 560, 120]),
            ("left 2", [50, 110, 290, 150]),
            ("title", [50, 10, 560, 40]),
            ("left 1", [50, 70, 290, 105]),
            ("table", [50, 170, 560, 200]),
            ("right bottom", [340, 215, 560, 240]),
            ("left bottom", [50, 220, 290, 245]),
        ]
    ]
    assert [b["text"] for b in sort_dual_column_blocks(blocks)] == [
        "title",
        "left 1",
        "left 2",
        "right",
        "table",
        "left bottom",
        "right bottom",
    ]


def test_cross_page_tables():
    chunks = [
        ParsedChunk(
            content_type="table",
            content="",
            page_no=page,
            bbox=box,
            structured_data={"headers": ["Parameter", "Value"], "rows": [row]},
        )
        for page, box, row in [
            (2, [0, 600, 610, 780], ["SNR", "62 dB"]),
            (3, [0, 10, 610, 180], ["NF", "3 dB"]),
        ]
    ]
    box_a, box_b = [c.bbox for c in chunks]
    (table,) = merge_cross_page_tables(chunks)
    assert table.page_no == 2 and table.bbox == box_a
    assert table.structured_data["continued_pages"] == [2, 3]
    assert table.structured_data["page_bboxes"] == {"2": box_a, "3": box_b}
    assert table.structured_data["rows"] == [["SNR", "62 dB"], ["NF", "3 dB"]]
    assert (
        "<td>NF</td>" in table.structured_data["html"]
        and "| NF | 3 dB |" in table.content
    )


def test_mineru(tmp_path):
    (tmp_path / "chart.png").write_bytes(b"crop")
    doc = MinerUAdapter().parse_content_list(
        [
            {
                "type": "text",
                "text": "Title",
                "text_level": 1,
                "page_idx": 0,
                "bbox": [10, 0, 990, 50],
            },
            {
                "type": "equation",
                "text": r"x = \alpha",
                "page_idx": 0,
                "bbox": [10, 70, 200, 90],
            },
            {
                "type": "image",
                "img_caption": ["Block diagram"],
                "img_path": "chart.png",
                "page_idx": 0,
                "bbox": [550, 65, 950, 250],
            },
            {
                "type": "table",
                "table_body": "<table><tr><th>Parameter</th></tr><tr><td>SNR</td></tr></table>",
                "page_idx": 1,
                "bbox": [10, 20, 600, 80],
            },
            {
                "type": "table",
                "table_body": "| Parameter |\n| --- |\n| NF |",
                "page_idx": 2,
                "bbox": [10, 20, 600, 80],
            },
        ],
        tmp_path,
    )
    text, formula, figure, table = doc.chunks
    assert doc.page_count == 3 and doc.parser_engine == "mineru"
    assert text.content == "Title"
    assert formula.latex_content == r"x = \alpha" and formula.page_no == 1
    assert figure.figure_bytes == b"crop" and figure.figure_mime_type == "image/png"
    assert table.structured_data["continued_pages"] == [2, 3]


def test_docling():
    prov = [
        {
            "page_no": 2,
            "bbox": {
                "l": 10,
                "t": 780,
                "r": 200,
                "b": 760,
                "coord_origin": "BOTTOMLEFT",
            },
        }
    ]
    parsed = DoclingAdapter().parse_json(
        {
            "pages": {
                "1": {"size": {"width": 612, "height": 800}},
                "2": {"size": {"width": 612, "height": 800}},
            },
            "texts": [{"label": "formula", "text": "x = 1", "prov": prov}],
            "tables": [
                {
                    "prov": prov,
                    "data": {
                        "num_cols": 1,
                        "num_rows": 2,
                        "table_cells": [
                            {
                                "start_row_offset_idx": 0,
                                "start_col_offset_idx": 0,
                                "text": "Metric",
                            },
                            {
                                "start_row_offset_idx": 1,
                                "start_col_offset_idx": 0,
                                "text": "SNR",
                            },
                        ],
                    },
                }
            ],
            "pictures": [
                {"image": {"uri": "data:image/png;base64,Y3JvcA=="}, "prov": prov}
            ],
        }
    )
    formula, table, figure = parsed.chunks
    assert parsed.page_count == 2 and parsed.parser_engine == "docling"
    assert formula.latex_content == "x = 1" and formula.bbox == [10, 20, 200, 40]
    assert table.structured_data["rows"] == [["SNR"]] and table.page_no == 2
    assert figure.figure_bytes == b"crop" and figure.bbox == formula.bbox


@pytest.mark.parametrize(
    "formula", ["$$x=1$$", r"\[x=1\]", r"\begin{equation}x=1\end{equation}"]
)
def test_builtin_markdown(formula):
    parsed = BuiltinDocumentParser().parse(
        (
            f"# Radio\n\n{formula}\n\n| Metric | Value |\n| --- | --- |\n| SNR | 62 |\f"
            "![diagram](data:image/png;base64,Y3JvcA==)"
        ).encode()
    )
    title, equation, table, figure = parsed.chunks
    assert title.section_path == "Radio"
    assert equation.latex_content and "x=1" in equation.latex_content
    assert table.structured_data["rows"] == [["SNR", "62"]]
    assert figure.figure_bytes == b"crop" and figure.page_no == parsed.page_count == 2
    assert all(c.bbox and len(c.bbox) == 4 for c in parsed.chunks)


@pytest.mark.parametrize("separator", ["\n\n", "\n", " "])
def test_builtin_splits_long_text_at_boundaries(separator):
    words = [f"word-{i:04d}" for i in range(700)]
    parsed = BuiltinDocumentParser().parse(separator.join(words).encode())
    assert parsed.page_count == 1
    assert len(parsed.chunks) > 1
    assert all(
        chunk.content_type == "text" and len(chunk.content) <= MAX_TEXT_CHUNK_CHARS
        for chunk in parsed.chunks
    )
    contents = [chunk.content.split() for chunk in parsed.chunks]
    assert (
        list(dict.fromkeys(word for content in contents for word in content)) == words
    )
    assert all(left[-1] in right for left, right in pairwise(contents))


def test_builtin_splits_long_unbroken_text_without_losing_content():
    body = "".join(chr(0x4E00 + index) for index in range(7000))
    parsed = BuiltinDocumentParser().parse(body.encode())
    first, *rest = [chunk.content for chunk in parsed.chunks]
    assert rest and all(
        len(content) <= MAX_TEXT_CHUNK_CHARS for content in [first, *rest]
    )
    assert first + "".join(content[CHUNK_OVERLAP:] for content in rest) == body


def pdf_fixture():
    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    page[NameObject("/Resources")] = DictionaryObject(
        {
            NameObject("/Font"): DictionaryObject(
                {
                    NameObject("/F1"): DictionaryObject(
                        {
                            NameObject("/Subtype"): NameObject("/Type1"),
                            NameObject("/BaseFont"): NameObject("/Helvetica"),
                        }
                    ),
                }
            ),
        }
    )
    stream = DecodedStreamObject()
    image = DecodedStreamObject()
    image.update(
        {
            NameObject("/Subtype"): NameObject("/Image"),
            NameObject("/ColorSpace"): NameObject("/DeviceRGB"),
            NameObject("/Width"): NumberObject(1),
            NameObject("/Height"): NumberObject(1),
            NameObject("/BitsPerComponent"): NumberObject(8),
        }
    )
    image.set_data(b"\xff\x00\x00")
    resources = page["/Resources"]
    assert isinstance(resources, DictionaryObject)
    resources[NameObject("/XObject")] = DictionaryObject(
        {
            NameObject("/Im1"): writer._add_object(image.flate_encode()),
        }
    )
    stream.set_data(
        b"BT /F1 12 Tf 40 750 Td (Receiver) Tj 0 -20 Td ($$SNR=62$$) Tj ET\n"
        b"BT /F1 12 Tf 1 0 0 1 40 700 Tm (Metric) Tj 1 0 0 1 160 700 Tm (Value) Tj "
        b"1 0 0 1 40 680 Tm (Noise) Tj 1 0 0 1 160 680 Tm (3 dB) Tj ET\n"
        b"q 120 0 0 80 300 520 cm /Im1 Do Q"
    )
    page.replace_contents(stream.flate_encode())
    writer.add_blank_page(width=612, height=792)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_builtin_pdf_stream():
    result = BuiltinDocumentParser().parse(pdf_fixture(), "application/pdf")
    assert result.page_count == 2
    assert [(c.content_type, c.page_no) for c in result.chunks] == [
        ("text", 1),
        ("formula", 1),
        ("table", 1),
        ("figure", 1),
    ]
    _, formula, table, figure = result.chunks
    assert "SNR=62" in (formula.latex_content or "")
    assert table.structured_data["rows"] == [["Noise", "3 dB"]]
    assert figure.bbox == [300, 192, 420, 272]
    assert figure.figure_bytes and figure.figure_bytes.startswith(b"\x89PNG")
    assert all(c.bbox for c in result.chunks)


def test_glossary_boundaries_and_longest():
    normalizer = GlossaryNormalizer()
    assert normalizer.normalize_term(" Signal-to-Noise  Ratio ") == "信噪比"
    assert normalizer.normalize_term(" Unknown ") == "Unknown"
    assert normalizer.normalize_text(
        "ASNR2的(sNr)和Signal-to-Noise Ratio、信噪比及FFT"
    ) == (
        "ASNR2的(信噪比)和信噪比、信噪比及快速傅里叶变换",
        ["信噪比", "快速傅里叶变换"],
    )
    assert (
        normalizer.canonical_metric_key(" ad9361 ", " achieves ", " SNR ")
        == "AD9361::ACHIEVES::信噪比"
    )
    custom = GlossaryNormalizer(
        [Term("短", ("滤波",), "algorithm"), Term("长", ("滤波算法",), "algorithm")]
    )
    assert custom.normalize_text("可用滤波算法") == ("可用长", ["长"])


@pytest.mark.parametrize(
    "a,ua,b,ub,expected",
    [
        ("100", "", "95", "", "medium"),
        ("100", "", "95.01", "", None),
        ("-100 dB", None, "-80", "dB", "high"),
        ("62 dB", None, "48 dB", None, "high"),
        ("-1e2--8e1", "MHz", "-.1–-.08 GHz", None, None),
        ("1000 us", None, "1 ms", None, None),
        ("1 MHz to 2 MHz", None, "1000 - 2000 kHz", None, None),
        ("1", "GHz", "1", "ms", "high"),
        ("typical", None, " TYPICAL ", None, None),
        ("typical", None, "nominal", None, "medium"),
    ],
)
def test_conflict_thresholds(a, ua, b, ub, expected):
    assert conflict_severity(a, ua, b, ub) == expected
    assert parse_metric("1e2 MHz") == ("hz", [100000000, 100000000])


@pytest.mark.parametrize(
    "value,expected",
    [
        ([[0.0] * 768], "Embedding dimension mismatch: expected 1024, got 768"),
        ([], "Embedding count mismatch: expected 1, got 0"),
        ([[0.0] * 1024], "Embedding vector must be finite and nonzero"),
        (
            [[float("nan")] + [1.0] * 1023],
            "Embedding vector must be finite and nonzero",
        ),
        (
            [[float("inf")] + [1.0] * 1023],
            "Embedding vector must be finite and nonzero",
        ),
    ],
)
async def test_embedding_guards(value, expected):
    model = SimpleNamespace(
        get_embeddings=AsyncMock(
            return_value=SimpleNamespace(aembed_documents=AsyncMock(return_value=value))
        )
    )
    with pytest.raises(ValueError, match=expected):
        await embed_chunks([ParsedChunk(content_type="text", content="SNR")], model)


@pytest.mark.parametrize("name_field", ["model", "model_name"])
async def test_embedding_fallback_accepts_non_bge_model(name_field):
    vector = [1.0] * 1024
    embeddings = SimpleNamespace(
        aembed_documents=AsyncMock(return_value=[vector]),
        **{name_field: "text-embedding-v4"},
    )
    hub = SimpleNamespace(get_embeddings=AsyncMock(return_value=embeddings))
    assert await resolve_embedding_model(hub) == (embeddings, "text-embedding-v4")
    chunks = [ParsedChunk(content_type="text", content="signal")]
    assert await embed_chunks(chunks, hub) == [vector]


async def test_embedding_preserves_positions_and_reuses_resolved_slot():
    vectors = [[1.0] * 1024, [2.0] * 1024]
    embeddings = SimpleNamespace(aembed_documents=AsyncMock(return_value=vectors))
    hub = SimpleNamespace(
        resolve_embeddings=AsyncMock(
            return_value=(embeddings, SimpleNamespace(model_name="text-embedding-v4"))
        )
    )
    resolved = await resolve_embedding_model(hub)
    assert resolved == (embeddings, "text-embedding-v4")
    chunks = [
        ParsedChunk(content_type="text", content=content)
        for content in ["", "signal", " \t\n", "noise", " "]
    ]
    assert await embed_chunks(chunks, hub, embedding_model=resolved) == [
        None,
        vectors[0],
        None,
        vectors[1],
        None,
    ]
    embeddings.aembed_documents.assert_awaited_once_with(["signal", "noise"])
    hub.resolve_embeddings.assert_awaited_once_with("embedding")

    embeddings.aembed_documents.reset_mock()
    hub.resolve_embeddings.reset_mock()
    assert await embed_chunks(chunks[::2], hub) == [None, None, None]
    assert await embed_chunks([], hub) == []
    embeddings.aembed_documents.assert_not_awaited()
    hub.resolve_embeddings.assert_not_awaited()


@pytest.mark.parametrize(
    "field,value",
    [
        ("subject_type", "Bad"),
        ("object_type", "Bad"),
        ("predicate", "Bad"),
        ("confidence", 1.1),
    ],
)
def test_extraction_schema_whitelist(field, value):
    fields = {
        "subject_name": "AD9361",
        "subject_type": "Device",
        "predicate": "ACHIEVES",
        "object_name": "SNR",
        "object_type": "Metric",
        field: value,
    }
    with pytest.raises(ValidationError):
        ExtractedTriple.model_validate(fields)


async def test_unconfigured_model_slots():
    parsed = BuiltinDocumentParser().parse(
        b"![diagram](data:image/png;base64,Y3JvcA==)"
    )
    model = Mock(get_chat_model=AsyncMock(side_effect=HTTPException(409)))
    storage = Mock(put_bytes=AsyncMock())
    await enrich_figures_with_vl(parsed, storage, model, "doc")
    assert (
        await extract_triples_for_chunks(parsed.chunks, model, GlossaryNormalizer())
        == []
    )
    (chunk,) = parsed.chunks
    assert chunk.figure_oss_key and chunk.structured_data == {
        "vl_status": "unconfigured",
        "kg_status": "unconfigured",
    }
    storage.put_bytes.assert_awaited_once()
