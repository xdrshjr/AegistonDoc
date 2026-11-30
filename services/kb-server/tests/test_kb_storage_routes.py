import httpx
from kb_server.main import create_app
from shared_py import KbSettings, create_object_storage


async def test_pdf_roundtrip(tmp_path):
    settings = KbSettings(local_storage_dir=tmp_path, phoenix_enabled=False)
    app = create_app(settings)
    storage = create_object_storage(settings)
    app.state.storage = storage
    pdf = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"
    key = "kb/papers/2026/sample.pdf"
    upload = storage.presign_put(
        key, content_type="application/pdf", max_size_bytes=len(pdf)
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://kb"
    ) as client:
        response = await client.put(upload.url, headers=upload.headers, content=pdf)
        assert response.status_code == 200
        assert response.json()["size_bytes"] == len(pdf)
        response = await client.get(storage.presign_get(key).url)
        assert response.status_code == 200
        assert response.headers["content-type"] == "application/pdf"
        assert response.content == pdf
