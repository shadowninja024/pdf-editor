#!/usr/bin/env python3
"""Static checks for the public/ site. Stdlib only; run from anywhere:

    python3 scripts/check_static.py

Fails (exit 1) on: broken internal links, missing meta description on the
main pages listed below, JS syntax errors (via `node --check` when node is
available), a placeholder backend URL shipped as a default, or the landing
page regaining a redirect / heavy PDF libraries. Other findings are warnings.
"""
import pathlib
import re
import shutil
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"

# Every page must carry the full brand/meta block (see check_brand).

errors, warnings = [], []


def check_links(html_files):
    attr = re.compile(r'''(?:href|src)\s*=\s*["']([^"']+)["']''', re.I)
    for f in html_files:
        for url in attr.findall(f.read_text(errors="replace")):
            if re.match(r"(https?:)?//", url) or url.startswith(
                    ("mailto:", "tel:", "data:", "blob:", "javascript:", "#")):
                continue
            path = url.split("#")[0].split("?")[0]
            if not path:
                continue
            target = (PUBLIC / path.lstrip("/")) if path.startswith("/") \
                else (f.parent / path)
            if path.endswith("/") or target.is_dir():
                target = target / "index.html"
            if not target.is_file():
                errors.append(f"{f.relative_to(ROOT)}: broken internal link {url!r}")


def check_meta(html_files):
    for f in html_files:
        rel = str(f.relative_to(PUBLIC))
        m = re.search(r'<meta\s+name="description"\s+content="([^"]+)"',
                      f.read_text(errors="replace"))
        if not m:
            errors.append(f"public/{rel}: missing meta description")
        elif not 100 <= len(m.group(1)) <= 170:
            errors.append(f"public/{rel}: meta description length "
                          f"{len(m.group(1))} outside 100-170")


def check_brand(html_files):
    """Logo, favicon, manifest and social meta on every page."""
    required = [
        (r'<link rel="icon" href="/favicon\.svg\?v=3"', "favicon.svg link"),
        (r'<link rel="apple-touch-icon" href="/logo\.svg\?v=3"', "apple-touch-icon"),
        (r'<link rel="manifest" href="/site\.webmanifest"', "web manifest"),
        (r'<link rel="canonical" href="https://pdf-editor\.shadowninja\.workers\.dev/',
         "canonical URL"),
        (r'<meta property="og:image" content="https://[^"]+/og-image\.svg\?v=3"',
         "og:image"),
        (r'<meta name="twitter:card" content="summary_large_image"',
         "twitter card"),
        (r'<meta name="theme-color" content="#0e0e14"', "theme-color"),
        (r'<img class="brand-logo" src="/logo\.svg\?v=3"', "header logo"),
    ]
    for f in html_files:
        text = f.read_text(errors="replace")
        rel = f.relative_to(ROOT)
        for pattern, label in required:
            if not re.search(pattern, text):
                errors.append(f"{rel}: missing {label}")
    for asset in ("logo.svg", "favicon.svg", "og-image.svg", "site.webmanifest"):
        if not (PUBLIC / asset).is_file():
            errors.append(f"public/{asset}: brand asset missing")
    index = (PUBLIC / "index.html").read_text(errors="replace")
    if '"@type":"WebApplication"' not in index and '"@type": "WebApplication"' not in index:
        errors.append("public/index.html: missing WebApplication JSON-LD")


def check_js():
    node = shutil.which("node")
    js_files = sorted(PUBLIC.rglob("*.js"))
    if not node:
        warnings.append("node not found; skipped `node --check` on JS files")
        return
    for f in js_files:
        r = subprocess.run([node, "--check", str(f)],
                           capture_output=True, text=True)
        if r.returncode != 0:
            errors.append(f"{f.relative_to(ROOT)}: node --check failed:\n"
                          f"{(r.stderr or r.stdout).strip()}")


def check_backend_default():
    # Hostname-shaped placeholders only (not the placeholder= attribute).
    placeholder = re.compile(
        r"your-service-name|your-backend|https?://[^\s\"']*placeholder", re.I)
    assign = re.compile(r'DEFAULT_BACKEND_URL\s*=\s*"([^"]*)"')
    for f in sorted(PUBLIC.rglob("*")):
        if not f.is_file() or f.suffix not in (".html", ".js"):
            continue
        text = f.read_text(errors="replace")
        if placeholder.search(text):
            errors.append(f"{f.relative_to(ROOT)}: contains a placeholder "
                          "backend URL/hostname")
        for value in assign.findall(text):
            if value and placeholder.search(value):
                errors.append(f"{f.relative_to(ROOT)}: DEFAULT_BACKEND_URL "
                              f"defaults to a placeholder: {value!r}")


def check_landing():
    index = PUBLIC / "index.html"
    text = index.read_text(errors="replace")
    if "location.replace" in text or 'http-equiv="refresh"' in text:
        errors.append("public/index.html: landing page must not redirect")
    for lib in ("pdf-lib", "pdf.min.js", "jszip"):
        if lib in text:
            errors.append(f"public/index.html: landing page must not load {lib}")


def check_navigation(html_files):
    expected = ["/merge.html", "/compress.html", "/organize.html",
                "/split.html", "/stamp.html", "/convert.html", "/edit.html", "/tools.html"]
    brand = re.compile(r'<a href="([^"]+)" class="brand"[^>]*>')
    nav = re.compile(r'<a href="([^"]+)" class="nav-link(?: active)?">')
    for f in html_files:
        text = f.read_text(errors="replace")
        rel = f.relative_to(ROOT)
        brands = brand.findall(text)
        if not brands or any(b != "/" for b in brands):
            errors.append(f"{rel}: brand/logo links must point to '/', got {brands!r}")
        links = nav.findall(text)
        if links != expected:
            errors.append(f"{rel}: navigation links differ from the full menu: {links!r}")


def check_sri(html_files):
    cdn = re.compile(r'<script\s+src="(https://(?:unpkg\.com|cdnjs\.cloudflare\.com)/[^"]+)"([^>]*)>')
    for f in html_files:
        for url, rest in cdn.findall(f.read_text(errors="replace")):
            if "integrity=" not in rest:
                warnings.append(f"{f.relative_to(ROOT)}: CDN script without "
                                f"SRI integrity: {url}")


def main():
    html_files = sorted(PUBLIC.rglob("*.html"))
    if not html_files:
        print("error: no HTML files under public/", file=sys.stderr)
        return 1
    check_links(html_files)
    check_meta(html_files)
    check_brand(html_files)
    check_js()
    check_backend_default()
    check_landing()
    check_navigation(html_files)
    check_sri(html_files)
    for w in warnings:
        print(f"warning: {w}")
    for e in errors:
        print(f"error: {e}", file=sys.stderr)
    print(f"check_static: {len(html_files)} HTML files, "
          f"{len(errors)} error(s), {len(warnings)} warning(s)")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
