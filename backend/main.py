"""
Free PDF Studio backend  (FastAPI + PyMuPDF)

Endpoints
  GET  /health        -> {"status": "ok"}
  POST /inspect       -> editable text segments + embedded images for every page
  POST /apply-edits   -> returns the edited PDF (text is REALLY replaced, not covered)

Why this is different from the previous version
  * Old text is removed with a redaction that does NOT paint a white box and does NOT
    touch images or vector graphics, so coloured / patterned backgrounds stay intact.
  * Text is edited per *segment* (a run of text on one line with one style) instead of
    per tiny span, so a normal edit is one tap.
  * New text keeps the original font when it is safely reusable, otherwise the closest
    standard font (Helvetica / Times / Courier, with bold/italic). Characters that those
    fonts cannot draw (Arabic is excluded, but e.g. accents, Cyrillic, symbols) fall back to
    any Unicode font found in ./fonts or on the system.
  * Replacement text is horizontally fitted so a substitute font does not change the layout.
  * Pages that have a /Rotate value are handled.
  * Everything is wrapped per edit: one failing edit never loses the others. Problems are
    sent back to the browser in the X-Edit-Warnings response header.
"""

import base64
import glob
import json
import os
import re

import fitz  # PyMuPDF
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response

app = FastAPI(title="Free PDF Studio Backend")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Edit-Warnings"],
)

HERE = os.path.dirname(os.path.abspath(__file__))

# Fraction of the line box (top and bottom) that is NOT included in the redaction
# rectangle. Keeps neighbouring lines safe. Raise it if a neighbouring line is
# ever damaged, lower it if pieces of the old text remain visible.
REDACT_INSET = 0.15

RTL_RE = re.compile(r"[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]")
SUBSET_RE = re.compile(r"^[A-Z]{6}\+")


# --------------------------------------------------------------------------- helpers
@app.get("/")
async def root():
    return {"status": "ok", "service": "free-pdf-studio-backend"}


@app.get("/health")
async def health():
    return {"status": "ok", "pymupdf": getattr(fitz, "VersionBind", "unknown")}


def classify_family(font_name: str, flags: int) -> str:
    name = (font_name or "").lower()
    if flags & 8 or any(k in name for k in ("courier", "mono", "consolas", "menlo", "typewriter")):
        return "mono"
    if "sans" in name or "arial" in name or "helvet" in name or "calibri" in name:
        return "sans"
    if flags & 4 or any(
        k in name for k in ("times", "serif", "georgia", "garamond", "cambria", "palatino", "minion", "book")
    ):
        return "serif"
    return "sans"


def base14_name(family: str, bold: bool, italic: bool) -> str:
    table = {
        "sans": ("helv", "hebo", "heit", "hebi"),
        "serif": ("tiro", "tibo", "tiit", "tibi"),
        "mono": ("cour", "cobo", "coit", "cobi"),
    }
    reg, b, i, bi = table.get(family, table["sans"])
    if bold and italic:
        return bi
    if bold:
        return b
    if italic:
        return i
    return reg


def style_key(span: dict):
    return (span.get("font"), round(float(span.get("size", 0)), 1), span.get("color"), span.get("flags", 0) & 0b11010)


def rect_union(a, b):
    return [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]


def to_displayed(rect_or_point, matrix):
    """Map unrotated-page coordinates to displayed (rotated) coordinates."""
    if isinstance(rect_or_point, fitz.Point):
        return rect_or_point * matrix
    r = fitz.Rect(rect_or_point) * matrix
    r.normalize()
    return r


