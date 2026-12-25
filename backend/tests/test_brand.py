"""Brand identity: logo, favicon, manifest, descriptions and social meta."""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PUB = ROOT / "public"
BASE = "https://pdf-editor.shadowninja.workers.dev"


def pages():
    return sorted(PUB.rglob("*.html"))


def test_brand_assets_exist_and_are_svg():
    for name in ("logo.svg", "favicon.svg", "og-image.svg"):
        text = (PUB / name).read_text(encoding="utf-8")
        assert text.lstrip().startswith("<svg"), name
        assert "Free PDF Studio" in text, name
    assert 'viewBox="0 0 1200 630"' in (PUB / "og-image.svg").read_text()
    # Concept 2 "layered pages + slash" mark (chosen by Sagar over Folded P)
    for name in ("logo.svg", "favicon.svg", "og-image.svg"):
        text = (PUB / name).read_text(encoding="utf-8")
        assert 'transform="rotate(-11 26 34)"' in text, name
        assert 'd="M31.5 43.5 44.5 22"' in text, name


def test_manifest():
    m = json.loads((PUB / "site.webmanifest").read_text(encoding="utf-8"))
    assert m["name"] == "Free PDF Studio"
    assert m["short_name"] == "PDF Studio"
    assert m["theme_color"] == m["background_color"] == "#0e0e14"
    assert {i["src"] for i in m["icons"]} == {"/favicon.svg?v=3", "/logo.svg?v=3"}
    assert "no uploads" in m["description"]


def test_every_page_has_logo_favicon_and_meta():
    assert len(pages()) == 22
    descriptions = set()
    for f in pages():
        rel = str(f.relative_to(PUB))
        text = f.read_text(encoding="utf-8")
        assert '<img class="brand-logo" src="/logo.svg?v=3"' in text, rel
        assert '<link rel="icon" href="/favicon.svg?v=3"' in text, rel
        assert '<link rel="apple-touch-icon" href="/logo.svg?v=3"' in text, rel
        assert '<link rel="manifest" href="/site.webmanifest"' in text, rel
        assert '<meta name="theme-color" content="#0e0e14"' in text, rel
        assert f'property="og:image" content="{BASE}/og-image.svg?v=3"' in text, rel
        assert 'name="twitter:card" content="summary_large_image"' in text, rel
        canonical = BASE + ("/" if rel == "index.html" else f"/{rel}")
        assert f'<link rel="canonical" href="{canonical}"' in text, rel
        desc = re.search(r'name="description" content="([^"]+)"', text).group(1)
        assert 120 <= len(desc) <= 165, (rel, len(desc))
        descriptions.add(desc)
    assert len(descriptions) == 22  # unique per page, not copy-paste


def test_homepage_description_hero_and_jsonld():
    text = (PUB / "index.html").read_text(encoding="utf-8")
    assert 'class="hero-logo"' in text
    assert "your files never leave your device" in text
    assert "no sign-up and no uploads" in text
    ld = re.search(r'<script type="application/ld\+json">(.+?)</script>', text, re.S)
    data = json.loads(ld.group(1))
    assert data["@type"] == "WebApplication"
    assert data["offers"]["price"] == "0"
    assert "Edit PDF text" in data["featureList"]


def test_readme_has_logo_and_description():
    text = (ROOT / "README.md").read_text(encoding="utf-8")
    assert 'src="public/logo.svg?v=3"' in text
    assert "your files never leave your device" in text
