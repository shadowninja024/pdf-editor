"""Static regression checks for the Edit page (no browser needed in CI)."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HTML = (ROOT / "public" / "edit.html").read_text(encoding="utf-8")
JS = (ROOT / "public" / "edit.js").read_text(encoding="utf-8")


def test_thumbnails_copy_bitmap_not_clone():
    # canvas.cloneNode() does not copy pixels -> blank thumbnails
    assert ".cloneNode()" not in JS
    assert "drawImage(src, 0, 0)" in JS


def test_category_menus_show_only_own_panel():
    for cat in ["select", "text", "link", "form", "image", "sign", "shape", "annotate"]:
        assert f'data-category="{cat}"' in HTML
        assert f'data-panel="{cat}"' in HTML
    for sub in ["annotate", "highlight", "underline", "strike", "whiteout", "redact"]:
        assert f'data-subtool="{sub}"' in HTML


def test_shape_fill_opacity_and_polygon():
    assert 'id="toolShapeFill"' in HTML
    assert 'id="toolShapeFillColor"' in HTML
    assert 'id="toolShapeOpacity"' in HTML
    assert 'value="polygon"' in HTML
    assert "drawSvgPath" in JS
    assert "borderOpacity" in JS


def test_ctrl_wheel_zooms_pdf_not_browser():
    assert 'stage.addEventListener("wheel"' in JS
    assert "e.ctrlKey || e.metaKey" in JS
    assert 'id="zoomInBtn"' in HTML and 'id="zoomOutBtn"' in HTML


def test_forms_explained_and_fillable():
    assert "fillable fields other people can type" in HTML
    assert "createTextField" in JS and "createCheckBox" in JS


def test_redact_uses_current_page_dims():
    assert "dims: Object.assign({}, baseDimsOf(pg))" in JS
    assert "EPDFAnnot_ApplyRedaction" in JS


def test_full_font_embed_preserved():
    assert "subset: false" in JS
    assert "subset: true" not in JS
