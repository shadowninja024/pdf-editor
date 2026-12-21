"""
Free PDF Studio backend (FastAPI + PyMuPDF).

Endpoints: GET /health, POST /inspect, POST /apply-edits.
Configuration is via environment variables; see README.md. In particular
CORS_ORIGINS must list the deployed frontend origin(s) in production.
"""

import base64
import binascii
import glob
import json
import math
import os
import re
import threading
import time
from collections import defaultdict, deque

import fitz  # PyMuPDF
from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response


def _env_int(name, default, minimum=1):
    try:
        return max(minimum, int(os.environ.get(name, default)))
    except (TypeError, ValueError):
        return default


MAX_UPLOAD_BYTES = _env_int("MAX_UPLOAD_BYTES", 25 * 1024 * 1024)
MAX_PAGES = _env_int("MAX_PAGES", 200)
MAX_TEXT_EDITS = _env_int("MAX_TEXT_EDITS", 1000)
MAX_IMAGE_EDITS = _env_int("MAX_IMAGE_EDITS", 200)
MAX_EDITS_JSON_BYTES = _env_int("MAX_EDITS_JSON_BYTES", 8 * 1024 * 1024)
MAX_IMAGE_BYTES = _env_int("MAX_IMAGE_BYTES", 10 * 1024 * 1024)
RATE_LIMIT_REQUESTS = _env_int("RATE_LIMIT_REQUESTS", 30, minimum=0)
RATE_LIMIT_WINDOW_SECONDS = _env_int("RATE_LIMIT_WINDOW_SECONDS", 60)
TRUST_PROXY = os.environ.get("TRUST_PROXY", "").lower() in ("1", "true", "yes")

_DEFAULT_ORIGINS = [
    "http://localhost:8000", "http://127.0.0.1:8000",
    "http://localhost:5173", "http://127.0.0.1:5173",
    "http://localhost:8787", "http://127.0.0.1:8787",
]


def _cors_origins():
    raw = os.environ.get("CORS_ORIGINS", "").strip()
    if not raw:
        return list(_DEFAULT_ORIGINS)
    # Wildcards are deliberately not honoured: list exact origins instead.
    return [o.strip().rstrip("/") for o in raw.split(",") if o.strip() and o.strip() != "*"]


class ApiError(Exception):
    def __init__(self, status_code, message):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


app = FastAPI(title="Free PDF Studio Backend")


@app.exception_handler(ApiError)
async def api_error_handler(request, exc):
    return JSONResponse({"error": exc.message}, status_code=exc.status_code)


_rate_lock = threading.Lock()
_rate_hits = defaultdict(deque)


def _client_ip(request):
    if TRUST_PROXY:
        forwarded = request.headers.get("x-forwarded-for", "")
        if forwarded:
            return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


@app.middleware("http")
async def security_and_rate_limit(request, call_next):
    if RATE_LIMIT_REQUESTS and request.method == "POST" and request.url.path in ("/inspect", "/apply-edits"):
        now = time.monotonic()
        key = _client_ip(request)
        with _rate_lock:
            hits = _rate_hits[key]
            while hits and hits[0] <= now - RATE_LIMIT_WINDOW_SECONDS:
                hits.popleft()
            if len(hits) >= RATE_LIMIT_REQUESTS:
                response = JSONResponse(
                    {"error": "Too many requests. Please wait and try again."}, status_code=429
                )
                response.headers["Retry-After"] = str(RATE_LIMIT_WINDOW_SECONDS)
                return _security_headers(response)
            hits.append(now)
    return _security_headers(await call_next(request))


