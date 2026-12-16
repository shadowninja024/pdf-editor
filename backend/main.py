import json
import fitz  # PyMuPDF
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response

app = FastAPI(title="Free PDF Studio Backend")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
async def health():
    return {"status": "ok"}


def classify_font_family(font_name: str) -> str:
    name = (font_name or "").lower()
    if any(k in name for k in ("courier", "mono", "consolas", "menlo", "code")):
        return "mono"
    if any(k in name for k in ("times", "serif", "georgia", "garamond", "cambria", "palatino")):
        if "sans" not in name:
            return "serif"
    return "sans"


def pick_fontname(family: str, is_bold: bool, is_italic: bool) -> str:
    fam = family if family in ("sans", "serif", "mono") else "sans"
    if fam == "serif":
        if is_bold and is_italic:
            return "tibo"  # Times-BoldItalic
        if is_bold:
            return "tibo"
        if is_italic:
            return "tiro"  # Times-Italic
        return "tiro"  # Times-Roman

    if fam == "mono":
        if is_bold and is_italic:
            return "cobi"  # Courier-BoldOblique
        if is_bold:
            return "cobo"  # Courier-Bold
        if is_italic:
            return "coit"  # Courier-Oblique
        return "cour"  # Courier

    # Default: Helvetica (sans)
    if is_bold and is_italic:
        return "hebi"  # Helvetica-BoldOblique
    if is_bold:
        return "hebo"  # Helvetica-Bold
    if is_italic:
        return "heit"  # Helvetica-Oblique
    return "helv"  # Helvetica


@app.post("/inspect")
async def inspect_pdf(file: UploadFile = File(...)):
    pdf_bytes = await file.read()
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    pages_out = []

    try:
        for page_index, page in enumerate(doc):
            blocks = page.get_text("dict").get("blocks", [])
            spans_out = []

            for block in blocks:
                if block.get("type") != 0:
                    continue
                for line in block.get("lines", []):
                    for span in line.get("spans", []):
                        raw_text = span.get("text", "")
                        if not raw_text.strip():
                            continue
                        flags = span.get("flags", 0)
                        font_raw = span.get("font", "")
                        is_bold = bool(flags & 16) or ("bold" in font_raw.lower())
                        is_italic = bool(flags & 2) or any(
                            w in font_raw.lower() for w in ("italic", "oblique")
                        )
                        spans_out.append(
                            {
                                "text": raw_text,
                                "bbox": list(span.get("bbox", [0, 0, 0, 0])),
                                "origin": list(span.get("origin", [0, 0])),
                                "size": round(float(span.get("size", 12)), 2),
                                "font": font_raw,
                                "family": classify_font_family(font_raw),
                                "is_bold": is_bold,
                                "is_italic": is_italic,
                                "color": int(span.get("color", 0)),
                            }
                        )

            pages_out.append(
                {
                    "page": page_index + 1,
                    "width": float(page.rect.width),
                    "height": float(page.rect.height),
                    "spans": spans_out,
                }
            )
    finally:
        doc.close()

    return {"pages": pages_out}


@app.post("/apply-edits")
async def apply_edits(file: UploadFile = File(...), edits_json: str = Form(...)):
    pdf_bytes = await file.read()
    edits = json.loads(edits_json) if edits_json else []
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")

    try:
        for edit in edits:
            page_num = int(edit.get("page", 1))
            if page_num < 1 or page_num > len(doc):
                continue

            page = doc[page_num - 1]
            bbox_vals = edit.get("bbox")
            if not bbox_vals or len(bbox_vals) != 4:
                continue

            rect = fitz.Rect(bbox_vals)
            # Slightly pad the redaction box so old glyph edges don't peek through
            padded_rect = fitz.Rect(
                rect.x0 - 0.5,
                rect.y0 - 0.5,
                rect.x1 + 0.5,
                rect.y1 + 0.5,
            )

            page.add_redact_annot(padded_rect, fill=(1, 1, 1))
            page.apply_redactions(images=fitz.PDF_REDACT_IMAGE_NONE)

            new_text = str(edit.get("new_text", ""))
            if new_text.strip():
                origin_vals = edit.get("origin")
                if origin_vals and len(origin_vals) == 2:
                    pt = fitz.Point(float(origin_vals[0]), float(origin_vals[1]))
                else:
                    pt = fitz.Point(rect.x0, rect.y1 - 2)

                size = max(5.0, min(96.0, float(edit.get("size", 12))))
                family = edit.get("family") or classify_font_family(edit.get("font", ""))
                is_bold = bool(edit.get("is_bold", False))
                is_italic = bool(edit.get("is_italic", False))
                fontname = pick_fontname(family, is_bold, is_italic)

                color_int = int(edit.get("color", 0))
                r = ((color_int >> 16) & 255) / 255.0
                g = ((color_int >> 8) & 255) / 255.0
                b = (color_int & 255) / 255.0

                page.insert_text(
                    pt,
                    new_text,
                    fontsize=size,
                    fontname=fontname,
                    color=(r, g, b),
                )

        out_bytes = doc.tobytes(garbage=4, deflate=True)
    finally:
        doc.close()

    return Response(
        content=out_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": 'attachment; filename="edited.pdf"'},
    )
  
