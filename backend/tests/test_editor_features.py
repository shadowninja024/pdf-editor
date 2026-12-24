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


CSS = (ROOT / "public" / "style.css").read_text(encoding="utf-8")


def test_find_replace_inputs_visible():
    # Legacy light find-bar background + dark-theme near-white input
    # text made typed text white-on-cream (invisible).
    assert 'id="findBar" class="sejda-stylebar" style="display:none;">' in HTML
    assert "background:#fffbeb" not in HTML.split('id="findBar"')[1].split(">")[0]
    assert ".sejda-stylebar input::placeholder" in CSS
    assert "caret-color:" in CSS
    # explicit dark field with near-white text in option bars
    bar = CSS.rsplit(".sejda-stylebar select,", 1)[1]
    assert "background: #1d0812" in bar and "color: #ffffff" in bar


def test_preview_font_registered_at_real_weight():
    # FontFace without descriptors registers as 400, so CSS 700 on an
    # already-bold file synthesised a second layer of bold in preview.
    assert "new FontFace(name, buf, { weight: String(resolved.weight)" in JS
    assert "useWeight = resolved.weight" in JS
    assert "font-synthesis:none" in HTML


def test_weight_detection_fine_grained():
    for token in ["semibold|demibold|demi", "extrabold|ultrabold",
                  "medium", "heavy"]:
        assert token in JS
    # name tokens are checked before coarse pdf.js bold flag
    assert JS.index("semibold|demibold") < JS.index("fo && fo.bold")
    # calibrated mean-run classifier with 500/600 classes, err lighter
    assert "0.092, 0.120, 0.136, 0.152, 0.178" in JS
    assert "seg.strokeWeight = strokeWeight" in JS
    # intermediate-weight family added to the library
    assert '"noto-sans"' in JS and "NotoSans_600SemiBold.ttf" in JS
    assert 'value="semibold"' in HTML and 'value="medium"' in HTML
