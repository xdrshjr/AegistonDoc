import subprocess
from io import BytesIO
from xml.etree import ElementTree
from zipfile import ZIP_DEFLATED, ZipFile

import pypandoc
import pytest
from collab_server.conversion import (
    _ensure_docx_paragraph,
    convert_document,
    decode_docx,
)
from shared_py.auth.security import AuthError

WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
DOCUMENT_PART = "word/document.xml"


@pytest.mark.parametrize("source_format", ["markdown", "latex"])
async def test_real_pandoc_blank_docx_has_an_editable_paragraph(source_format):
    docx = await convert_document(b"", source_format, "docx", timeout=15)
    with ZipFile(BytesIO(docx)) as archive:
        body = ElementTree.fromstring(archive.read(DOCUMENT_PART)).find(f"{WORD}body")
    assert body is not None
    assert [child.tag for child in body] == [f"{WORD}p", f"{WORD}sectPr"]
    assert len(body[0]) == 0


def test_docx_paragraph_repair_preserves_namespaces_and_other_entries():
    xml = b"""<wp:document
        xmlns:wp="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
        xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
        xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"
        mc:Ignorable="w14">
      <wp:body><wp:sectPr><wp:pgSz wp:w="12240"/></wp:sectPr></wp:body>
    </wp:document>"""
    original = BytesIO()
    with ZipFile(original, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr(DOCUMENT_PART, xml)
        archive.writestr("word/styles.xml", b"<styles/>")
        archive.writestr("word/media/image.bin", b"\x00\xff")

    repaired = _ensure_docx_paragraph(original.getvalue())
    with ZipFile(BytesIO(repaired)) as archive:
        assert archive.namelist() == [
            DOCUMENT_PART,
            "word/styles.xml",
            "word/media/image.bin",
        ]
        assert archive.read("word/styles.xml") == b"<styles/>"
        assert archive.read("word/media/image.bin") == b"\x00\xff"
        updated_xml = archive.read(DOCUMENT_PART)
    assert b"<wp:p/>" in updated_xml
    assert (
        b'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"'
        in updated_xml
    )
    assert b'mc:Ignorable="w14"' in updated_xml
    root = ElementTree.fromstring(updated_xml)
    section_size = root.find(f"{WORD}body/{WORD}sectPr/{WORD}pgSz")
    assert section_size is not None
    assert section_size.get(f"{WORD}w") == "12240"
    assert _ensure_docx_paragraph(repaired) is repaired


async def test_real_pandoc_heading_and_math():
    markdown = b"# Scientific notes\n\nModel $x^2 + y^2$ appears here.\n"
    docx = await convert_document(markdown, "markdown", "docx", timeout=15)
    assert docx.startswith(b"PK")
    latex = await convert_document(docx, "docx", "latex", timeout=15)
    assert b"\\section{Scientific notes}" in latex
    assert b"x^{2} + y^{2}" in latex
    from_latex = await convert_document(latex, "latex", "docx", timeout=15)
    restored = await convert_document(from_latex, "docx", "markdown", timeout=15)
    assert b"# Scientific notes" in restored
    assert b"$x^{2} + y^{2}$" in restored
    assert b"\\section{Scientific notes}" in await convert_document(
        restored, "markdown", "latex", timeout=15
    )


async def test_pandoc_timeout_and_invalid_base64(monkeypatch):
    def timeout(*args, **kwargs):
        assert kwargs["timeout"] == 1
        raise subprocess.TimeoutExpired(args[0], kwargs["timeout"])

    monkeypatch.setattr(pypandoc, "get_pandoc_path", lambda: "pandoc")
    monkeypatch.setattr(subprocess, "run", timeout)
    with pytest.raises(AuthError) as failure:
        await convert_document(b"data", "markdown", "latex", timeout=1)
    assert failure.value.code == "DOCUMENT_CONVERSION_TIMEOUT"
    with pytest.raises(AuthError) as failure:
        decode_docx("not~base64")
    assert failure.value.code == "INVALID_DOCX"
