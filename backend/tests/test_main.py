import io
import json
import sys
from pathlib import Path

import fitz
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from backend import main  # noqa: E402

client = TestClient(main.app)


@pytest.fixture(autouse=True)
def reset_rate_limit():
    with main._rate_lock:
        main._rate_hits.clear()
    yield


def sample_pdf(text="Hello world"):
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((72, 72), text, fontsize=14)
    data = doc.tobytes()
    doc.close()
    return data


def upload(data, name="sample.pdf"):
    return {"file": (name, io.BytesIO(data), "application/pdf")}


def test_health_and_security_headers():
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["x-frame-options"] == "DENY"


def test_cors_does_not_allow_random_origin():
    r = client.get("/health", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in r.headers
    r = client.get("/health", headers={"Origin": "http://localhost:8787"})
    assert r.headers["access-control-allow-origin"] == "http://localhost:8787"


def test_inspect_sample_pdf():
    r = client.post("/inspect", files=upload(sample_pdf()))
    assert r.status_code == 200, r.text
    pages = r.json()["pages"]
    assert len(pages) == 1
    assert any("Hello" in s["text"] for s in pages[0]["segments"])


def test_inspect_invalid_pdf_is_clean_400():
    r = client.post("/inspect", files=upload(b"not a pdf at all"))
    assert r.status_code == 400
    assert "error" in r.json()
    assert "Traceback" not in r.text


def test_oversized_upload(monkeypatch):
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 10)
    r = client.post("/inspect", files=upload(sample_pdf()))
    assert r.status_code == 413


def test_apply_edits_replaces_text():
    data = sample_pdf()
    inspected = client.post("/inspect", files=upload(data)).json()
    seg = next(s for s in inspected["pages"][0]["segments"] if "Hello" in s["text"])
    edit = {
        "page": 1,
        "bbox": seg["bbox"],
        "origin": seg["origin"],
        "orig_text": seg["text"],
        "new_text": "Goodbye world",
        "size": seg["size"],
        "font": seg["font"],
        "family": seg["family"],
        "color": seg["color"],
        "is_bold": seg["is_bold"],
        "is_italic": seg["is_italic"],
    }
    r = client.post(
        "/apply-edits",
        files=upload(data),
        data={"edits_json": json.dumps({"text": [edit], "images": []})},
    )
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith("application/pdf")
    json.loads(r.headers["x-edit-warnings"])  # must be valid JSON
    doc = fitz.open(stream=r.content, filetype="pdf")
    text = doc[0].get_text()
    doc.close()
    assert "Goodbye" in text


@pytest.mark.parametrize(
    "payload",
    [
        "not json",
        json.dumps({"text": [{"page": "one"}], "images": []}),
        json.dumps({"text": [{"page": 1, "bbox": [0, 0, 1], "origin": [0, 0]}], "images": []}),
        json.dumps({"text": [], "images": [{"page": 1, "action": "explode", "xref": 1, "bbox": [0, 0, 1, 1]}]}),
        json.dumps({"text": [], "images": [], "surprise": True}),
    ],
)
def test_apply_edits_validation(payload):
    r = client.post("/apply-edits", files=upload(sample_pdf()), data={"edits_json": payload})
    assert r.status_code == 400
    assert "error" in r.json()


def test_apply_edits_page_out_of_range():
    payload = {"text": [{"page": 99, "bbox": [0, 0, 10, 10], "origin": [0, 10], "new_text": "x"}], "images": []}
    r = client.post("/apply-edits", files=upload(sample_pdf()), data={"edits_json": json.dumps(payload)})
    assert r.status_code == 400


def test_rate_limit(monkeypatch):
    monkeypatch.setattr(main, "RATE_LIMIT_REQUESTS", 2)
    for _ in range(2):
        assert client.post("/inspect", files=upload(sample_pdf())).status_code == 200
    r = client.post("/inspect", files=upload(sample_pdf()))
    assert r.status_code == 429


def test_warnings_header_is_valid_json_when_truncated():
    header = main._warnings_header(["x" * 500] * 50)
    assert len(header) <= 3000
    assert isinstance(json.loads(header), list)
