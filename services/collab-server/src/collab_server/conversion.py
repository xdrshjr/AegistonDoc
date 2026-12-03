import asyncio
import subprocess
from base64 import b64decode
from binascii import Error as Base64Error
from copy import copy
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal
from xml.dom.minidom import Element, parseString
from zipfile import ZipFile

import pypandoc
from shared_py.auth.security import AuthError

type DocumentFormat = Literal["markdown", "latex", "docx"]

MAX_DOCUMENT_BYTES = 16 * 1024 * 1024
MAX_BASE64_LENGTH = 4 * ((MAX_DOCUMENT_BYTES + 2) // 3)
CONTENT_TYPES: dict[DocumentFormat, str] = {
    "markdown": "text/markdown",
    "latex": "application/x-latex",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}
EXTENSIONS: dict[DocumentFormat, str] = {
    "markdown": "md",
    "latex": "tex",
    "docx": "docx",
}
_DOCUMENT_PART = "word/document.xml"
_WORD_NAMESPACE = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def check_document_size(size: int) -> None:
    if size > MAX_DOCUMENT_BYTES:
        raise AuthError(
            413, "DOCUMENT_TOO_LARGE", "Document exceeds the 16 MiB size limit"
        )


def decode_docx(encoded: str) -> bytes:
    if len(encoded) > MAX_BASE64_LENGTH:
        check_document_size(MAX_DOCUMENT_BYTES + 1)
    try:
        data = b64decode(encoded, validate=True)
    except (ValueError, Base64Error) as exc:
        raise AuthError(422, "INVALID_DOCX", "Invalid base64 DOCX") from exc
    check_document_size(len(data))
    if not data:
        raise AuthError(422, "INVALID_DOCX", "DOCX content is empty")
    return data


def _ensure_docx_paragraph(data: bytes) -> bytes:
    with ZipFile(BytesIO(data)) as original:
        # Keep authored prefixes and declarations, including those used in attribute values.
        with parseString(original.read(_DOCUMENT_PART)) as document:
            body = document.getElementsByTagNameNS(_WORD_NAMESPACE, "body")[0]
            if body.getElementsByTagNameNS(_WORD_NAMESPACE, "p"):
                return data
            name = f"{body.prefix}:p" if body.prefix else "p"
            paragraph = document.createElementNS(_WORD_NAMESPACE, name)
            section = next(
                (
                    child
                    for child in body.childNodes
                    if isinstance(child, Element)
                    and child.namespaceURI == _WORD_NAMESPACE
                    and child.localName == "sectPr"
                ),
                None,
            )
            body.insertBefore(paragraph, section)
            xml = document.toxml(encoding="UTF-8")

        output = BytesIO()
        with ZipFile(output, "w") as updated:
            updated.comment = original.comment
            for entry in original.infolist():
                content = (
                    xml if entry.filename == _DOCUMENT_PART else original.read(entry)
                )
                updated.writestr(copy(entry), content)
        return output.getvalue()


def _convert(
    data: bytes,
    source_format: DocumentFormat,
    target_format: DocumentFormat,
    timeout: int,
) -> bytes:
    # Resolve Pandoc with pypandoc, then own the child process so timeout kills it.
    try:
        pandoc = pypandoc.get_pandoc_path()
    except OSError as exc:
        raise AuthError(503, "PANDOC_UNAVAILABLE", "Pandoc is unavailable") from exc
    with TemporaryDirectory(prefix="collab-pandoc-") as directory:
        source = Path(directory, f"input.{EXTENSIONS[source_format]}")
        target = Path(directory, f"output.{EXTENSIONS[target_format]}")
        source.write_bytes(data)
        try:
            subprocess.run(
                [
                    pandoc,
                    "--sandbox",
                    "--data-dir",
                    directory,
                    "--from",
                    source_format,
                    "--to",
                    target_format,
                    "--wrap=none",
                    "--output",
                    target.name,
                    source.name,
                ],
                cwd=directory,
                timeout=timeout,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                check=True,
            )
        except subprocess.TimeoutExpired as exc:
            raise AuthError(
                504, "DOCUMENT_CONVERSION_TIMEOUT", "Document conversion timed out"
            ) from exc
        except subprocess.CalledProcessError as exc:
            raise AuthError(
                422,
                "DOCUMENT_CONVERSION_FAILED",
                "Pandoc could not convert the document",
            ) from exc
        except OSError as exc:
            raise AuthError(503, "PANDOC_UNAVAILABLE", "Pandoc is unavailable") from exc
        check_document_size(target.stat().st_size)
        output = target.read_bytes()
        if target_format == "docx":
            output = _ensure_docx_paragraph(output)
            check_document_size(len(output))
        return output


async def convert_document(
    data: bytes,
    source_format: DocumentFormat,
    target_format: DocumentFormat,
    *,
    timeout: int,
) -> bytes:
    if source_format not in EXTENSIONS or target_format not in EXTENSIONS:
        raise AuthError(422, "INVALID_DOCUMENT_FORMAT", "Unsupported document format")
    check_document_size(len(data))
    return await asyncio.to_thread(
        _convert, data, source_format, target_format, timeout
    )
