import subprocess

import pypandoc
import pytest
from collab_server.conversion import convert_document, decode_docx
from shared_py.auth.security import AuthError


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