# --------------------------------------------------------------------------- /inspect
def build_segments(page, page_index: int):
    """Return editable text segments in DISPLAYED page coordinates (top-left origin, points)."""
    rotation = page.rotation
    if rotation:
        rot_matrix = page.rotation_matrix  # unrotated -> displayed
        page.set_rotation(0)  # read text in the content's own space, then map explicitly
    else:
        rot_matrix = fitz.Identity

    flags = 0
    for name in ("TEXT_PRESERVE_WHITESPACE", "TEXT_MEDIABOX_CLIP"):
        flags |= getattr(fitz, name, 0)
    data = page.get_text("dict", flags=flags)

    segments = []
    counter = 0
    for block in data.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            ldir = line.get("dir", (1, 0))
            # direction vector after the page rotation (linear part only)
            dx = rot_matrix.a * ldir[0] + rot_matrix.c * ldir[1]
            dy = rot_matrix.b * ldir[0] + rot_matrix.d * ldir[1]
            if abs(dy) > 0.02 or dx < 0:
                continue  # vertical / upside-down text is not editable

            current = None
            for span in line.get("spans", []):
                text = span.get("text", "")
                if not text.strip():
                    if current is not None:
                        current["_pending_space"] = True
                    continue
                if RTL_RE.search(text):
                    current = None
                    continue

                bbox = to_displayed(span["bbox"], rot_matrix)
                origin = to_displayed(fitz.Point(span["origin"]), rot_matrix)
                bbox = [bbox.x0, bbox.y0, bbox.x1, bbox.y1]
                size = float(span.get("size", 12))

                if current is not None and style_key(span) == current["_key"]:
                    gap = bbox[0] - current["bbox"][2]
                    if -1.0 <= gap < size * 0.6:
                        need_space = gap > size * 0.12 or current.pop("_pending_space", False)
                        if need_space and not current["text"].endswith(" ") and not text.startswith(" "):
                            current["text"] += " "
                        current["text"] += text
                        current["bbox"] = rect_union(current["bbox"], bbox)
                        continue

                font_name = span.get("font", "")
                sflags = int(span.get("flags", 0))
                lower = font_name.lower()
                current = {
                    "id": "b%d_%d" % (page_index, counter),
                    "text": text,
                    "bbox": bbox,
                    "origin": [origin.x, origin.y],
                    "size": round(size, 2),
                    "font": font_name,
                    "family": classify_family(font_name, sflags),
                    "is_bold": bool(sflags & 16) or "bold" in lower or "black" in lower,
                    "is_italic": bool(sflags & 2) or "italic" in lower or "oblique" in lower,
                    "color": int(span.get("color", 0)),
                    "_key": style_key(span),
                }
                counter += 1
                segments.append(current)

    for seg in segments:
        seg.pop("_key", None)
        seg.pop("_pending_space", None)
        seg["bbox"] = [round(v, 2) for v in seg["bbox"]]
        seg["origin"] = [round(v, 2) for v in seg["origin"]]

    images = []
    try:
        for info in page.get_image_info(xrefs=True):
            xref = int(info.get("xref", 0))
            bb = to_displayed(info["bbox"], rot_matrix)
            if bb.width < 4 or bb.height < 4:
                continue
            # skip near full-page backgrounds
            images.append({"xref": xref, "bbox": [round(bb.x0, 2), round(bb.y0, 2), round(bb.x1, 2), round(bb.y1, 2)]})
    except Exception:
        pass

    if rotation:
        page.set_rotation(rotation)  # restore (in-memory only)

    return segments, images


@app.post("/inspect")
async def inspect_pdf(file: UploadFile = File(...)):
    pdf_bytes = await file.read()
    try:
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:  # corrupt / encrypted
        return JSONResponse({"error": "Cannot open PDF: %s" % exc}, status_code=400)

    pages_out = []
    try:
        if doc.needs_pass:
            return JSONResponse({"error": "PDF is password protected."}, status_code=400)
        for index, page in enumerate(doc):
            segments, images = build_segments(page, index)
            pages_out.append(
                {
                    "page": index + 1,
                    "width": float(page.rect.width),
                    "height": float(page.rect.height),
                    "segments": segments,
                    "images": images,
                }
            )
    finally:
        doc.close()
    return {"pages": pages_out}


# --------------------------------------------------------------------------- fonts
_fallback_fonts = None


def load_fallback_fonts():
    """Unicode-capable fonts used for characters the base-14 fonts cannot draw."""
    global _fallback_fonts
    if _fallback_fonts is not None:
        return _fallback_fonts
    fonts = []
    patterns = [
        os.path.join(HERE, "fonts", "*.ttf"),
        os.path.join(HERE, "fonts", "*.otf"),
        "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        "/usr/share/fonts/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/TTF/DejaVuSans.ttf",
        "/Library/Fonts/Arial Unicode.ttf",
    ]
    seen = set()
    for pattern in patterns:
        for path in sorted(glob.glob(pattern)):
            if path in seen:
                continue
            seen.add(path)
            try:
                fonts.append(fitz.Font(fontfile=path))
            except Exception:
                continue
    _fallback_fonts = fonts
    return fonts


def embedded_font_for(doc, page, font_name: str):
    """
    Try to reuse the ORIGINAL embedded font. Only done for fonts that are not subsets
    (a subset only contains the glyphs the original text used, so new text would vanish).
    """
    if not font_name or SUBSET_RE.match(font_name):
        return None
    try:
        for item in page.get_fonts(full=True):
            xref, _ext, _type, basefont = item[0], item[1], item[2], item[3]
            if basefont != font_name or not xref:
                continue
            name, ext, _subtype, content = doc.extract_font(xref)
            if not content or ext not in ("ttf", "otf"):
                return None
            return fitz.Font(fontbuffer=content)
    except Exception:
        return None
    return None