def _security_headers(response):
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("Cache-Control", "no-store")
    response.headers.setdefault("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins(),
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type"],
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


def _open_pdf(pdf_bytes):
    if not pdf_bytes:
        raise ApiError(400, "Uploaded file is empty.")
    try:
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    except Exception:
        raise ApiError(400, "Cannot open PDF. The file may be corrupt or not a PDF.")
    if doc.needs_pass:
        doc.close()
        raise ApiError(400, "PDF is password protected.")
    if len(doc) > MAX_PAGES:
        doc.close()
        raise ApiError(413, "PDF has too many pages (limit %d)." % MAX_PAGES)
    if len(doc) == 0:
        doc.close()
        raise ApiError(400, "PDF has no pages.")
    return doc


def inspect_pdf_bytes(pdf_bytes):
    doc = _open_pdf(pdf_bytes)
    pages_out = []
    try:
        for index, page in enumerate(doc):
            segments, images = build_segments(page, index)
            pages_out.append({
                "page": index + 1,
                "width": float(page.rect.width),
                "height": float(page.rect.height),
                "segments": segments,
                "images": images,
            })
    finally:
        doc.close()
    return {"pages": pages_out}


async def _read_upload_limited(file):
    chunks = []
    total = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise ApiError(413, "Uploaded file is too large (limit %d bytes)." % MAX_UPLOAD_BYTES)
        chunks.append(chunk)
    return b"".join(chunks)


@app.post("/inspect")
async def inspect_pdf(file: UploadFile = File(...)):
    pdf_bytes = await _read_upload_limited(file)
    return await run_in_threadpool(inspect_pdf_bytes, pdf_bytes)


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


def _is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _validate_rect(value, field, required=True):
    if value is None and not required:
        return None
    if not isinstance(value, (list, tuple)) or len(value) != 4 or not all(_is_number(v) for v in value):
        raise ApiError(400, "%s must be an array of 4 finite numbers." % field)
    rect = [float(v) for v in value]
    if rect[2] < rect[0] or rect[3] < rect[1]:
        raise ApiError(400, "%s must have x1>=x0 and y1>=y0." % field)
    return rect


def _validate_point(value, field):
    if not isinstance(value, (list, tuple)) or len(value) != 2 or not all(_is_number(v) for v in value):
        raise ApiError(400, "%s must be an array of 2 finite numbers." % field)
    return [float(value[0]), float(value[1])]


def _validate_page(value):
    if not isinstance(value, int) or isinstance(value, bool) or value < 1:
        raise ApiError(400, "Each edit page must be a positive integer.")
    return value


def validate_payload(payload):
    if isinstance(payload, list):
        payload = {"text": payload, "images": []}
    if not isinstance(payload, dict):
        raise ApiError(400, "edits_json must be an object with text/images arrays.")
    unknown = set(payload) - {"text", "images"}
    if unknown:
        raise ApiError(400, "edits_json has unknown fields: %s." % ", ".join(sorted(unknown)))
    text_edits = payload.get("text", [])
    image_edits = payload.get("images", [])
    if not isinstance(text_edits, list) or not isinstance(image_edits, list):
        raise ApiError(400, "text and images must be arrays.")
    if len(text_edits) > MAX_TEXT_EDITS:
        raise ApiError(413, "Too many text edits (limit %d)." % MAX_TEXT_EDITS)
    if len(image_edits) > MAX_IMAGE_EDITS:
        raise ApiError(413, "Too many image edits (limit %d)." % MAX_IMAGE_EDITS)

    clean_text = []
    for e in text_edits:
        if not isinstance(e, dict):
            raise ApiError(400, "Each text edit must be an object.")
        item = dict(e)
        item["page"] = _validate_page(e.get("page", 1))
        item["bbox"] = _validate_rect(e.get("bbox"), "bbox")
        item["origin"] = _validate_point(e.get("origin"), "origin")
        for field in ("new_text", "orig_text", "font"):
            if field in item and item[field] is not None and not isinstance(item[field], str):
                raise ApiError(400, "%s must be a string." % field)
            if isinstance(item.get(field), str) and len(item[field]) > 5000:
                raise ApiError(413, "%s is too long." % field)
        if "size" in item and (not _is_number(item["size"]) or not (3 <= item["size"] <= 200)):
            raise ApiError(400, "size must be a number between 3 and 200.")
        if "color" in item and (not isinstance(item["color"], int) or isinstance(item["color"], bool)
                                 or not (0 <= item["color"] <= 0xFFFFFF)):
            raise ApiError(400, "color must be an integer between 0 and 16777215.")
        if item.get("family") not in (None, "sans", "serif", "mono"):
            raise ApiError(400, "family must be sans, serif or mono.")
        for field in ("is_bold", "is_italic", "style_changed"):
            if field in item and not isinstance(item[field], bool):
                raise ApiError(400, "%s must be a boolean." % field)
        clean_text.append(item)

    clean_images = []
    for e in image_edits:
        if not isinstance(e, dict):
            raise ApiError(400, "Each image edit must be an object.")
        item = dict(e)
        item["page"] = _validate_page(e.get("page", 1))
        if item.get("action") not in ("move", "resize", "remove", "replace"):
            raise ApiError(400, "Image action must be move, resize, remove or replace.")
        xref = item.get("xref")
        if not isinstance(xref, int) or isinstance(xref, bool) or xref <= 0:
            raise ApiError(400, "Image xref must be a positive integer.")
        item["bbox"] = _validate_rect(item.get("bbox"), "bbox")
        item["new_bbox"] = _validate_rect(item.get("new_bbox"), "new_bbox", required=False)
        if item["action"] == "replace":
            encoded = item.get("image_b64")
            if not isinstance(encoded, str) or not encoded:
                raise ApiError(400, "image_b64 is required for replace.")
            try:
                decoded = base64.b64decode(encoded, validate=True)
            except (binascii.Error, ValueError):
                raise ApiError(400, "image_b64 is not valid base64.")
            if len(decoded) > MAX_IMAGE_BYTES:
                raise ApiError(413, "Replacement image is too large.")
            if not (decoded.startswith(b"\x89PNG") or decoded.startswith(b"\xff\xd8")
                    or decoded.startswith(b"GIF8") or decoded[8:12] == b"WEBP"):
                raise ApiError(400, "Replacement image must be PNG, JPEG, GIF or WebP.")
        clean_images.append(item)
    return clean_text, clean_images


def _warnings_header(warnings):
    chosen = []
    for warning in warnings[:20]:
        candidate = chosen + [str(warning)[:300]]
        if len(json.dumps(candidate)) > 3000:
            break
        chosen = candidate
    if len(chosen) < min(len(warnings), 20):
        note = "Additional warnings truncated."
        while chosen and len(json.dumps(chosen + [note])) > 3000:
            chosen.pop()
        chosen.append(note)
    return json.dumps(chosen)


def apply_edits_bytes(pdf_bytes, text_edits, image_edits):
    doc = _open_pdf(pdf_bytes)
    warnings = []
    font_cache = {}
    try:
        pages = {}
        for e in text_edits:
            if e["page"] > len(doc):
                raise ApiError(400, "Edit page %d is out of range." % e["page"])
            pages.setdefault(e["page"], {"text": [], "images": []})["text"].append(e)
        for e in image_edits:
            if e["page"] > len(doc):
                raise ApiError(400, "Edit page %d is out of range." % e["page"])
            pages.setdefault(e["page"], {"text": [], "images": []})["images"].append(e)

        for page_no, group in sorted(pages.items()):
            page = doc[page_no - 1]
            rotation = page.rotation
            if rotation:
                derotate = page.derotation_matrix
                page.set_rotation(0)
            else:
                derotate = fitz.Identity
            queued = []
            for e in group["text"]:
                try:
                    rect = fitz.Rect(e["bbox"]) * derotate
                    rect.normalize()
                    inset = rect.height * REDACT_INSET
                    cut = fitz.Rect(rect.x0 + 0.3, rect.y0 + inset, rect.x1 - 0.3, rect.y1 - inset)
                    if cut.is_empty or cut.width <= 0 or cut.height <= 0:
                        cut = rect
                    page.add_redact_annot(cut, fill=False, cross_out=False)
                    origin = fitz.Point(e["origin"][0], e["origin"][1]) * derotate
                    e["origin_content"] = [origin.x, origin.y]
                    queued.append(e)
                except Exception:
                    warnings.append("An edit on page %d was skipped." % page_no)
            if queued:
                try:
                    apply_redactions_safely(page)
                except Exception:
                    warnings.append("Could not remove old text on page %d." % page_no)
            for e in queued:
                try:
                    write_text_edit(doc, page, e, warnings, rotation, font_cache)
                except Exception:
                    warnings.append("Could not write text on page %d." % page_no)
            for e in group["images"]:
                try:
                    apply_image_edit(doc, page, e, derotate, warnings)
                except Exception:
                    warnings.append("An image edit on page %d failed." % page_no)
            if rotation:
                page.set_rotation(rotation)
        return doc.tobytes(garbage=3, deflate=True), warnings
    finally:
        doc.close()


@app.post("/apply-edits")
async def apply_edits(file: UploadFile = File(...), edits_json: str = Form(...)):
    if len(edits_json.encode("utf-8")) > MAX_EDITS_JSON_BYTES:
        raise ApiError(413, "edits_json is too large.")
    try:
        payload = json.loads(edits_json) if edits_json else {}
    except Exception:
        raise ApiError(400, "edits_json is not valid JSON.")
    text_edits, image_edits = validate_payload(payload)
    pdf_bytes = await _read_upload_limited(file)
    out, warnings = await run_in_threadpool(apply_edits_bytes, pdf_bytes, text_edits, image_edits)
    return Response(
        content=out,
        media_type="application/pdf",
        headers={
            "Content-Disposition": 'attachment; filename="edited.pdf"',
            "X-Edit-Warnings": _warnings_header(warnings),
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
