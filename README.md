# Free PDF Studio

Browser-based PDF tools (merge, split, compress, organise, watermark,
convert and edit) with an optional FastAPI + PyMuPDF backend that enables
true text replacement in the editor.

## Privacy model

- Most tools run **locally in the browser**; files are not uploaded.
- The editor's true text replacement uses the backend **only when a backend
  URL is configured**. In that case the PDF is uploaded to that backend for
  `/inspect` and `/apply-edits`, processed in memory, and not stored by this
  code. Whoever operates the backend can see uploaded files in transit/at
  processing time, so only configure a backend you trust.
- Conversion tools are honest about their output: e.g. CSV → PDF, PDF text →
  CSV, PDF pages → a ZIP of slide images + notes, and PDF metadata/archival
  preparation (not guaranteed PDF/A). Word/PowerPoint → PDF extracts text and
  does not preserve full layout.

## Run the frontend locally

```bash
python3 -m http.server 8787 --directory public
# open http://localhost:8787
```

Or with Cloudflare Wrangler (see `wrangler.jsonc`):

```bash
npx wrangler dev
npx wrangler deploy
```

`public/_headers` provides CSP/security headers on Cloudflare.

## Run the backend locally

```bash
python3 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt
.venv/bin/uvicorn backend.main:app --reload --port 8000
curl http://127.0.0.1:8000/health
```

Then either set `DEFAULT_BACKEND_URL` in `public/edit.js` to your backend
origin (no trailing slash) before deploying the frontend, or use the
editor's advanced settings field in the browser (stored in `localStorage`).
There is intentionally **no default deployed backend URL** in this repo.

## Deploy the backend

Docker:

```bash
docker build -t free-pdf-studio-backend .
docker run -p 8000:8000 -e CORS_ORIGINS=https://your-frontend.example free-pdf-studio-backend
```

Render: this repo includes `render.yaml` (Docker web service, health check
`/health`). After creating the service, set `CORS_ORIGINS` in Render to the
exact deployed frontend origin(s). Then set that Render service URL as
`DEFAULT_BACKEND_URL` in `public/edit.js` and redeploy the frontend.

## Backend environment variables

| Variable | Default | Meaning |
|---|---|---|
| `CORS_ORIGINS` | localhost dev origins | Comma-separated exact frontend origins. Wildcards are ignored; set this in production. |
| `MAX_UPLOAD_BYTES` | `26214400` (25 MiB) | Upload limit, enforced while reading. |
| `MAX_PAGES` | `200` | Maximum PDF pages. |
| `MAX_TEXT_EDITS` / `MAX_IMAGE_EDITS` | `1000` / `200` | Edit payload limits. |
| `MAX_EDITS_JSON_BYTES` | `8388608` | `edits_json` size limit. |
| `MAX_IMAGE_BYTES` | `10485760` | Replacement image limit. |
| `RATE_LIMIT_REQUESTS` | `30` | POSTs per IP per window (`0` disables). In-memory only; use a gateway/Redis for multi-instance limits. |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | Rate-limit window. |
| `TRUST_PROXY` | unset | Set `true` only behind a trusted proxy so `X-Forwarded-For` is used for rate limiting. |
| `PORT` | `8000` | Docker/Render listen port. |

## Tests

```bash
python3 -m venv /tmp/pdf-editor-venv
/tmp/pdf-editor-venv/bin/pip install -r backend/requirements-dev.txt
/tmp/pdf-editor-venv/bin/python -m pytest backend/tests -q
python3 scripts/check_static.py
```

GitHub Actions (`.github/workflows/ci.yml`) runs backend tests, JS syntax
checks and static link/meta checks.

## Licence

MIT — see `LICENSE`.