def has_glyph(font, ch: str) -> bool:
    try:
        return bool(font.has_glyph(ord(ch)))
    except Exception:
        return False


def split_runs(text: str, fonts):
    """Split text into (font, run) pieces choosing, per character, the first font that has it."""
    runs = []
    missing = []
    for ch in text:
        chosen = None
        if ch in (" ", "\t"):
            chosen = fonts[0]
        else:
            for font in fonts:
                if has_glyph(font, ch):
                    chosen = font
                    break
        if chosen is None:
            chosen = fonts[0]
            missing.append(ch)
        if runs and runs[-1][0] is chosen:
            runs[-1][1] += ch
        else:
            runs.append([chosen, ch])
    return runs, missing


def int_to_rgb(color_int: int):
    return (
        ((color_int >> 16) & 255) / 255.0,
        ((color_int >> 8) & 255) / 255.0,
        (color_int & 255) / 255.0,
    )


def text_width(runs, size):
    total = 0.0
    for font, run in runs:
        try:
            total += font.text_length(run, fontsize=size)
        except Exception:
            total += len(run) * size * 0.5
    return total


def write_text_edit(doc, page, edit, warnings, rotation, cache):
    """Draw the replacement text for one edit. Page rotation is temporarily 0."""
    text = str(edit.get("new_text", ""))
    if not text.strip():
        return

    size = max(3.0, min(200.0, float(edit.get("size", 12))))
    bold = bool(edit.get("is_bold"))
    italic = bool(edit.get("is_italic"))
    family = edit.get("family") or classify_family(edit.get("font", ""), 0)
    orig_font_name = edit.get("font", "")
    style_changed = bool(edit.get("style_changed"))

    stack = []
    note = None
    embedded = None
    if not style_changed:
        key = ("emb", orig_font_name)
        if key not in cache:
            cache[key] = embedded_font_for(doc, page, orig_font_name)
        embedded = cache[key]
        if embedded is not None:
            stack.append(embedded)
    base_key = ("b14", family, bold, italic)
    if base_key not in cache:
        cache[base_key] = fitz.Font(base14_name(family, bold, italic))
    stack.append(cache[base_key])
    if embedded is None and orig_font_name and not style_changed:
        note = "Font '%s' was not reusable, closest standard font used" % orig_font_name
    stack.extend(load_fallback_fonts())

    color = int_to_rgb(int(edit.get("color", 0)))
    origin = edit.get("origin_content") or edit["origin"]
    pt = fitz.Point(float(origin[0]), float(origin[1]))

    if rotation:
        # Content must be rotated back so it looks upright on the rotated page.
        fontname = base14_name(family, bold, italic)
        safe = "".join(ch if ord(ch) < 256 else "?" for ch in text)
        if safe != text:
            warnings.append("Page is rotated: some characters were replaced with '?'.")
        page.insert_text(pt, safe, fontsize=size, fontname=fontname, color=color, rotate=rotation)
        return

    runs, missing = split_runs(text, stack)
    if missing:
        warnings.append("No font available for: %s" % "".join(sorted(set(missing)))[:20])

    # Fit: keep the original line width when only the font was substituted.
    sx = 1.0
    orig_text = str(edit.get("orig_text", ""))
    bbox = edit.get("bbox") or [0, 0, 0, 0]
    orig_width = float(bbox[2]) - float(bbox[0])
    if orig_text and orig_width > 1 and not style_changed:
        orig_runs, _ = split_runs(orig_text, stack)
        w = text_width(orig_runs, size)
        if w > 0:
            sx = max(0.8, min(1.12, orig_width / w))

    tw = fitz.TextWriter(page.rect, color=color)
    x = pt.x
    for font, run in runs:
        tw.append(fitz.Point(x, pt.y), run, font=font, fontsize=size)
        x += font.text_length(run, fontsize=size)
    if abs(sx - 1.0) > 0.01:
        tw.write_text(page, morph=(pt, fitz.Matrix(sx, 1)), color=color)
    else:
        tw.write_text(page, color=color)

    if note:
        warnings.append(note)


