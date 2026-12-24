"""Regression checks for the 2026-12-24 all-tools audit fixes/features."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PUB = ROOT / "public"


def read(rel):
    return (PUB / rel).read_text(encoding="utf-8")


def test_merge_invalid_file_is_visible_not_silent():
    html = read("merge.html")
    assert "item.valid" in html
    assert "Could not read this PDF (corrupt or password-protected)" in html
    assert "Cannot merge:" in html
    # error status must not be overwritten by updateMergeControls in finally
    assert "} finally {\n            updateMergeControls();" not in html


def test_watermark_fits_and_handles_rotated_pages():
    html = read("stamp.html")
    assert "Auto-shrink so the whole watermark fits" in html
    assert "getRotation().angle" in html
    assert "getCropBox()" in html
    # image watermark
    assert 'id="wimg"' in html and "embedPng" in html and "embedJpg" in html


def test_homepage_converter_labels_are_honest():
    html = read("index.html")
    for honest in ["PDF Text to RTF", "PDF Text to CSV", "PDF Slides ZIP",
                   "CSV to PDF", "PDF Archival Preparation"]:
        assert honest in html
    assert "Convert a PDF for long-term archiving" not in html


def test_edit_dropzone_and_toolbar_and_mobile_width():
    html, js, css = read("edit.html"), read("edit.js"), read("style.css")
    assert "background:rgba(255,255,255,.55)" not in html  # white-on-cream dropzone
    assert ".drop-empty p { margin:4px 0; color:#f3c2d0; }" in html
    assert ".sejda-toolbar { flex-wrap: wrap; overflow-x: visible; }" in css
    assert "stage.clientWidth < 760 ? 18 : 76" in js  # mobile page not tiny


def test_edit_small_glitches():
    js = read("edit.js")
    assert 'seg.is_italic ? -0.012' in js          # italic weight overshoot
    assert 'e.key === "Escape" && S.editor' in js  # Esc cancels editor
    assert "clamp(e.deltaY" in js                  # ctrl+wheel sensitivity
    assert 'e.pointerType !== "mouse"' in js       # text drag trap
    assert 'id="sigTypeInput"' in read("edit.html")  # typed signature


def test_organize_duplicate_and_blank():
    html = read("organize.html")
    assert 'id="addBlank"' in html
    assert 'data-a="dup"' in html


def test_new_tools_exist_and_are_linked():
    for rel, marker in [("tools.html", "More PDF Tools"),
                        ("crop.html", "setCropBox"),
                        ("prepare.html", "form.flatten()"),
                        ("extract.html", "paintImageXObject")]:
        assert (PUB / rel).is_file(), rel
        assert marker in read(rel)
    # crop honesty + prepare metadata + extract text
    assert "does not delete it" in read("crop.html")
    assert "setTitle" in read("prepare.html") and "Strip all metadata" in read("prepare.html")
    assert "getTextContent" in read("extract.html")
    # nav reaches More tools from every page
    for f in PUB.rglob("*.html"):
        assert '/tools.html" class="nav-link' in f.read_text(encoding="utf-8"), f


def test_favicon_robots_sitemap():
    assert (PUB / "favicon.svg").is_file()
    assert "Sitemap:" in read("robots.txt")
    assert "/crop" in read("sitemap.xml")
    assert 'rel="icon"' in read("index.html")
