/* Free PDF Studio — PDF editor (extracted from edit.html; loaded after /app.js). */
      (function () {
        "use strict";

        /* ====================================================================
           CONFIG — optional backend for true text/image replacement.
           DEFAULT_BACKEND_URL is intentionally empty: with no backend
           configured, editing happens entirely in the browser and no file
           is uploaded anywhere. To use a backend, either set this to your
           deployed backend's base URL (no trailing slash needed) or enter
           the URL under "Advanced settings" on the page, where it is saved
           in localStorage. Do not ship a placeholder URL here.
           ==================================================================== */
        const DEFAULT_BACKEND_URL = "";
        const BACKEND_STORAGE_KEY = "free_pdf_studio_render_url";
        const BACKEND_TIMEOUT_MS = 120000; // Render free tier can need ~60s to wake up

        const { getPdfLib, downloadPdfBytes } = window.PdfStudio;

        /* ---------------------------------------------------------------- DOM */
        const $ = (id) => document.getElementById(id);
        const pdfInput = $("editorPdfInput"), imgInput = $("editorImgInput"), replaceImgInput = $("replaceImgInput");
        const openPdfBtn = $("openPdfBtn"), clearEditsBtn = $("clearEditsBtn"), applyBtn = $("applyChangesBtn");
        const statusEl = $("editorStatus"), hintEl = $("editorHint");
        const fileTitleEl = $("editorFileTitle"), fileSubEl = $("editorFileSub"), pageIndicatorEl = $("pageIndicator");
        const prevBtn = $("prevPageBtn"), nextBtn = $("nextPageBtn"), rotateBtn = $("rotatePageBtn");
        const dupBtn = $("duplicatePageBtn"), delBtn = $("deletePageBtn"), insertBtn = $("insertBlankPageBtn");
        const stage = $("editorStage"), sheet = $("sheetContainer"), canvas = $("pdfRenderCanvas"), overlay = $("pdfOverlayLayer");
        const toolFontFamily = $("toolFontFamily"), toolFontWeight = $("toolFontWeight"), toolFontSize = $("toolFontSize"), toolColor = $("toolColor");
        const toolLinkInput = $("toolLinkInput"), toolFormType = $("toolFormType"), toolFormValue = $("toolFormValue"), toolShapeType = $("toolShapeType");
        const optLinkWrap = $("optLinkWrap"), optFormWrap = $("optFormWrap"), optShapeWrap = $("optShapeWrap");
        const activeToolHint = $("activeToolHint"), showSegToggle = $("showSegToggle");
        const findBar = $("findBar"), findQueryInput = $("findQueryInput"), findRunBtn = $("findRunBtn"), findResultText = $("findResultText");
        const sigModal = $("sigModal"), sigPad = $("sigPadCanvas");
        const backendUrlInput = $("backendUrlInput"), backendPill = $("backendStatusPill"), testBackendBtn = $("testBackendBtn");

        /* -------------------------------------------------------------- STATE
           Everything the user adds is stored in PDF POINTS on the page's
           unrotated, top-left based coordinate system. Zoom / rotation / page
           changes therefore never move anything. */
        const S = {
          tool: "select",
          zoom: 1,
          bytes: null,              // original PDF (ArrayBuffer)
          file: null,
          name: "document.pdf",
          pdf: null,                // pdf.js document
          pages: [],                // [{id, src, rot, w, h, items:[]}]  src === null => blank page
          cur: 0,
          baseDims: {},             // src -> {W,H} in points (as displayed)
          edits: {},                // text edits   (segment id -> edit)
          imgEdits: {},             // image edits  (key -> edit)
          assets: {},               // id -> {src, mime, w, h}
          undo: [],
          selected: null,           // selected item id
          selectedImg: null,
          backend: null,            // {pages:{src:{width,height,segments,images}}} when /inspect worked
          browserSegs: {},          // src -> segments from pdf.js (fallback)
          editor: null,             // active inline editor
          scale: 1,                 // CSS px per point
          dpr: 1,
          renderSeq: 0,
          renderTask: null,
          pendingImage: null,       // asset id ready to place
          signature: null,          // asset id
          replaceTarget: null,
        };

        const uid = (p) => (p || "i") + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const curPage = () => S.pages[S.cur];
        const BASELINE = { sans: 0.94, serif: 0.93, mono: 0.87 }; // baseline position inside a 1.2 line box
        const say = (t) => { statusEl.textContent = t; };

        function hexToRgb01(hex) {
          const c = (hex || "#000000").replace("#", "");
          const f = c.length === 3 ? c.split("").map((x) => x + x).join("") : c;
          const n = parseInt(f, 16) || 0;
          return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
        }
        const intToHex = (n) => "#" + (Number(n || 0) & 0xffffff).toString(16).padStart(6, "0");
        const hexToInt = (h) => parseInt((h || "#000000").replace("#", ""), 16) || 0;
        const rgbToHex = (r, g, b) => "#" + [r, g, b].map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("");

        function fontStack(family, bold, italic) {
          const base =
            family === "serif" ? 'Georgia, "Times New Roman", Times, serif'
            : family === "mono" ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace'
            : 'Arial, Helvetica, "Liberation Sans", system-ui, sans-serif';
          return { fontFamily: base, fontWeight: bold ? "700" : "400", fontStyle: italic ? "italic" : "normal" };
        }
        const weightName = (b, i) => (b && i ? "bolditalic" : b ? "bold" : i ? "italic" : "regular");

        async function libsReady() {
          for (let i = 0; i < 100 && (!window.pdfjsLib || !window.PDFLib); i++) await sleep(50);
          if (!window.pdfjsLib) throw new Error("pdf.js did not load. Check your connection and refresh.");
          if (!window.PDFLib) throw new Error("pdf-lib did not load. Check your connection and refresh.");
        }

        /* ------------------------------------------------------------ BACKEND */
        function backendBase() {
          const raw = ((backendUrlInput.value || "").trim() || DEFAULT_BACKEND_URL).replace(/\/+$/, "");
          if (raw) { try { localStorage.setItem(BACKEND_STORAGE_KEY, raw); } catch (_) {} }
          return raw;
        }
        function setPill(kind, text) { backendPill.className = "backend-pill " + kind; backendPill.textContent = text; }

        async function fetchTimeout(url, opts, ms) {
          const ctl = new AbortController();
          const t = setTimeout(() => ctl.abort(), ms || BACKEND_TIMEOUT_MS);
          try { return await fetch(url, Object.assign({}, opts, { signal: ctl.signal })); }
          catch (e) { if (e.name === "AbortError") throw new Error("the backend did not answer in time"); throw e; }
          finally { clearTimeout(t); }
        }

        async function pingBackend() {
          const base = backendBase();
          if (!base) { setPill("warn", "Backend: not set (browser-only mode)"); return false; }
          setPill("warn", "Waking backend (up to ~60s)...");
          try {
            const res = await fetchTimeout(base + "/health", { method: "GET" });
            if (!res.ok) throw new Error("HTTP " + res.status);
            setPill("ok", "Backend: online");
            return true;
          } catch (e) {
            setPill("bad", "Backend: offline");
            say("Backend check failed: " + (e.message || e));
            return false;
          }
        }

        async function inspectOnBackend() {
          const base = backendBase();
          if (!base || !S.file) return false;
          setPill("warn", "Reading PDF on backend...");
          const fd = new FormData();
          fd.append("file", S.file, S.name);
          const res = await fetchTimeout(base + "/inspect", { method: "POST", body: fd });
          if (!res.ok) throw new Error("inspect failed (" + res.status + "): " + (await res.text()).slice(0, 200));
          const data = await res.json();
          const pages = {};
          (data.pages || []).forEach((p) => { pages[p.page - 1] = p; });
          S.backend = { pages };
          setPill("ok", "Backend: online · true text editing");
          return true;
        }

        testBackendBtn.addEventListener("click", async () => {
          if (await pingBackend() && S.file && !S.backend) {
            try { await inspectOnBackend(); await renderOverlay(); say("Backend connected. Tap text to edit."); }
            catch (e) { setPill("bad", "Backend: inspect failed"); say(String(e.message || e)); }
          }
        });
        backendUrlInput.addEventListener("change", backendBase);

        /* --------------------------------------------------------- UNDO / REDO */
        function snapshot() {
          return JSON.stringify({ pages: S.pages, edits: S.edits, imgEdits: S.imgEdits, cur: S.cur });
        }
        function pushUndo() { S.undo.push(snapshot()); if (S.undo.length > 60) S.undo.shift(); }
        async function undo() {
          await finishEditing();
          const s = S.undo.pop();
          if (!s) { say("Nothing left to undo."); return; }
          const d = JSON.parse(s);
          S.pages = d.pages; S.edits = d.edits; S.imgEdits = d.imgEdits; S.cur = clamp(d.cur, 0, S.pages.length - 1);
          S.selected = null; S.selectedImg = null;
          updateButtons();
          await renderPage();
          say("Undid last change.");
        }

        /* ------------------------------------------------------- LOAD A FILE */
        openPdfBtn.addEventListener("click", () => { pdfInput.value = ""; pdfInput.click(); });

        pdfInput.addEventListener("change", async () => {
          const f = pdfInput.files && pdfInput.files[0];
          if (!f) return;
          try {
            await libsReady();
            say("Loading PDF...");
            S.file = f; S.name = f.name || "document.pdf";
            S.bytes = await f.arrayBuffer();
            S.pdf = await pdfjsLib.getDocument({ data: S.bytes.slice(0) }).promise;
            S.pages = Array.from({ length: S.pdf.numPages }, (_, i) => ({ id: uid("p"), src: i, rot: 0, w: 0, h: 0, items: [] }));
            S.cur = 0; S.edits = {}; S.imgEdits = {}; S.undo = []; S.selected = null; S.selectedImg = null;
            S.backend = null; S.browserSegs = {}; S.baseDims = {};
            fileTitleEl.textContent = S.name;
            fileSubEl.textContent = S.pages.length + " page(s)";
            sheet.style.display = "block";
            updateButtons();
            await renderPage();
            say("Loaded. Tap any text to edit it.");

            if (backendBase()) {
              try {
                await inspectOnBackend();
                if (!Object.keys(S.edits).length) { await renderOverlay(); say("Loaded with the backend: edits replace the real PDF text."); }
              } catch (e) {
                setPill("bad", "Backend: inspect failed");
                say("Backend unavailable, using browser-only editing (" + (e.message || e) + ").");
              }
            } else {
              setPill("warn", "Backend: not set (browser-only mode)");
            }
          } catch (err) {
            say("Error loading PDF: " + (err.message || err));
          }
        });

        /* ------------------------------------------------------------ BUTTONS */
        function updateButtons() {
          const ready = S.pages.length > 0;
          prevBtn.disabled = !ready || S.cur <= 0;
          nextBtn.disabled = !ready || S.cur >= S.pages.length - 1;
          rotateBtn.disabled = dupBtn.disabled = insertBtn.disabled = clearEditsBtn.disabled = applyBtn.disabled = !ready;
          delBtn.disabled = !ready || S.pages.length <= 1;
          pageIndicatorEl.textContent = ready ? "Page " + (S.cur + 1) + " / " + S.pages.length : "Page 0 / 0";
          const n = Object.keys(S.edits).length + Object.keys(S.imgEdits).length;
          applyBtn.textContent = n ? "Apply changes (" + n + ") >" : "Apply changes >";
        }

        /* --------------------------------------------------- GEOMETRY HELPERS */
        function baseDimsOf(pg) {
          if (pg.src === null) return { W: pg.w, H: pg.h };
          return S.baseDims[pg.src] || { W: 595.28, H: 841.89 };
        }
        // container px  <->  base points (taking the user's page rotation into account)
        function contToBase(cx, cy) {
          const pg = curPage(); const { W, H } = baseDimsOf(pg); const s = S.scale;
          const Ws = W * s, Hs = H * s;
          let bx, by;
          switch (pg.rot) {
            case 90: bx = cy; by = Hs - cx; break;
            case 180: bx = Ws - cx; by = Hs - cy; break;
            case 270: bx = Ws - cy; by = cx; break;
            default: bx = cx; by = cy;
          }
          return { x: bx / s, y: by / s };
        }
        function deltaToBase(dx, dy) {
          const s = S.scale; let bx, by;
          switch (curPage().rot) {
            case 90: bx = dy; by = -dx; break;
            case 180: bx = -dx; by = -dy; break;
            case 270: bx = -dy; by = dx; break;
            default: bx = dx; by = dy;
          }
          return { x: bx / s, y: by / s };
        }
        function evToPt(e) {
          const r = overlay.getBoundingClientRect();
          return contToBase(e.clientX - r.left, e.clientY - r.top);
        }

        /* Sample the page background around a box (points) from the rendered canvas. */
        function sampleBg(x, y, w, h) {
          try {
            if (curPage().rot !== 0) return "#ffffff";
            const ctx = canvas.getContext("2d", { willReadFrequently: true });
            const k = S.scale * S.dpr, off = 2 * S.dpr;
            const X0 = x * k - off, Y0 = y * k - off, X1 = (x + w) * k + off, Y1 = (y + h) * k + off;
            const pts = [];
            for (let i = 0; i < 5; i++) {
              const fx = X0 + ((X1 - X0) * (i + 0.5)) / 5, fy = Y0 + ((Y1 - Y0) * (i + 0.5)) / 5;
              pts.push([fx, Y0], [fx, Y1], [X0, fy], [X1, fy]);
            }
            const rs = [], gs = [], bs = [];
            for (const [px, py] of pts) {
              const ix = Math.floor(px), iy = Math.floor(py);
              if (ix < 0 || iy < 0 || ix >= canvas.width || iy >= canvas.height) continue;
              const d = ctx.getImageData(ix, iy, 1, 1).data;
              rs.push(d[0]); gs.push(d[1]); bs.push(d[2]);
            }
            if (!rs.length) return "#ffffff";
            const med = (a) => a.sort((p, q) => p - q)[Math.floor(a.length / 2)];
            return rgbToHex(med(rs), med(gs), med(bs));
          } catch (_) { return "#ffffff"; }
        }

        /* ------------------------------------------------------ PAGE RENDERING */
        async function renderPage() {
          if (!S.pages.length) return;
          await finishEditing();
          const seq = ++S.renderSeq;
          if (S.renderTask) { try { S.renderTask.cancel(); } catch (_) {} S.renderTask = null; }
          const pg = curPage();
          updateButtons();

          let W, H, intrinsic = 0, page = null;
          if (pg.src === null) { W = pg.w; H = pg.h; }
          else {
            page = await S.pdf.getPage(pg.src + 1);
            const vp1 = page.getViewport({ scale: 1 });
            W = vp1.width; H = vp1.height; intrinsic = page.rotate || 0;
            S.baseDims[pg.src] = { W, H };
          }
          if (seq !== S.renderSeq) return;

          const swap = pg.rot === 90 || pg.rot === 270;
          const availW = Math.max(240, stage.clientWidth - 76);
          const fit = clamp(availW / (swap ? H : W), 0.35, 2.2);
          S.scale = fit * S.zoom;
          S.dpr = Math.min(window.devicePixelRatio || 1, 2);
          const cssW = Math.round((swap ? H : W) * S.scale), cssH = Math.round((swap ? W : H) * S.scale);

          canvas.width = Math.max(1, Math.round(cssW * S.dpr));
          canvas.height = Math.max(1, Math.round(cssH * S.dpr));
          canvas.style.width = cssW + "px"; canvas.style.height = cssH + "px";
          overlay.style.width = cssW + "px"; overlay.style.height = cssH + "px";
          sheet.style.width = cssW + "px"; sheet.style.height = cssH + "px";

          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
          if (page) {
            const vp = page.getViewport({ scale: S.scale * S.dpr, rotation: (intrinsic + pg.rot) % 360 });
            const task = page.render({ canvasContext: ctx, canvas, viewport: vp });
            S.renderTask = task;
            try { await task.promise; } catch (e) { if (e && e.name === "RenderingCancelledException") return; throw e; }
            S.renderTask = null;
            if (seq !== S.renderSeq) return;
            if (!S.browserSegs[pg.src]) S.browserSegs[pg.src] = await extractBrowserSegs(page, pg.src);
            if (seq !== S.renderSeq) return;
          }
          await renderOverlay();
        }

        /* Fallback text segments straight from pdf.js (no backend needed). */
        async function extractBrowserSegs(page, src) {
          const out = [];
          try {
            const vp = page.getViewport({ scale: 1 });
            const tc = await page.getTextContent();
            let prev = null;
            tc.items.forEach((it) => {
              if (!it.str || !it.transform) return;
              const t = pdfjsLib.Util.transform(vp.transform, it.transform);
              const size = Math.hypot(t[2], t[3]);
              if (!it.str.trim()) { if (prev) prev.pendingSpace = true; return; }
              if (size < 2 || Math.abs(t[1]) > 0.02 * size) { prev = null; return; } // rotated text
              const x = t[4], base = t[5], w = it.width || 0;
              let fo = null;
              try { if (page.commonObjs.has(it.fontName)) fo = page.commonObjs.get(it.fontName); } catch (_) {}
              const fname = (fo && (fo.name || fo.fallbackName)) || "";
              const low = fname.toLowerCase();
              const family = (fo && fo.isMonospace) || /courier|mono|consolas/.test(low) ? "mono"
                : (fo && fo.isSerifFont) || /times|serif|georgia|garamond|cambria|palatino/.test(low) ? "serif" : "sans";
              const bold = !!(fo && (fo.bold || fo.black)) || /bold|black|heavy/.test(low);
              const italic = !!(fo && fo.italic) || /italic|oblique/.test(low);
              if (prev && prev.fontName === it.fontName && Math.abs(prev.origin[1] - base) < 0.6 &&
                  Math.abs(prev.size - size) < 0.3) {
                const gap = x - prev.bbox[2];
                if (gap > -1 && gap < size * 0.35) {
                  if ((gap > size * 0.12 || prev.pendingSpace) && !/\s$/.test(prev.text) && !/^\s/.test(it.str)) prev.text += " ";
                  prev.text += it.str; prev.bbox[2] = x + w; prev.pendingSpace = false;
                  return;
                }
              }
              const seg = {
                id: "p" + src + "_" + out.length, text: it.str, fontName: it.fontName,
                bbox: [x, base - size * 0.92, x + w, base + size * 0.25], origin: [x, base],
                size: Math.round(size * 100) / 100, font: fname, family, is_bold: bold, is_italic: italic,
                color: 0, mode: "browser",
              };
              out.push(seg); prev = seg;
            });
          } catch (_) {}
          return out;
        }

        /* Segments to show for the current page, in DISPLAY points. */
        function segmentsForPage(pg) {
          if (pg.src === null) return [];
          const { W, H } = baseDimsOf(pg);
          const bp = S.backend && S.backend.pages[pg.src];
          if (bp && bp.segments) {
            const kx = bp.width ? W / bp.width : 1, ky = bp.height ? H / bp.height : 1;
            return bp.segments.map((s) => ({ seg: s, mode: "backend", v: [s.bbox[0] * kx, s.bbox[1] * ky, s.bbox[2] * kx, s.bbox[3] * ky] }));
          }
          return (S.browserSegs[pg.src] || []).map((s) => ({ seg: s, mode: "browser", v: s.bbox.slice() }));
        }
        function imagesForPage(pg) {
          const bp = pg.src !== null && S.backend && S.backend.pages[pg.src];
          if (!bp || !bp.images) return [];
          const { W, H } = baseDimsOf(pg);
          const kx = bp.width ? W / bp.width : 1, ky = bp.height ? H / bp.height : 1;
          return bp.images.map((im, idx) => ({ im, idx, v: [im.bbox[0] * kx, im.bbox[1] * ky, im.bbox[2] * kx, im.bbox[3] * ky] }));
        }

        /* ------------------------------------------------------------ OVERLAY */
        let itemsLayer = null;
        const px = (pt) => pt * S.scale + "px";

        function segBaseStyle(seg) {
          return { family: seg.family || "sans", bold: !!seg.is_bold, italic: !!seg.is_italic, size: Number(seg.size) || 12, color: intToHex(seg.color) };
        }

        function paintSegText(host, text, st, v) {
          const f = fontStack(st.family, st.bold, st.italic);
          host.style.fontFamily = f.fontFamily; host.style.fontWeight = f.fontWeight; host.style.fontStyle = f.fontStyle;
          host.style.fontSize = st.size * S.scale + "px"; host.style.color = st.color;
          host.style.lineHeight = (v[3] - v[1]) * S.scale + "px";
          host.textContent = text;
        }

        async function renderOverlay() {
          const pg = curPage();
          if (!pg) return;
          overlay.innerHTML = "";
          itemsLayer = document.createElement("div");
          itemsLayer.className = "items-layer";
          const { W, H } = baseDimsOf(pg);
          const Ws = W * S.scale, Hs = H * S.scale;
          itemsLayer.style.width = Ws + "px"; itemsLayer.style.height = Hs + "px";
          itemsLayer.style.transform =
            pg.rot === 90 ? "translate(" + Hs + "px,0) rotate(90deg)"
            : pg.rot === 180 ? "translate(" + Ws + "px," + Hs + "px) rotate(180deg)"
            : pg.rot === 270 ? "translate(0," + Ws + "px) rotate(270deg)" : "none";
          overlay.appendChild(itemsLayer);
          overlay.classList.toggle("show-seg", showSegToggle.checked);
          itemsLayer.classList.toggle("show-seg", showSegToggle.checked);
          const drawing = ["annotate", "whiteout", "shape", "link"].includes(S.tool);
          overlay.classList.toggle("tool-draw", drawing);
          overlay.classList.toggle("tool-place", !drawing && !["select", "text"].includes(S.tool));

          const editable = S.tool === "select" || S.tool === "text";

          // 1. native images (backend mode only)
          if (editable) imagesForPage(pg).forEach((r) => addNativeImage(pg, r));
          // image edit ghosts are drawn even when not editable
          imagesForPage(pg).forEach((r) => addImageGhost(pg, r));

          // 2. text segments
          segmentsForPage(pg).forEach((r) => {
            const edit = S.edits[r.seg.id];
            if (!edit && !editable) return;
            addSegment(pg, r, edit, editable);
          });

          // 3. added items
          pg.items.forEach((it) => itemsLayer.appendChild(buildItemEl(it)));
        }

        function addSegment(pg, r, edit, editable) {
          const [x0, y0, x1, y1] = r.v;
          const box = document.createElement("div");
          box.className = "seg" + (edit ? " edited" : "");
          box.style.left = px(x0); box.style.top = px(y0);
          box.style.width = Math.max(10, (x1 - x0) * S.scale) + "px"; box.style.height = Math.max(8, (y1 - y0) * S.scale) + "px";
          if (!editable) box.style.pointerEvents = "none";
          if (edit) {
            box.style.background = edit.bg || "#ffffff";
            const t = document.createElement("span");
            t.className = "seg-text";
            t.style.background = edit.bg || "#ffffff";
            paintSegText(t, edit.text, { family: edit.family, bold: edit.bold, italic: edit.italic, size: edit.size, color: edit.color }, r.v);
            box.appendChild(t);
            const u = document.createElement("button");
            u.type = "button"; u.className = "seg-undo"; u.title = "Restore original text"; u.textContent = "↺";
            u.addEventListener("pointerdown", (e) => e.stopPropagation());
            u.addEventListener("click", (e) => { e.stopPropagation(); pushUndo(); delete S.edits[r.seg.id]; updateButtons(); renderOverlay(); });
            box.appendChild(u);
          }
          box.addEventListener("click", (e) => {
            if (!editable || multi || performance.now() < multiUntil) return;
            e.stopPropagation();
            openSegEditor(pg, r);
          });
          itemsLayer.appendChild(box);
        }

        /* ----------------------------------------------------- INLINE EDITOR */
        function readControls() {
          const w = toolFontWeight.value || "regular";
          return { family: toolFontFamily.value || "sans", bold: w.includes("bold"), italic: w.includes("italic"), size: Number(toolFontSize.value) || 12, color: toolColor.value || "#000000" };
        }
        function writeControls(st) {
          toolFontFamily.value = st.family; toolFontWeight.value = weightName(st.bold, st.italic);
          toolFontSize.value = String(Math.round(st.size * 10) / 10); toolColor.value = st.color;
        }

        /* opts: {x,y,w,h,text,style,bg,multiline,onCommit(text,style),onCancel?} all positions in points */
        function openEditor(opts) {
          finishEditingSync();
          const wrap = document.createElement("div");
          wrap.className = "seg-editor-wrap";
          wrap.style.left = px(opts.x); wrap.style.top = px(opts.y);
          const ed = document.createElement("div");
          ed.className = "seg-editor";
          ed.contentEditable = "true";
          ed.spellcheck = false;
          ed.style.minWidth = Math.max(40, opts.w * S.scale) + "px";
          ed.style.minHeight = Math.max(10, opts.h * S.scale) + "px";
          ed.style.background = opts.bg || "#ffffff";
          const bar = document.createElement("div");
          bar.className = "seg-editor-actions";
          const ok = document.createElement("button"); ok.type = "button"; ok.className = "ok"; ok.textContent = "✓ Done";
          const no = document.createElement("button"); no.type = "button"; no.textContent = "✕";
          bar.append(ok, no); wrap.append(bar, ed);
          itemsLayer.appendChild(wrap);

          const api = { el: ed, wrap, style: Object.assign({}, opts.style), done: false };
          const vbox = [0, opts.y, 0, opts.y + opts.h];
          function paint() {
            const f = fontStack(api.style.family, api.style.bold, api.style.italic);
            ed.style.fontFamily = f.fontFamily; ed.style.fontWeight = f.fontWeight; ed.style.fontStyle = f.fontStyle;
            ed.style.fontSize = api.style.size * S.scale + "px"; ed.style.color = api.style.color;
            ed.style.lineHeight = opts.multiline ? "1.2" : Math.max(opts.h, api.style.size * 1.15) * S.scale + "px";
          }
          api.setStyle = (patch) => { Object.assign(api.style, patch); paint(); };
          api.text = () => {
            let t = ed.innerText.replace(/\u00a0/g, " ").replace(/\r/g, "");
            if (!opts.multiline) t = t.replace(/\n+/g, " ");
            else t = t.replace(/\n+$/g, "");
            return t;
          };
          api.commit = () => {
            if (api.done) return; api.done = true;
            const t = api.text(); wrap.remove(); S.editor = null;
            opts.onCommit(t, Object.assign({}, api.style));
          };
          api.cancel = () => {
            if (api.done) return; api.done = true;
            wrap.remove(); S.editor = null;
            if (opts.onCancel) opts.onCancel();
          };
          paint();
          ed.textContent = opts.text || "";
          ok.addEventListener("pointerdown", (e) => e.stopPropagation());
          no.addEventListener("pointerdown", (e) => e.stopPropagation());
          ok.addEventListener("click", (e) => { e.stopPropagation(); api.commit(); });
          no.addEventListener("click", (e) => { e.stopPropagation(); api.cancel(); });
          wrap.addEventListener("pointerdown", (e) => e.stopPropagation());
          wrap.addEventListener("click", (e) => e.stopPropagation());
          ed.addEventListener("paste", (e) => {
            e.preventDefault();
            const t = (e.clipboardData || window.clipboardData).getData("text");
            document.execCommand("insertText", false, opts.multiline ? t : t.replace(/\s*\n\s*/g, " "));
          });
          ed.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Escape") { e.preventDefault(); api.cancel(); }
            else if (e.key === "Enter" && (!opts.multiline || e.ctrlKey || e.metaKey)) { e.preventDefault(); api.commit(); }
          });
          S.editor = api;
          writeControls(api.style);
          setTimeout(() => {
            ed.focus({ preventScroll: true });
            const rng = document.createRange(); rng.selectNodeContents(ed);
            const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(rng);
          }, 20);
          return api;
        }

        function finishEditingSync() { if (S.editor) S.editor.commit(); }
        async function finishEditing() { finishEditingSync(); }

        function openSegEditor(pg, r) {
          const seg = r.seg;
          const base = segBaseStyle(seg);
          const ed = S.edits[seg.id];
          const st = ed ? { family: ed.family, bold: ed.bold, italic: ed.italic, size: ed.size, color: ed.color } : base;
          const [x0, y0, x1, y1] = r.v;
          const bg = ed ? ed.bg : sampleBg(x0, y0, x1 - x0, y1 - y0);
          openEditor({
            x: x0, y: y0, w: x1 - x0, h: y1 - y0, text: ed ? ed.text : seg.text, style: st, bg, multiline: false,
            onCommit: (text, style) => {
              const fontChanged = style.family !== base.family || style.bold !== base.bold || style.italic !== base.italic;
              const changed = text !== seg.text || fontChanged || Math.abs(style.size - base.size) > 0.01 || style.color !== base.color;
              if (!changed && !ed) { renderOverlay(); return; }
              pushUndo();
              if (!changed) delete S.edits[seg.id];
              else S.edits[seg.id] = {
                id: seg.id, src: pg.src, mode: r.mode, text, family: style.family, bold: style.bold, italic: style.italic,
                size: style.size, color: style.color, bg, fontChanged,
                bbox: seg.bbox, origin: seg.origin, orig_text: seg.text, font: seg.font || "",
                view: r.v, view_origin: [seg.origin[0] + (r.v[0] - seg.bbox[0]), seg.origin[1] + (r.v[1] - seg.bbox[1])],
              };
              updateButtons();
              renderOverlay();
              say(Object.keys(S.edits).length + " text edit(s) queued. Tap Apply changes to save.");
            },
            onCancel: () => renderOverlay(),
          });
        }

        // style controls act on whatever is being edited / selected
        function onStyleControl() {
          const st = readControls();
          if (S.editor) { S.editor.setStyle(st); return; }
          const it = selectedItem();
          if (it && it.type === "text") {
            pushUndo(); Object.assign(it, { family: st.family, bold: st.bold, italic: st.italic, size: st.size, color: st.color }); renderOverlay();
          } else if (it && (it.type === "shape")) { pushUndo(); it.color = st.color; renderOverlay(); }
        }
        [toolFontFamily, toolFontWeight, toolFontSize, toolColor].forEach((c) => { c.addEventListener("input", onStyleControl); c.addEventListener("change", onStyleControl); });
        showSegToggle.addEventListener("change", () => renderOverlay());

        /* ------------------------------------------------------- NATIVE IMAGES */
        function imgKey(pg, r) { return pg.src + ":" + r.im.xref + ":" + r.idx; }

        function addNativeImage(pg, r) {
          const key = imgKey(pg, r);
          const edit = S.imgEdits[key];
          if (edit && edit.action === "remove") return;
          const v = edit && edit.newView ? edit.newView : r.v;
          const box = document.createElement("div");
          box.className = "nimg" + (S.selectedImg === key ? " selected" : "");
          box.style.left = px(v[0]); box.style.top = px(v[1]); box.style.width = px(v[2] - v[0]); box.style.height = px(v[3] - v[1]);
          const bar = document.createElement("div"); bar.className = "nimg-bar";
          const b1 = document.createElement("button"); b1.type = "button"; b1.textContent = "Change";
          const b2 = document.createElement("button"); b2.type = "button"; b2.className = "danger"; b2.textContent = "Remove";
          [b1, b2].forEach((b) => b.addEventListener("pointerdown", (e) => e.stopPropagation()));
          b1.addEventListener("click", (e) => { e.stopPropagation(); S.replaceTarget = { pg, r, key }; replaceImgInput.value = ""; replaceImgInput.click(); });
          b2.addEventListener("click", (e) => {
            e.stopPropagation(); pushUndo();
            S.imgEdits[key] = { src: pg.src, xref: r.im.xref, bbox: r.im.bbox, view: r.v, action: "remove", bg: sampleBg(r.v[0], r.v[1], r.v[2] - r.v[0], r.v[3] - r.v[1]) };
            S.selectedImg = null; updateButtons(); renderOverlay(); say("Image will be removed.");
          });
          bar.append(b1, b2); box.appendChild(bar);
          box.addEventListener("pointerdown", (e) => {
            if (e.target.closest(".nimg-bar")) return;
            e.stopPropagation();
            S.selectedImg = key; S.selected = null;
            [...itemsLayer.querySelectorAll(".nimg.selected")].forEach((n) => n.classList.remove("selected"));
            box.classList.add("selected");
            const start = { x: e.clientX, y: e.clientY }; const o = v.slice(); let moved = false;
            box.setPointerCapture(e.pointerId);
            const mv = (ev) => {
              const d = deltaToBase(ev.clientX - start.x, ev.clientY - start.y);
              if (Math.abs(ev.clientX - start.x) + Math.abs(ev.clientY - start.y) > 4) moved = true;
              box.style.left = px(o[0] + d.x); box.style.top = px(o[1] + d.y);
              box._d = d;
            };
            const up = () => {
              box.removeEventListener("pointermove", mv); box.removeEventListener("pointerup", up);
              if (!moved || !box._d) return;
              pushUndo();
              const prev = S.imgEdits[key];
              S.imgEdits[key] = Object.assign({}, prev || {}, {
                src: pg.src, xref: r.im.xref, bbox: r.im.bbox, view: r.v,
                action: prev && prev.action === "replace" ? "replace" : "move",
                newView: [o[0] + box._d.x, o[1] + box._d.y, o[2] + box._d.x, o[3] + box._d.y],
                bg: (prev && prev.bg) || sampleBg(r.v[0], r.v[1], r.v[2] - r.v[0], r.v[3] - r.v[1]),
                crop: (prev && prev.crop) || cropCanvas(r.v),
              });
              updateButtons(); renderOverlay(); say("Image moved. Tap Apply changes to save.");
            };
            box.addEventListener("pointermove", mv); box.addEventListener("pointerup", up);
          });
          itemsLayer.appendChild(box);
        }

        function cropCanvas(v) {
          try {
            if (curPage().rot !== 0) return null;
            const k = S.scale * S.dpr; const c = document.createElement("canvas");
            c.width = Math.max(1, Math.round((v[2] - v[0]) * k)); c.height = Math.max(1, Math.round((v[3] - v[1]) * k));
            c.getContext("2d").drawImage(canvas, v[0] * k, v[1] * k, c.width, c.height, 0, 0, c.width, c.height);
            return c.toDataURL("image/png");
          } catch (_) { return null; }
        }

        function addImageGhost(pg, r) {
          const edit = S.imgEdits[imgKey(pg, r)];
          if (!edit) return;
          const cover = document.createElement("div");
          cover.className = "nimg-ghost";
          cover.style.left = px(r.v[0]); cover.style.top = px(r.v[1]); cover.style.width = px(r.v[2] - r.v[0]); cover.style.height = px(r.v[3] - r.v[1]);
          cover.style.background = edit.bg || "#ffffff";
          itemsLayer.appendChild(cover);
          if (edit.action === "remove") return;
          const nv = edit.newView || r.v;
          const src = edit.action === "replace" ? (S.assets[edit.assetId] || {}).src : edit.crop;
          if (!src) return;
          const im = document.createElement("img");
          im.className = "nimg-ghost"; im.src = src;
          im.style.left = px(nv[0]); im.style.top = px(nv[1]); im.style.width = px(nv[2] - nv[0]); im.style.height = px(nv[3] - nv[1]);
          itemsLayer.appendChild(im);
        }

        replaceImgInput.addEventListener("change", async () => {
          const f = replaceImgInput.files && replaceImgInput.files[0];
          const t = S.replaceTarget;
          if (!f || !t) return;
          const aid = await readImageAsset(f);
          pushUndo();
          const prev = S.imgEdits[t.key] || {};
          S.imgEdits[t.key] = Object.assign({}, prev, {
            src: t.pg.src, xref: t.r.im.xref, bbox: t.r.im.bbox, view: t.r.v, action: "replace", assetId: aid,
            bg: prev.bg || sampleBg(t.r.v[0], t.r.v[1], t.r.v[2] - t.r.v[0], t.r.v[3] - t.r.v[1]),
          });
          S.replaceTarget = null; updateButtons(); renderOverlay(); say("Image replaced with '" + f.name + "'.");
        });

        /* --------------------------------------------------------- ADDED ITEMS */
        function selectedItem() { return curPage() && curPage().items.find((i) => i.id === S.selected); }
        const RESIZABLE = ["image", "sign", "shape", "whiteout", "link", "form"];

        function buildItemEl(it) {
          const el = document.createElement("div");
          el.className = "doc-item" + (it.id === S.selected ? " selected" : "");
          el.dataset.id = it.id;
          el.style.left = px(it.x); el.style.top = px(it.y);

          if (it.type === "text") {
            const f = fontStack(it.family, it.bold, it.italic);
            el.style.fontFamily = f.fontFamily; el.style.fontWeight = f.fontWeight; el.style.fontStyle = f.fontStyle;
            el.style.fontSize = it.size * S.scale + "px"; el.style.color = it.color;
            el.style.lineHeight = "1.2"; el.style.whiteSpace = "pre"; el.style.cursor = "move";
            el.textContent = it.text;
          } else {
            el.style.width = px(it.w); el.style.height = px(it.h); el.style.cursor = "move";
            if (it.type === "image" || it.type === "sign") {
              const im = document.createElement("img");
              im.src = (S.assets[it.asset] || {}).src || ""; im.draggable = false;
              im.style.cssText = "width:100%;height:100%;display:block;pointer-events:none;";
              el.appendChild(im);
            } else if (it.type === "shape") {
              if (it.shape === "line") {
                el.innerHTML = '<svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none" style="overflow:visible;pointer-events:none"><line x1="0" y1="' +
                  (it.dir === "up" ? 100 : 0) + '" x2="100" y2="' + (it.dir === "up" ? 0 : 100) + '" stroke="' + it.color + '" stroke-width="' + (2.5 * S.scale) + '" vector-effect="non-scaling-stroke"/></svg>';
              } else {
                el.style.border = 2.5 * S.scale + "px solid " + it.color;
                if (it.shape === "circle") el.style.borderRadius = "50%";
              }
            } else if (it.type === "whiteout") {
              el.style.background = it.color || "#ffffff";
            } else if (it.type === "link") {
              el.style.border = "1.5px dashed #2563eb"; el.style.background = "rgba(37,99,235,.10)";
              el.style.fontSize = "11px"; el.style.color = "#1d4ed8"; el.style.overflow = "hidden"; el.style.padding = "1px 4px";
              el.textContent = "🔗 " + it.url;
            } else if (it.type === "form") {
              el.style.border = "1.5px solid #475569"; el.style.background = "#ffffff"; el.style.fontSize = "12px"; el.style.padding = "1px 4px"; el.style.overflow = "hidden";
              el.textContent = it.formType === "checkbox" ? "☐" : it.value || "";
              if (it.formType === "checkbox") { el.style.textAlign = "center"; el.style.lineHeight = px(it.h); }
            } else if (it.type === "stroke") {
              el.innerHTML = '<svg width="100%" height="100%" viewBox="0 0 ' + it.w + " " + it.h + '" preserveAspectRatio="none" style="overflow:visible;pointer-events:none"><polyline fill="none" stroke="' + it.color +
                '" stroke-width="' + (it.width * S.scale) + '" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" points="' +
                it.pts.map((p) => p[0] + "," + p[1]).join(" ") + '"/></svg>';
            }
          }

          const del = document.createElement("button");
          del.type = "button"; del.className = "doc-item-delete"; del.textContent = "×";
          del.addEventListener("pointerdown", (e) => e.stopPropagation());
          del.addEventListener("click", (e) => { e.stopPropagation(); removeItem(it.id); });
          el.appendChild(del);

          let handle = null;
          if (RESIZABLE.includes(it.type)) {
            handle = document.createElement("div"); handle.className = "resize-handle"; el.appendChild(handle);
            handle.addEventListener("pointerdown", (e) => startResize(e, it, el, handle));
          }

          el.addEventListener("pointerdown", (e) => {
            if (e.target === del || e.target === handle) return;
            if (S.tool !== "select" && S.tool !== it.type && !(S.tool === "text" && it.type === "text")) return;
            e.stopPropagation();
            finishEditingSync();
            const wasSelected = S.selected === it.id;
            S.selected = it.id; S.selectedImg = null;
            itemsLayer.querySelectorAll(".doc-item.selected").forEach((n) => n.classList.remove("selected"));
            el.classList.add("selected");
            if (it.type === "text") writeControls({ family: it.family, bold: it.bold, italic: it.italic, size: it.size, color: it.color });
            const start = { x: e.clientX, y: e.clientY }; const o = { x: it.x, y: it.y }; let moved = false, pushed = false;
            el.setPointerCapture(e.pointerId);
            const mv = (ev) => {
              const dist = Math.abs(ev.clientX - start.x) + Math.abs(ev.clientY - start.y);
              if (dist > 4) moved = true;
              if (!moved) return;
              if (!pushed) { pushUndo(); pushed = true; }
              const d = deltaToBase(ev.clientX - start.x, ev.clientY - start.y);
              it.x = o.x + d.x; it.y = o.y + d.y;
              el.style.left = px(it.x); el.style.top = px(it.y);
            };
            const up = () => {
              el.removeEventListener("pointermove", mv); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up);
              if (!moved && wasSelected && it.type === "text") editTextItem(it);
            };
            el.addEventListener("pointermove", mv); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
          });
          el.addEventListener("dblclick", (e) => { if (it.type === "text") { e.stopPropagation(); editTextItem(it); } });
          return el;
        }

        function startResize(e, it, el, handle) {
          e.stopPropagation(); e.preventDefault();
          finishEditingSync();
          const start = { x: e.clientX, y: e.clientY }; const o = { w: it.w, h: it.h };
          const keep = it.type === "image" || it.type === "sign"; const ratio = o.w / Math.max(1, o.h);
          pushUndo();
          handle.setPointerCapture(e.pointerId);
          const mv = (ev) => {
            const d = deltaToBase(ev.clientX - start.x, ev.clientY - start.y);
            let w = Math.max(6, o.w + d.x), h = Math.max(6, o.h + d.y);
            if (keep) h = w / ratio;
            it.w = w; it.h = h; el.style.width = px(w); el.style.height = px(h);
          };
          const up = () => { handle.removeEventListener("pointermove", mv); handle.removeEventListener("pointerup", up); renderOverlay(); };
          handle.addEventListener("pointermove", mv); handle.addEventListener("pointerup", up);
        }

        function removeItem(id) {
          pushUndo();
          const pg = curPage(); pg.items = pg.items.filter((i) => i.id !== id);
          if (S.selected === id) S.selected = null;
          renderOverlay();
        }

        function editTextItem(it) {
          openEditor({
            x: it.x, y: it.y, w: Math.max(40, it.size * 4), h: it.size * 1.2, text: it.text,
            style: { family: it.family, bold: it.bold, italic: it.italic, size: it.size, color: it.color }, bg: "rgba(255,255,255,.85)", multiline: true,
            onCommit: (text, st) => {
              pushUndo();
              if (!text.trim()) { curPage().items = curPage().items.filter((i) => i.id !== it.id); }
              else Object.assign(it, { text, family: st.family, bold: st.bold, italic: st.italic, size: st.size, color: st.color });
              renderOverlay();
            },
            onCancel: () => renderOverlay(),
          });
          // hide the item itself while editing
          const el = itemsLayer.querySelector('[data-id="' + it.id + '"]'); if (el) el.style.visibility = "hidden";
        }

        function addItem(it) {
          pushUndo();
          curPage().items.push(it);
          S.selected = it.id; S.selectedImg = null;
          renderOverlay();
        }

        /* image assets */
        function readImageAsset(file) {
          return new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onerror = () => reject(new Error("Could not read the image."));
            r.onload = () => {
              const img = new Image();
              img.onerror = () => reject(new Error("Unsupported image format."));
              img.onload = () => {
                let src = r.result, mime = file.type;
                if (mime !== "image/png" && mime !== "image/jpeg") { // webp / gif / etc -> png
                  const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
                  c.getContext("2d").drawImage(img, 0, 0); src = c.toDataURL("image/png"); mime = "image/png";
                }
                const id = uid("a"); S.assets[id] = { src, mime, w: img.naturalWidth, h: img.naturalHeight };
                resolve(id);
              };
              img.src = r.result;
            };
            r.readAsDataURL(file);
          });
        }

        imgInput.addEventListener("change", async () => {
          const f = imgInput.files && imgInput.files[0];
          if (!f) return;
          try { S.pendingImage = await readImageAsset(f); say("Image '" + f.name + "' ready. Tap the page where it should go."); }
          catch (e) { say(String(e.message || e)); }
        });

        function placeAsset(type, aid, p, width) {
          const a = S.assets[aid]; const w = width, h = width * (a.h / Math.max(1, a.w));
          addItem({ id: uid("it"), type, x: p.x - w / 2, y: p.y - h / 2, w, h, asset: aid });
        }

        /* ----------------------------------------- POINTER: blank-page actions */
        function isBlank(e) { return e.target === overlay || e.target === itemsLayer; }

        /* Taps are decided on pointer RELEASE: one finger, short, no movement, and no second
           finger at any point. A pinch-zoom therefore never adds text / signatures / etc. */
        const ptrs = new Set();
        let multi = false, multiUntil = 0, tap = null;

        overlay.addEventListener("pointerdown", (e) => {
          ptrs.add(e.pointerId);
          if (ptrs.size > 1) { multi = true; tap = null; return; } // second finger = pinch
          multi = false;
          if (!S.pages.length || !isBlank(e)) { tap = null; return; }
          finishEditingSync();
          if (["annotate", "whiteout", "shape", "link"].includes(S.tool)) {
            const p = evToPt(e);
            if (S.tool === "annotate") startStroke(e, p); else startDragCreate(e, p, S.tool);
            tap = null; return;
          }
          tap = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), moved: false };
        });
        overlay.addEventListener("pointermove", (e) => {
          if (tap && e.pointerId === tap.id && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 10) tap.moved = true;
        });
        function endPointer(e, released) {
          ptrs.delete(e.pointerId);
          if (ptrs.size === 0 && multi) multiUntil = performance.now() + 450;
          if (!tap || e.pointerId !== tap.id) return;
          const t = tap; tap = null;
          const now = performance.now();
          if (!released || multi || t.moved || now < multiUntil || now - t.t > 700) return;
          doTap(evToPt(e));
        }
        overlay.addEventListener("pointerup", (e) => endPointer(e, true));
        overlay.addEventListener("pointercancel", (e) => endPointer(e, false));

        function doTap(p) {
          const tool = S.tool;
          if (tool === "select") { S.selected = null; S.selectedImg = null; renderOverlay(); return; }
          if (tool === "text") { newTextAt(p); return; }
          if (tool === "image") {
            if (!S.pendingImage) { imgInput.value = ""; imgInput.click(); return; }
            placeAsset("image", S.pendingImage, p, 140); return;
          }
          if (tool === "sign") {
            if (!S.signature) { sigModal.classList.add("open"); return; }
            placeAsset("sign", S.signature, p, 150); return;
          }
          if (tool === "form") {
            const type = toolFormType.value || "text";
            addItem(type === "checkbox"
              ? { id: uid("it"), type: "form", formType: "checkbox", x: p.x - 8, y: p.y - 8, w: 16, h: 16, value: "" }
              : { id: uid("it"), type: "form", formType: "text", x: p.x, y: p.y - 11, w: 150, h: 22, value: toolFormValue.value || "" });
          }
        }

        function newTextAt(p) {
          const st = readControls();
          openEditor({
            x: p.x, y: p.y - st.size * 0.6, w: 60, h: st.size * 1.2, text: "", style: st, bg: "rgba(255,255,255,.9)", multiline: true,
            onCommit: (text, style) => {
              if (!text.trim()) { renderOverlay(); return; }
              addItem({ id: uid("it"), type: "text", x: p.x, y: p.y - style.size * 0.6, text, family: style.family, bold: style.bold, italic: style.italic, size: style.size, color: style.color });
            },
            onCancel: () => renderOverlay(),
          });
          say("Type your text, then tap Done (Ctrl+Enter also works).");
        }

        function startDragCreate(e, p0, tool) {
          overlay.setPointerCapture(e.pointerId);
          const prev = document.createElement("div"); prev.className = "drag-preview"; itemsLayer.appendChild(prev);
          let p1 = p0;
          const box = () => ({ x: Math.min(p0.x, p1.x), y: Math.min(p0.y, p1.y), w: Math.abs(p1.x - p0.x), h: Math.abs(p1.y - p0.y) });
          const mv = (ev) => {
            if (multi) return;
            p1 = evToPt(ev); const b = box();
            prev.style.left = px(b.x); prev.style.top = px(b.y); prev.style.width = px(b.w); prev.style.height = px(b.h);
          };
          const up = () => {
            overlay.removeEventListener("pointermove", mv); overlay.removeEventListener("pointerup", up); overlay.removeEventListener("pointercancel", up);
            prev.remove();
            if (multi || performance.now() < multiUntil) return; // pinch, not a drawing
            let b = box(); const tiny = b.w < 6 && b.h < 6;
            const color = toolColor.value || "#0f172a";
            if (tool === "whiteout") {
              if (tiny) b = { x: p0.x - 50, y: p0.y - 9, w: 100, h: 18 };
              addItem({ id: uid("it"), type: "whiteout", x: b.x, y: b.y, w: b.w, h: b.h, color: sampleBg(b.x, b.y, b.w, b.h) });
            } else if (tool === "link") {
              if (tiny) b = { x: p0.x, y: p0.y - 9, w: 120, h: 18 };
              addItem({ id: uid("it"), type: "link", x: b.x, y: b.y, w: b.w, h: b.h, url: (toolLinkInput.value || "").trim() || "https://example.com" });
            } else {
              const shape = toolShapeType.value || "rect";
              if (tiny) b = shape === "line" ? { x: p0.x, y: p0.y, w: 110, h: 0.01 } : { x: p0.x, y: p0.y, w: 110, h: 64 };
              const dir = (p1.x - p0.x) * (p1.y - p0.y) >= 0 ? "down" : "up";
              addItem({ id: uid("it"), type: "shape", shape, x: b.x, y: b.y, w: Math.max(b.w, 0.01), h: Math.max(b.h, 0.01), dir, color });
            }
          };
          overlay.addEventListener("pointermove", mv); overlay.addEventListener("pointerup", up); overlay.addEventListener("pointercancel", up);
        }

        function startStroke(e, p0) {
          overlay.setPointerCapture(e.pointerId);
          const color = toolColor.value || "#ef4444";
          const pts = [[p0.x, p0.y]];
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("width", itemsLayer.style.width); svg.setAttribute("height", itemsLayer.style.height);
          svg.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;";
          const pl = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
          pl.setAttribute("fill", "none"); pl.setAttribute("stroke", color); pl.setAttribute("stroke-width", String(2.5 * S.scale)); pl.setAttribute("stroke-linecap", "round"); pl.setAttribute("stroke-linejoin", "round");
          svg.appendChild(pl); itemsLayer.appendChild(svg);
          const draw = () => pl.setAttribute("points", pts.map((q) => q[0] * S.scale + "," + q[1] * S.scale).join(" "));
          const mv = (ev) => { if (multi) return; const p = evToPt(ev); pts.push([p.x, p.y]); draw(); };
          const up = () => {
            overlay.removeEventListener("pointermove", mv); overlay.removeEventListener("pointerup", up); overlay.removeEventListener("pointercancel", up);
            svg.remove();
            if (multi || performance.now() < multiUntil || pts.length < 2) return;
            const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
            const minX = Math.min(...xs), minY = Math.min(...ys);
            const w = Math.max(...xs) - minX, h = Math.max(...ys) - minY;
            addItem({ id: uid("it"), type: "stroke", x: minX, y: minY, w: Math.max(w, 0.5), h: Math.max(h, 0.5), pts: pts.map((q) => [q[0] - minX, q[1] - minY]), color, width: 2.5 });
          };
          overlay.addEventListener("pointermove", mv); overlay.addEventListener("pointerup", up); overlay.addEventListener("pointercancel", up);
        }

        /* keyboard */
        document.addEventListener("keydown", (e) => {
          if (S.editor || /INPUT|SELECT|TEXTAREA/.test((e.target && e.target.tagName) || "")) return;
          if ((e.key === "Delete" || e.key === "Backspace") && S.selected) { e.preventDefault(); removeItem(S.selected); }
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
        });

        /* ----------------------------------------------------------- TOOLBAR */
        async function setTool(tool) {
          await finishEditing();
          if (tool === "undo") { await undo(); return; }
          if (tool === "find") {
            findBar.style.display = findBar.style.display === "none" ? "flex" : "none";
            if (findBar.style.display === "flex") findQueryInput.focus();
            return;
          }
          if (tool === "image" && !S.pendingImage) { imgInput.value = ""; imgInput.click(); }
          S.tool = tool;
          document.querySelectorAll(".sejda-tool-btn").forEach((b) => b.classList.toggle("active", b.dataset.tool === tool));
          optLinkWrap.style.display = tool === "link" ? "inline-flex" : "none";
          optFormWrap.style.display = tool === "form" ? "inline-flex" : "none";
          optShapeWrap.style.display = tool === "shape" ? "inline-flex" : "none";
          const labels = {
            select: "Select / Move (tap text to edit it)", text: "Text (tap existing text to edit, or empty space to add)",
            link: "Links (drag a box, or tap)", form: "Forms (tap to place)", image: "Images (tap to place)", sign: "Sign (tap to place)",
            shape: "Shapes (drag to draw)", annotate: "Annotate (draw freehand)", whiteout: "Whiteout (drag over content to hide it)",
          };
          activeToolHint.textContent = "Active: " + (labels[tool] || tool);
          const hints = {
            whiteout: "Whiteout only hides content visually. Use Edit Text to really remove text.",
          };
          hintEl.textContent = hints[tool] || "";
          if (S.pages.length) await renderOverlay();
        }
        document.querySelectorAll(".sejda-tool-btn").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.tool)));

        /* signature pad */
        const sigCtx = sigPad.getContext("2d");
        let signing = false;
        sigCtx.lineWidth = 3; sigCtx.lineCap = "round"; sigCtx.strokeStyle = "#0f172a";
        const sigPos = (e) => { const r = sigPad.getBoundingClientRect(); return { x: ((e.clientX - r.left) / r.width) * sigPad.width, y: ((e.clientY - r.top) / r.height) * sigPad.height }; };
        sigPad.addEventListener("pointerdown", (e) => { e.preventDefault(); signing = true; const p = sigPos(e); sigCtx.beginPath(); sigCtx.moveTo(p.x, p.y); });
        sigPad.addEventListener("pointermove", (e) => { if (!signing) return; e.preventDefault(); const p = sigPos(e); sigCtx.lineTo(p.x, p.y); sigCtx.stroke(); });
        window.addEventListener("pointerup", () => { signing = false; });
        $("openSignPadBtn").addEventListener("click", () => sigModal.classList.add("open"));
        $("sigClearBtn").addEventListener("click", () => sigCtx.clearRect(0, 0, sigPad.width, sigPad.height));
        $("sigCloseBtn").addEventListener("click", () => sigModal.classList.remove("open"));
        $("sigUseBtn").addEventListener("click", () => {
          const id = uid("a"); S.assets[id] = { src: sigPad.toDataURL("image/png"), mime: "image/png", w: sigPad.width, h: sigPad.height };
          S.signature = id; sigModal.classList.remove("open"); setTool("sign"); say("Signature saved. Tap the page where you want to sign.");
        });

        /* --------------------------------------------------------- PAGE TOOLS */
        async function goto(i) { await finishEditing(); S.cur = clamp(i, 0, S.pages.length - 1); S.selected = null; S.selectedImg = null; await renderPage(); }
        prevBtn.addEventListener("click", () => goto(S.cur - 1));
        nextBtn.addEventListener("click", () => goto(S.cur + 1));

        async function rotateCurrent() {
          if (!S.pages.length) return; await finishEditing(); pushUndo(); curPage().rot = (curPage().rot + 90) % 360; await renderPage();
          say("Page rotated. Tip: rotate pages last — anything you add on a rotated view turns with the page.");
        }
        rotateBtn.addEventListener("click", rotateCurrent); $("railRotate").addEventListener("click", rotateCurrent);

        async function insertBlank() {
          if (!S.pages.length) return; await finishEditing(); pushUndo();
          const { W, H } = baseDimsOf(curPage());
          S.pages.splice(S.cur + 1, 0, { id: uid("p"), src: null, rot: 0, w: W, h: H, items: [] });
          S.cur += 1; await renderPage(); say("Inserted a blank page.");
        }
        insertBtn.addEventListener("click", insertBlank); $("railInsert").addEventListener("click", insertBlank);

        dupBtn.addEventListener("click", async () => {
          if (!S.pages.length) return; await finishEditing(); pushUndo();
          const src = curPage();
          const copy = JSON.parse(JSON.stringify(src)); copy.id = uid("p"); copy.items.forEach((i) => (i.id = uid("it")));
          S.pages.splice(S.cur + 1, 0, copy); S.cur += 1; await renderPage();
          say("Page duplicated (text edits on the original text apply to both copies).");
        });

        async function deleteCurrent() {
          if (S.pages.length <= 1) return; await finishEditing(); pushUndo();
          S.pages.splice(S.cur, 1); S.cur = Math.min(S.cur, S.pages.length - 1); await renderPage(); say("Page deleted.");
        }
        delBtn.addEventListener("click", deleteCurrent); $("railDelete").addEventListener("click", deleteCurrent);

        clearEditsBtn.addEventListener("click", async () => {
          if (!S.pages.length) return; await finishEditing(); pushUndo();
          const pg = curPage(); pg.items = [];
          if (pg.src !== null) {
            Object.keys(S.edits).forEach((k) => { if (S.edits[k].src === pg.src) delete S.edits[k]; });
            Object.keys(S.imgEdits).forEach((k) => { if (S.imgEdits[k].src === pg.src) delete S.imgEdits[k]; });
          }
          updateButtons(); await renderOverlay(); say("Cleared edits on this page.");
        });

        async function applyZoom(z) { if (!S.pages.length) return; S.zoom = clamp(Number(z.toFixed(2)), 0.5, 3); await renderPage(); say("Zoom: " + Math.round(S.zoom * 100) + "%"); }
        $("railZoomIn").addEventListener("click", () => applyZoom(S.zoom + 0.2));
        $("railZoomOut").addEventListener("click", () => applyZoom(S.zoom - 0.2));

        // pinch zoom (commit when fingers lift)
        let pinch = null;
        const dist2 = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
        stage.addEventListener("touchstart", (e) => { if (e.touches.length === 2 && S.pages.length) pinch = { d: dist2(e.touches), z: S.zoom, live: S.zoom }; }, { passive: true });
        stage.addEventListener("touchmove", (e) => {
          if (pinch && e.touches.length === 2) {
            e.preventDefault();
            pinch.live = clamp(pinch.z * (dist2(e.touches) / Math.max(1, pinch.d)), 0.5, 3);
            sheet.style.transformOrigin = "top left"; sheet.style.transform = "scale(" + (pinch.live / pinch.z).toFixed(3) + ")";
          }
        }, { passive: false });
        stage.addEventListener("touchend", async (e) => {
          if (pinch && e.touches.length < 2) { const z = pinch.live; pinch = null; sheet.style.transform = ""; await applyZoom(z); }
        });

        // re-fit when the window changes width
        let rz = null;
        window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(() => { if (S.pages.length && !S.editor) renderPage(); }, 250); });

        /* -------------------------------------------------------------- FIND */
        findRunBtn.addEventListener("click", async () => {
          const q = (findQueryInput.value || "").trim().toLowerCase();
          if (!q || !S.pdf) { findResultText.textContent = "Enter a search word."; return; }
          const hits = [];
          for (let p = 1; p <= S.pdf.numPages; p++) {
            const tc = await (await S.pdf.getPage(p)).getTextContent();
            if (tc.items.map((i) => i.str).join(" ").toLowerCase().includes(q)) hits.push(p);
          }
          if (!hits.length) { findResultText.textContent = "No matches found."; return; }
          findResultText.textContent = "Found on page(s): " + hits.join(", ");
          const idx = S.pages.findIndex((pg) => pg.src === hits[0] - 1);
          if (idx >= 0) await goto(idx);
        });

        /* ================================================================
           EXPORT — one pipeline for every kind of edit
           1. real text/image edits go to the backend (if any)
           2. everything else is drawn with pdf-lib on the result
           ================================================================ */
        const WORKER_BASE14 = { sans: ["Helvetica", "HelveticaBold", "HelveticaOblique", "HelveticaBoldOblique"], serif: ["TimesRoman", "TimesRomanBold", "TimesRomanItalic", "TimesRomanBoldItalic"], mono: ["Courier", "CourierBold", "CourierOblique", "CourierBoldOblique"] };

        function makeMapper(page, PL) {
          const R = ((page.getRotation().angle % 360) + 360) % 360;
          const b = page.getCropBox(); const cw = b.width, ch = b.height;
          const pt = (dx, dy) => {
            switch (R) {
              case 90: return { x: b.x + dy, y: b.y + dx };
              case 180: return { x: b.x + cw - dx, y: b.y + dy };
              case 270: return { x: b.x + cw - dy, y: b.y + ch - dx };
              default: return { x: b.x + dx, y: b.y + ch - dy };
            }
          };
          return { R, pt, rot: PL.degrees(R) };
        }

        async function postBackendEdits(warnings) {
          const text = Object.values(S.edits).filter((e) => e.mode === "backend").map((e) => ({
            page: e.src + 1, bbox: e.bbox, origin: e.origin, orig_text: e.orig_text, new_text: e.text, size: e.size, font: e.font,
            family: e.family, is_bold: e.bold, is_italic: e.italic, color: hexToInt(e.color), style_changed: e.fontChanged,
          }));
          const images = Object.values(S.imgEdits).map((e) => {
            const o = { page: e.src + 1, xref: e.xref, bbox: e.bbox, action: e.action };
            if (e.newView) {
              const bp = S.backend.pages[e.src]; const dims = S.baseDims[e.src] || { W: bp.width, H: bp.height };
              const kx = bp.width / dims.W, ky = bp.height / dims.H;
              o.new_bbox = [e.newView[0] * kx, e.newView[1] * ky, e.newView[2] * kx, e.newView[3] * ky];
            }
            if (e.action === "replace" && e.assetId) o.image_b64 = S.assets[e.assetId].src.split(",")[1];
            return o;
          });
          if (!text.length && !images.length) return S.bytes;
          const base = backendBase();
          if (!base) throw new Error("Set your backend URL first (needed for true text edits).");
          const fd = new FormData();
          fd.append("file", S.file || new Blob([S.bytes], { type: "application/pdf" }), S.name);
          fd.append("edits_json", JSON.stringify({ text, images }));
          say("Applying " + (text.length + images.length) + " edit(s) on the backend...");
          const res = await fetchTimeout(base + "/apply-edits", { method: "POST", body: fd });
          if (!res.ok) throw new Error("backend /apply-edits failed (" + res.status + "): " + (await res.text()).slice(0, 200));
          try { JSON.parse(res.headers.get("X-Edit-Warnings") || "[]").forEach((w) => warnings.push(w)); } catch (_) {}
          return await res.arrayBuffer();
        }

        applyBtn.addEventListener("click", async () => {
          if (!S.pages.length) return;
          await finishEditing();
          applyBtn.disabled = true;
          const warnings = [];
          try {
            await libsReady();
            const PL = getPdfLib();
            const { PDFDocument, StandardFonts, rgb, degrees, PDFString } = PL;
            const work = await postBackendEdits(warnings);
            const doc = await PDFDocument.load(work, { ignoreEncryption: true });
            say("Building your PDF...");

            // ---- fonts (embedded lazily)
            const fontCache = {};
            const getFont = async (family, bold, italic) => {
              const idx = bold && italic ? 3 : bold ? 1 : italic ? 2 : 0;
              const name = (WORKER_BASE14[family] || WORKER_BASE14.sans)[idx];
              if (!fontCache[name]) fontCache[name] = await doc.embedFont(StandardFonts[name]);
              return fontCache[name];
            };
            const safeText = (font, str) => {
              let out = "", bad = new Set();
              for (const ch of String(str).replace(/\t/g, "    ")) {
                try { font.encodeText(ch); out += ch; } catch (_) { out += "?"; bad.add(ch); }
              }
              if (bad.size) warnings.push("Characters not supported by standard fonts were replaced with '?': " + [...bad].join(" ").slice(0, 30));
              return out;
            };

            // ---- page structure (delete / duplicate / insert / reorder)
            const origPages = doc.getPages();
            const usedSrc = new Set(); const finalPages = [];
            for (const pg of S.pages) {
              if (pg.src === null) finalPages.push(doc.addPage([pg.w || 595.28, pg.h || 841.89]));
              else if (!usedSrc.has(pg.src)) { usedSrc.add(pg.src); finalPages.push(origPages[pg.src]); }
              else { const [c] = await doc.copyPages(doc, [pg.src]); finalPages.push(c); }
            }
            for (let i = doc.getPageCount() - 1; i >= 0; i--) doc.removePage(i);
            finalPages.forEach((p) => doc.addPage(p));

            const form = doc.getForm();
            const browserEdits = Object.values(S.edits).filter((e) => e.mode === "browser");

            for (let i = 0; i < S.pages.length; i++) {
              const pg = S.pages[i]; const page = finalPages[i];
              const m = makeMapper(page, PL);

              // text edits made without the backend: cover with sampled colour, then write
              if (pg.src !== null) {
                for (const e of browserEdits.filter((x) => x.src === pg.src)) {
                  const [x0, y0, x1, y1] = e.bbox;
                  const bl = m.pt(x0 - 1, y1 + 1);
                  const c = hexToRgb01(e.bg || "#ffffff");
                  page.drawRectangle({ x: bl.x, y: bl.y, width: x1 - x0 + 2, height: y1 - y0 + 2, rotate: m.rot, color: rgb(c.r, c.g, c.b), borderWidth: 0 });
                  if (e.text.trim()) {
                    const font = await getFont(e.family, e.bold, e.italic);
                    const o = m.pt(e.origin[0], e.origin[1]); const tc = hexToRgb01(e.color);
                    page.drawText(safeText(font, e.text), { x: o.x, y: o.y, size: e.size, font, color: rgb(tc.r, tc.g, tc.b), rotate: m.rot });
                  }
                }
              }

              // items added by the user
              for (const it of pg.items) {
                if (it.type === "whiteout") {
                  const c = hexToRgb01(it.color); const bl = m.pt(it.x, it.y + it.h);
                  page.drawRectangle({ x: bl.x, y: bl.y, width: it.w, height: it.h, rotate: m.rot, color: rgb(c.r, c.g, c.b), borderWidth: 0 });
                } else if (it.type === "text") {
                  const font = await getFont(it.family, it.bold, it.italic); const c = hexToRgb01(it.color);
                  const lines = String(it.text).split("\n"); const off = (BASELINE[it.family] || 0.94) * it.size;
                  lines.forEach((ln, k) => {
                    if (!ln) return;
                    const o = m.pt(it.x, it.y + off + k * it.size * 1.2);
                    page.drawText(safeText(font, ln), { x: o.x, y: o.y, size: it.size, font, color: rgb(c.r, c.g, c.b), rotate: m.rot });
                  });
                } else if (it.type === "shape") {
                  const c = hexToRgb01(it.color); const col = rgb(c.r, c.g, c.b);
                  if (it.shape === "line") {
                    const a = m.pt(it.x, it.y + (it.dir === "up" ? it.h : 0)), b = m.pt(it.x + it.w, it.y + (it.dir === "up" ? 0 : it.h));
                    page.drawLine({ start: a, end: b, thickness: 2.5, color: col });
                  } else if (it.shape === "circle") {
                    const ctr = m.pt(it.x + it.w / 2, it.y + it.h / 2);
                    page.drawEllipse({ x: ctr.x, y: ctr.y, xScale: it.w / 2, yScale: it.h / 2, rotate: m.rot, borderColor: col, borderWidth: 2.5 });
                  } else {
                    const bl = m.pt(it.x, it.y + it.h);
                    page.drawRectangle({ x: bl.x, y: bl.y, width: it.w, height: it.h, rotate: m.rot, borderColor: col, borderWidth: 2.5 });
                  }
                } else if (it.type === "stroke") {
                  const c = hexToRgb01(it.color); const col = rgb(c.r, c.g, c.b);
                  for (let k = 1; k < it.pts.length; k++) {
                    page.drawLine({ start: m.pt(it.x + it.pts[k - 1][0], it.y + it.pts[k - 1][1]), end: m.pt(it.x + it.pts[k][0], it.y + it.pts[k][1]), thickness: it.width, color: col, lineCap: 1 });
                  }
                } else if (it.type === "image" || it.type === "sign") {
                  const a = S.assets[it.asset]; if (!a) continue;
                  const bytes = Uint8Array.from(atob(a.src.split(",")[1]), (ch) => ch.charCodeAt(0));
                  const img = a.mime === "image/png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
                  const bl = m.pt(it.x, it.y + it.h);
                  page.drawImage(img, { x: bl.x, y: bl.y, width: it.w, height: it.h, rotate: m.rot });
                } else if (it.type === "link") {
                  const a = m.pt(it.x, it.y), b = m.pt(it.x + it.w, it.y + it.h);
                  const ctx = doc.context;
                  const ref = ctx.register(ctx.obj({
                    Type: "Annot", Subtype: "Link", Rect: [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)],
                    Border: [0, 0, 0], A: { Type: "Action", S: "URI", URI: PDFString.of(it.url) },
                  }));
                  page.node.addAnnot(ref);
                } else if (it.type === "form") {
                  const bl = m.pt(it.x, it.y + it.h); const name = "field_" + it.id;
                  const opts = { x: bl.x, y: bl.y, width: it.w, height: it.h, rotate: m.rot, borderColor: rgb(0.3, 0.35, 0.45), borderWidth: 1, backgroundColor: rgb(1, 1, 1) };
                  if (it.formType === "checkbox") form.createCheckBox(name).addToPage(page, opts);
                  else { const tf = form.createTextField(name); tf.addToPage(page, opts); tf.setFontSize(11); if (it.value) tf.setText(it.value); }
                }
              }

              if (pg.rot) page.setRotation(degrees((page.getRotation().angle + pg.rot) % 360));
            }

            const saved = await doc.save();
            const outName = "edited-" + S.name.replace(/^edited-/, "");
            downloadPdfBytes(saved, outName);
            const uniq = [...new Set(warnings)];
            say("Done! Downloaded " + outName + "." + (uniq.length ? " Notes: " + uniq.slice(0, 3).join(" · ") : ""));
          } catch (err) {
            say("Error applying changes: " + (err.message || err));
          } finally {
            applyBtn.disabled = !S.pages.length;
          }
        });

        /* ----------------------------------------------------------- startup */
        try { const saved = localStorage.getItem(BACKEND_STORAGE_KEY); backendUrlInput.value = saved || DEFAULT_BACKEND_URL; } catch (_) { backendUrlInput.value = DEFAULT_BACKEND_URL; }
        if (backendBase()) pingBackend(); else setPill("warn", "Backend: not set (browser-only mode)");
        if (window.pdfjsLib) {
          pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsLib.GlobalWorkerOptions.workerSrc || "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
        }
        window.__pdfEditor = S; // handy for debugging in the browser console
      })();
