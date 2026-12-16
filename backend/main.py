import json
import fitz
from fastapi import FastAPI, File, Form, UploadFile, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response

app = FastAPI(title="Free PDF Studio Backend")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST"],
    allow_headers=["*"]
)

MAX_BYTES = 30 * 1024 * 1024

@app.get("/health")
def health():
    return {"status": "ok"}

def family_of(name):
    n = (name or "").lower()
    if any(x in n for x in ("courier", "mono", "consolas")):
        return "mono"
    if any(x in n for x in ("times", "garamond", "georgia", "cambria")):
        return "serif"
    return "sans"
    def font_of(family, bold, italic):
    base = {
        "sans": ("helv", "hebo", "heit", "hebi"),
        "serif": ("tiro", "tibo", "tiit", "tibi"),
        "mono": ("cour", "cobo", "coit", "cobi")
    }.get(family, ("helv", "hebo", "heit", "hebi"))
    return base[(2 if italic else 0) + (1 if bold else 0)]

async def read_doc(file):
    data = await file.read(MAX_BYTES + 1)
    if not data or len(data) > MAX_BYTES:
        raise HTTPException(413, "PDF must be between 1 byte and 30 MB")
    try:
        doc = fitz.open(stream=data, filetype="pdf")
        if doc.needs_pass:
            raise ValueError("Password-protected PDF")
        return doc
    except Exception as exc:
        raise HTTPException(400, f"Cannot open PDF: {exc}")
        @app.post("/inspect")
async def inspect(file: UploadFile = File(...)):
    doc = await read_doc(file)
    try:
        pages = []
        for index, page in enumerate(doc):
            spans = []
            blocks = page.get_text("dict")["blocks"]
            for block in blocks:
                if block.get("type") != 0:
                    continue
                for line in block.get("lines", []):
                    for sp in line.get("spans", []):
                        if not sp.get("text", "").strip():
                            continue
                        name = sp.get("font", "")
                        flags = sp.get("flags", 0)
                                                spans.append({
                            "text": sp["text"],
                            "bbox": list(sp["bbox"]),
                            "origin": list(sp["origin"]),
                            "size": sp["size"],
                            "font": name,
                            "family": family_of(name),
                            "is_bold": bool(flags & 16) or "bold" in name.lower(),
                            "is_italic": bool(flags & 2) or "italic" in name.lower() or "oblique" in name.lower(),
                            "color": sp.get("color", 0)
                        })
            pages.append({
                "page": index + 1,
                "width": page.rect.width,
                "height": page.rect.height,
                "spans": spans
            })
        return {"pages": pages}
    finally:
        doc.close()
        @app.post("/apply-edits")
async def apply_edits(
    file: UploadFile = File(...),
    edits_json: str = Form(...)
):
    try:
        edits = json.loads(edits_json)
        if not isinstance(edits, list) or len(edits) > 1000:
            raise ValueError("Expected up to 1000 edits")
    except (ValueError, TypeError) as exc:
        raise HTTPException(400, f"Invalid edits_json: {exc}")

    doc = await read_doc(file)
    try:
        pending = {}
        for edit in edits:
            try:
                page_no = int(edit["page"])
                rect = fitz.Rect([float(v) for v in edit["bbox"]])
                                if (
                    not 1 <= page_no <= len(doc)
                    or not rect.is_finite
                    or rect.is_empty
                ):
                    raise ValueError("Invalid page/rectangle")

                page = doc[page_no - 1]
                rect = rect & page.rect

                if rect.is_empty:
                    raise ValueError("Rectangle outside page")

                pending.setdefault(page_no, []).append((rect, edit))

            except (KeyError, ValueError, TypeError, OverflowError) as exc:
                raise HTTPException(400, f"Invalid edit: {exc}")
                        for page_no, entries in pending.items():
            page = doc[page_no - 1]

            # Remove selected text regions
            for rect, edit in entries:
                page.add_redact_annot(
                    rect,
                    fill=(1, 1, 1)
                )

            page.apply_redactions(
                images=fitz.PDF_REDACT_IMAGE_NONE,
                graphics=fitz.PDF_REDACT_LINE_ART_NONE,
                text=fitz.PDF_REDACT_TEXT_REMOVE
            )

            # Insert replacement text
            for rect, edit in entries:
                text = str(edit.get("new_text", ""))
                if not text:
                    continue
                                    size = max(
                    5,
                    min(96, float(edit.get("size", 12)))
                )

                font = font_of(
                    edit.get("family", "sans"),
                    bool(edit.get("is_bold")),
                    bool(edit.get("is_italic"))
                )

                ci = int(edit.get("color", 0)) & 0xffffff

                color = (
                    ((ci >> 16) & 255) / 255,
                    ((ci >> 8) & 255) / 255,
                    (ci & 255) / 255
                )

                origin = edit.get("origin") or [
                    rect.x0, rect.y1 - 1
                ]

                x = float(origin[0])
                y = float(origin[1])
                                try:
                    width = fitz.get_text_length(
                        text,
                        fontname=font,
                        fontsize=size
                    )

                    available = max(
                        rect.width + 8, 8
                    )

                    if width > available:
                        size *= available / width

                    if size < 4:
                        raise ValueError(
                            "Replacement text is too long for this span"
                        )

                    page.insert_text(
                        (x, y),
                        text,
                        fontsize=size,
                        fontname=font,
                        color=color
                    )
                                                    except Exception as exc:
                    raise HTTPException(
                        422,
                        f"Cannot insert text on page {page_no}: {exc}"
                    )

        output = doc.tobytes(
            garbage=4,
            deflate=True
        )

        return Response(
            content=output,
            media_type="application/pdf",
            headers={
                "Content-Disposition":
                'attachment; filename="edited.pdf"'
            }
        )

    finally:
        doc.close()
        