# --------------------------------------------------------------------------- /apply-edits
def apply_redactions_safely(page):
    """Remove text only. Never touch images or vector backgrounds."""
    kwargs = {"images": getattr(fitz, "PDF_REDACT_IMAGE_NONE", 0)}
    if hasattr(fitz, "PDF_REDACT_LINE_ART_NONE"):
        kwargs["graphics"] = fitz.PDF_REDACT_LINE_ART_NONE
    try:
        page.apply_redactions(**kwargs)
    except TypeError:
        page.apply_redactions(images=kwargs["images"])


@app.post("/apply-edits")
async def apply_edits(file: UploadFile = File(...), edits_json: str = Form(...)):
    pdf_bytes = await file.read()
    try:
        payload = json.loads(edits_json) if edits_json else {}
    except Exception:
        return JSONResponse({"error": "edits_json is not valid JSON"}, status_code=400)
    if isinstance(payload, list):  # legacy format
        payload = {"text": payload, "images": []}
    text_edits = payload.get("text", []) or []
    image_edits = payload.get("images", []) or []

    try:
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:
        return JSONResponse({"error": "Cannot open PDF: %s" % exc}, status_code=400)

    warnings = []
    font_cache = {}

    try:
        pages = {}
        for e in text_edits:
            pages.setdefault(int(e.get("page", 1)), {"text": [], "images": []})["text"].append(e)
        for e in image_edits:
            pages.setdefault(int(e.get("page", 1)), {"text": [], "images": []})["images"].append(e)

        for page_no, group in sorted(pages.items()):
            if page_no < 1 or page_no > len(doc):
                continue
            page = doc[page_no - 1]

            rotation = page.rotation
            if rotation:
                derotate = page.derotation_matrix  # displayed -> unrotated
                page.set_rotation(0)
            else:
                derotate = fitz.Identity

            # ---- 1. remove the old text
            queued = []
            for e in group["text"]:
                try:
                    bbox = e.get("bbox")
                    if not bbox or len(bbox) != 4:
                        continue
                    rect = fitz.Rect(bbox) * derotate
                    rect.normalize()
                    inset = rect.height * REDACT_INSET
                    cut = fitz.Rect(rect.x0 + 0.3, rect.y0 + inset, rect.x1 - 0.3, rect.y1 - inset)
                    if cut.is_empty or cut.width <= 0 or cut.height <= 0:
                        cut = rect
                    page.add_redact_annot(cut, fill=False, cross_out=False)
                    origin = fitz.Point(float(e["origin"][0]), float(e["origin"][1])) * derotate
                    e["origin_content"] = [origin.x, origin.y]
                    queued.append(e)
                except Exception as exc:
                    warnings.append("Edit on page %d skipped: %s" % (page_no, exc))
            if queued:
                try:
                    apply_redactions_safely(page)
                except Exception as exc:
                    warnings.append("Could not remove old text on page %d: %s" % (page_no, exc))

            # ---- 2. write the new text
            for e in queued:
                try:
                    write_text_edit(doc, page, e, warnings, rotation, font_cache)
                except Exception as exc:
                    warnings.append("Could not write text on page %d: %s" % (page_no, exc))

            # ---- 3. images
            for e in group["images"]:
                try:
                    apply_image_edit(doc, page, e, derotate, warnings)
                except Exception as exc:
                    warnings.append("Image edit on page %d failed: %s" % (page_no, exc))

            if rotation:
                page.set_rotation(rotation)

        out = doc.tobytes(garbage=3, deflate=True)
    finally:
        doc.close()

    header = json.dumps(warnings[:20])
    if len(header) > 3000:
        header = header[:3000]
    return Response(
        content=out,
        media_type="application/pdf",
        headers={
            "Content-Disposition": 'attachment; filename="edited.pdf"',
            "X-Edit-Warnings": header,
        },
    )


def apply_image_edit(doc, page, e, derotate, warnings):
    action = e.get("action")
    xref = int(e.get("xref", 0))
    if not xref:
        warnings.append("An inline image cannot be edited.")
        return
    new_bytes = None
    if action in ("move", "resize"):
        new_bytes = doc.extract_image(xref).get("image")
    elif action == "replace" and e.get("image_b64"):
        new_bytes = base64.b64decode(e["image_b64"])

    if not hasattr(page, "delete_image"):
        warnings.append("This PyMuPDF version cannot delete images. Upgrade PyMuPDF.")
        return
    page.delete_image(xref)

    if action == "remove" or not new_bytes:
        return
    rect = fitz.Rect(e.get("new_bbox") or e["bbox"]) * derotate
    rect.normalize()
    page.insert_image(rect, stream=new_bytes, keep_proportion=False, overlay=True)
