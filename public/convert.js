/* =====================================================================
   FREE PDF STUDIO — SHARED CONVERTER LOGIC
   One implementation for every page under /convert/. Each page is a
   slim shell that calls PdfConvert.init({ slug: "..." }); the slug
   selects the tool below. URLs and element IDs are unchanged from the
   original per-page scripts.

   Security rules for this file:
   - Filenames, extracted text and error messages are only ever put on
     the page with textContent / DOM construction, never innerHTML.
   - User-supplied HTML is parsed with DOMParser into an inert document
     (scripts in it cannot run) and is never inserted into the live DOM.
     The live preview iframe is sandboxed with no allowances, so preview
     markup cannot run scripts or reach this origin either.
   ===================================================================== */
(function () {
  "use strict";

  function extOf(name) {
    const m = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/);
    return m ? m[1] : "";
  }

  function baseName(name, fallback) {
    const clean = String(name || "")
      .replace(/^.*[\\/]/, "")
      .replace(/\.[^.]*$/, "")
      .trim();
    return clean || fallback || "document";
  }

  /* Plain text from user HTML, parsed in an inert DOMParser document.
     The parsed nodes are only read, never attached to the live page. */
  function htmlToText(html) {
    const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
    const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "OBJECT", "EMBED", "LINK", "META"]);
    const blocks = new Set([
      "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DIV", "DL", "FIELDSET",
      "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5",
      "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION",
      "TABLE", "TR", "UL",
    ]);
    let out = "";
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        if (child.nodeType === 3) {
          out += child.textContent;
        } else if (child.nodeType === 1) {
          const tag = child.tagName;
          if (skip.has(tag)) continue;
          if (tag === "BR") {
            out += "\n";
            continue;
          }
          const isBlock = blocks.has(tag);
          if (isBlock && out && !out.endsWith("\n")) out += "\n";
          walk(child);
          if (tag === "TD" || tag === "TH") out += " | ";
          if (isBlock && !out.endsWith("\n")) out += "\n";
        }
      }
    };
    if (doc.body) walk(doc.body);
    return out
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").replace(/(\| )+$/, "").trim())
      .filter((line, idx, arr) => line || (idx > 0 && arr[idx - 1]))
      .join("\n")
      .trim();
  }

  function init(config) {
    const slug = (config && config.slug) || "";
    const studio = window.PdfStudio;
    if (!studio) throw new Error("PdfStudio (app.js) did not load.");
    const {
      getPdfLib,
      triggerDownloadBlob,
      downloadPdfBytes,
      splitLines,
      buildTextPdfBytes,
      extractPdfPagesText,
      normalizeImageForPdf,
      extractDocxText,
      extractPptxText,
      pdfUnicodeWarning,
      buildRtfFromPages,
      buildCsv,
      parseDelimitedText,
    } = studio;

    const fileInput = document.getElementById("toolFileInput");
    const dropZone = document.getElementById("toolDropZone");
    const runBtn = document.getElementById("toolRunBtn");
    const resetBtn = document.getElementById("toolResetBtn");
    const statusEl = document.getElementById("toolStatus");
    if (!fileInput || !dropZone || !runBtn || !statusEl) return;

    let imageQueue = [];
    let pdfFile = null;
    let pdfBuffer = null;

    const setStatus = (msg) => {
      statusEl.textContent = msg;
    };

    /* Build a text PDF, warning (and asking) before any character the
       standard PDF font cannot represent is turned into "?".
       Returns the download name, or null if the user cancelled. */
    async function makeTextPdf(lines, title, filename) {
      const warning = pdfUnicodeWarning(lines.join("\n") + "\n" + title);
      if (warning && !window.confirm(warning + "\n\nContinue and download anyway?")) {
        return null;
      }
      const bytes = await buildTextPdfBytes(lines, title);
      downloadPdfBytes(bytes, filename);
      return filename;
    }
    const doneTextPdf = (name) =>
      name
        ? "Done! Downloaded " + name + "."
        : "Cancelled — nothing was downloaded, so no characters were lost.";

    /* ---------------- previews (DOM construction only) ---------------- */
    function renderImages() {
      const grid = document.getElementById("imgPreviewGrid");
      if (!grid) return;
      grid.replaceChildren();
      imageQueue.forEach((item, idx) => {
        const card = document.createElement("div");
        card.className = "prev-item";

        const thumb = document.createElement("div");
        thumb.className = "prev-thumb";
        const img = document.createElement("img");
        img.src = item.previewUrl;
        img.alt = item.file.name;
        img.style.transform = "rotate(" + item.rotation + "deg)";
        thumb.appendChild(img);

        const cap = document.createElement("div");
        cap.className = "prev-caption";
        cap.textContent = "#" + (idx + 1) + " " + item.file.name;

        const ctrls = document.createElement("div");
        ctrls.className = "prev-controls";

        const rotBtn = document.createElement("button");
        rotBtn.type = "button";
        rotBtn.className = "btn btn-sm";
        rotBtn.textContent = "↻ 90°";
        rotBtn.addEventListener("click", () => {
          item.rotation = (item.rotation + 90) % 360;
          renderImages();
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn btn-sm btn-danger";
        delBtn.textContent = "✕";
        delBtn.addEventListener("click", () => {
          URL.revokeObjectURL(item.previewUrl);
          imageQueue.splice(idx, 1);
          renderImages();
        });

        ctrls.append(rotBtn, delBtn);
        card.append(thumb, cap, ctrls);
        grid.appendChild(card);
      });
    }

    async function renderPdfPreview(buffer) {
      const grid = document.getElementById("pdfPreviewGrid");
      const textWrap = document.getElementById("pdfTextPreviewWrap");
      const textEl = document.getElementById("pdfTextPreview");
      if (grid) grid.replaceChildren();
      if (textWrap) textWrap.style.display = "none";

      if (window.pdfjsLib && grid) {
        try {
          const pdf = await pdfjsLib.getDocument({ data: buffer.slice(0) }).promise;
          const n = Math.min(pdf.numPages, 8);
          for (let p = 1; p <= n; p++) {
            const page = await pdf.getPage(p);
            const vp = page.getViewport({ scale: 0.35 });
            const canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.floor(vp.width));
            canvas.height = Math.max(1, Math.floor(vp.height));
            await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;

            const card = document.createElement("div");
            card.className = "prev-item";
            const thumb = document.createElement("div");
            thumb.className = "prev-thumb";
            const img = document.createElement("img");
            img.src = canvas.toDataURL("image/jpeg", 0.78);
            img.alt = "Page " + p;
            thumb.appendChild(img);
            const cap = document.createElement("div");
            cap.className = "prev-caption";
            cap.textContent = "Page " + p + " of " + pdf.numPages;
            card.append(thumb, cap);
            grid.appendChild(card);
          }
        } catch (_) {}
      }

      if ((slug === "pdf-to-word" || slug === "pdf-to-excel") && textWrap && textEl) {
        try {
          const pages = await extractPdfPagesText(buffer);
          textEl.textContent = pages
            .map((p) => "--- Page " + p.pageNumber + " ---\n" + (p.text || "(No selectable text)"))
            .join("\n\n");
          textWrap.style.display = "block";
        } catch (_) {}
      }
    }

    /* ---------------- file intake ---------------- */
    function requireExt(file, allowed, message) {
      if (!allowed.includes(extOf(file.name))) throw new Error(message);
    }

    async function handleFiles(files) {
      setStatus("Loading preview...");
      try {
        if (slug === "jpg-to-pdf") {
          for (const f of files) {
            if (!/^image\//.test(f.type) && !["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"].includes(extOf(f.name))) {
              throw new Error("Not an image file: " + f.name);
            }
            imageQueue.push({ file: f, previewUrl: URL.createObjectURL(f), rotation: 0 });
          }
          renderImages();
          setStatus(imageQueue.length + " image(s) ready.");
        } else if (slug === "html-to-pdf") {
          const f = files[0];
          requireExt(f, ["html", "htm"], "Please choose an .html file (got " + f.name + ").");
          const txt = await f.text();
          const box = document.getElementById("htmlSourceBox");
          if (box) {
            box.value = txt;
            syncHtmlPreview();
          }
          setStatus("Loaded " + f.name + ".");
        } else if (slug === "word-to-pdf" || slug === "ppt-to-pdf" || slug === "excel-to-pdf") {
          const f = files[0];
          const ext = extOf(f.name);
          const box = document.getElementById("officeTextBox");
          let content = "";
          if (slug === "word-to-pdf") {
            if (ext === "doc") {
              throw new Error("Old .doc files are not supported. Save the document as .docx (or .txt) and try again.");
            }
            requireExt(f, ["docx", "txt"], "Please choose a .docx or .txt file (got " + f.name + ").");
            content = ext === "docx" ? await extractDocxText(f) : await f.text();
          } else if (slug === "ppt-to-pdf") {
            if (ext === "ppt") {
              throw new Error("Old .ppt files are not supported. Save the presentation as .pptx and try again.");
            }
            requireExt(f, ["pptx", "txt"], "Please choose a .pptx or .txt file (got " + f.name + ").");
            content = ext === "pptx" ? await extractPptxText(f) : await f.text();
          } else {
            // excel-to-pdf is honestly a CSV-to-PDF tool: .xlsx/.xls are
            // not parsed, so say so instead of reading them as garbled text.
            if (ext === "xlsx" || ext === "xls" || ext === "xlsm" || ext === "ods") {
              throw new Error(
                "Spreadsheet files (." + ext + ") are not read directly. " +
                  "In Excel/Sheets use File → Save As / Download → CSV, then upload the .csv here."
              );
            }
            requireExt(f, ["csv", "tsv", "txt"], "Please choose a .csv, .tsv or .txt file (got " + f.name + ").");
            content = await f.text();
          }
          if (box) box.value = content;
          setStatus(
            content.trim()
              ? "Loaded " + f.name + "."
              : "Loaded " + f.name + ", but no text was found in it."
          );
        } else if (slug.startsWith("pdf-to-")) {
          const f = files[0];
          if (extOf(f.name) !== "pdf" && f.type !== "application/pdf") {
            throw new Error("Please choose a PDF file (got " + f.name + ").");
          }
          pdfFile = f;
          pdfBuffer = await pdfFile.arrayBuffer();
          await renderPdfPreview(pdfBuffer);
          setStatus("Loaded " + pdfFile.name + ".");
        }
      } catch (err) {
        setStatus("Error: " + (err && err.message ? err.message : err));
      }
    }

    dropZone.addEventListener("click", () => {
      fileInput.value = "";
      fileInput.click();
    });
    dropZone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropZone.classList.add("dragover");
    });
    dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
    dropZone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropZone.classList.remove("dragover");
      if (e.dataTransfer && e.dataTransfer.files.length) {
        handleFiles(Array.from(e.dataTransfer.files));
      }
    });
    fileInput.addEventListener("change", () => {
      const files = Array.from(fileInput.files || []);
      if (files.length) handleFiles(files);
    });

    /* Sandboxed live preview: no scripts, no same-origin access, no
       forms/popups. The sandbox attribute is set before srcdoc so the
       first render is already inert. */
    const htmlBox = document.getElementById("htmlSourceBox");
    const htmlFrame = document.getElementById("htmlLiveFrame");
    function syncHtmlPreview() {
      if (!htmlBox || !htmlFrame) return;
      htmlFrame.setAttribute("sandbox", "");
      htmlFrame.setAttribute("referrerpolicy", "no-referrer");
      htmlFrame.srcdoc = htmlBox.value;
    }
    if (htmlBox && htmlFrame) {
      htmlBox.addEventListener("input", syncHtmlPreview);
      syncHtmlPreview();
    }

    if (resetBtn) {
      resetBtn.addEventListener("click", () => {
        location.reload();
      });
    }

    /* ---------------- conversion ---------------- */
    async function renderPdfPageJpeg(pdf, p, scale, quality) {
      const page = await pdf.getPage(p);
      const vp = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
      return new Promise((res) => canvas.toBlob(res, "image/jpeg", quality));
    }

    function requirePdf() {
      if (!pdfBuffer) throw new Error("Select a PDF file first.");
    }
    function requirePdfJs() {
      requirePdf();
      if (!window.pdfjsLib) throw new Error("pdf.js not loaded. Please refresh.");
    }

    const runners = {
      "jpg-to-pdf": async () => {
        if (!imageQueue.length) throw new Error("Choose at least 1 image first.");
        const { PDFDocument } = getPdfLib();
        const doc = await PDFDocument.create();
        const sizeMode = document.getElementById("imgPageSize")?.value || "a4";
        const margin = Number(document.getElementById("imgMargin")?.value || 24);
        const outName =
          (document.getElementById("imgOutName")?.value || "images-to-pdf.pdf").replace(/[\\/]/g, "-") ||
          "images-to-pdf.pdf";

        for (const item of imageQueue) {
          const norm = await normalizeImageForPdf(item.file, item.rotation);
          const jpg = await doc.embedJpg(norm.bytes);

          let pageW = norm.width + margin * 2;
          let pageH = norm.height + margin * 2;
          if (sizeMode === "a4") {
            const land = norm.width > norm.height;
            pageW = land ? 841.89 : 595.28;
            pageH = land ? 595.28 : 841.89;
          } else if (sizeMode === "letter") {
            const land = norm.width > norm.height;
            pageW = land ? 792 : 612;
            pageH = land ? 612 : 792;
          }

          const page = doc.addPage([pageW, pageH]);
          const aw = Math.max(10, pageW - margin * 2);
          const ah = Math.max(10, pageH - margin * 2);
          const scale = Math.min(aw / norm.width, ah / norm.height);
          const dw = norm.width * scale;
          const dh = norm.height * scale;
          page.drawImage(jpg, {
            x: (pageW - dw) / 2,
            y: (pageH - dh) / 2,
            width: dw,
            height: dh,
          });
        }

        downloadPdfBytes(await doc.save(), outName);
        return "Done! Downloaded " + outName + ".";
      },

      "word-to-pdf": async () => {
        const txt = document.getElementById("officeTextBox")?.value || "";
        if (!txt.trim()) throw new Error("Upload a .docx/.txt file or enter text first.");
        return doneTextPdf(await makeTextPdf(splitLines(txt), "Word document text", "docx-text-to-pdf.pdf"));
      },

      "ppt-to-pdf": async () => {
        const txt = document.getElementById("officeTextBox")?.value || "";
        if (!txt.trim()) throw new Error("Upload a .pptx file or enter slide text first.");
        return doneTextPdf(
          await makeTextPdf(splitLines(txt), "Presentation slide text", "pptx-text-to-pdf.pdf")
        );
      },

      // CSV to PDF (the URL keeps its historical excel-to-pdf name).
      "excel-to-pdf": async () => {
        const raw = document.getElementById("officeTextBox")?.value || "";
        if (!raw.trim()) throw new Error("Upload a .csv file or paste table rows first.");
        const rows = parseDelimitedText(raw).map((row) =>
          row.map((cell) => String(cell).replace(/\s*\n\s*/g, " ").trim()).join("  |  ")
        );
        if (!rows.length) throw new Error("No table rows found in that content.");
        return doneTextPdf(await makeTextPdf(rows, "CSV table", "csv-to-pdf.pdf"));
      },

      "html-to-pdf": async () => {
        const html = document.getElementById("htmlSourceBox")?.value || "";
        const plain = htmlToText(html);
        if (!plain.trim()) throw new Error("Enter some HTML content first.");
        return doneTextPdf(
          await makeTextPdf(splitLines(plain), "HTML document text", "html-text-to-pdf.pdf")
        );
      },

      "pdf-to-jpg": async () => {
        requirePdfJs();
        const gallery = document.getElementById("pdfDownloadGallery");
        if (gallery) gallery.replaceChildren();
        const pdf = await pdfjsLib.getDocument({ data: pdfBuffer.slice(0) }).promise;
        const zip = window.JSZip ? new JSZip() : null;

        for (let p = 1; p <= pdf.numPages; p++) {
          const blob = await renderPdfPageJpeg(pdf, p, 1.6, 0.92);
          const name = "page-" + p + ".jpg";
          if (blob && zip) zip.file(name, await blob.arrayBuffer());
          if (blob && gallery) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "btn btn-sm";
            btn.textContent = "⬇ " + name;
            btn.addEventListener("click", () => triggerDownloadBlob(blob, name));
            gallery.appendChild(btn);
          }
        }
        if (zip) {
          triggerDownloadBlob(await zip.generateAsync({ type: "blob" }), "pdf-to-jpg-pages.zip");
          return "Done! Downloaded pdf-to-jpg-pages.zip.";
        }
        return "Rendered " + pdf.numPages + " JPG page(s).";
      },

      // PDF text to RTF (opens in Word; it is not a .docx).
      "pdf-to-word": async () => {
        requirePdf();
        const pages = await extractPdfPagesText(pdfBuffer);
        const name = baseName(pdfFile && pdfFile.name, "document") + "-text.rtf";
        triggerDownloadBlob(
          new Blob([buildRtfFromPages(pages)], { type: "application/rtf;charset=utf-8" }),
          name
        );
        return "Done! Downloaded " + name + " (RTF text — opens in Word).";
      },

      // PDF slides ZIP: one JPG per page plus a text notes file.
      // This is not a .pptx presentation.
      "pdf-to-ppt": async () => {
        requirePdfJs();
        const pdf = await pdfjsLib.getDocument({ data: pdfBuffer.slice(0) }).promise;
        const zip = window.JSZip ? new JSZip() : null;
        const notes = [];
        for (let p = 1; p <= pdf.numPages; p++) {
          const page = await pdf.getPage(p);
          const tc = await page.getTextContent();
          let text = "";
          for (const item of tc.items) {
            if (!item || typeof item.str !== "string") continue;
            text += item.str + (item.hasEOL ? "\n" : " ");
          }
          notes.push("Slide " + p + ":\n" + text.trim() + "\n");
          const blob = await renderPdfPageJpeg(pdf, p, 1.5, 0.9);
          if (blob && zip) zip.file("slides/slide-" + p + ".jpg", await blob.arrayBuffer());
        }
        const notesText = notes.join("\n");
        if (zip) {
          zip.file("slide-notes.txt", notesText);
          const name = baseName(pdfFile && pdfFile.name, "document") + "-slides.zip";
          triggerDownloadBlob(await zip.generateAsync({ type: "blob" }), name);
          return "Done! Downloaded " + name + " (slide JPGs + slide-notes.txt).";
        }
        triggerDownloadBlob(
          new Blob([notesText], { type: "text/plain;charset=utf-8" }),
          "slide-notes.txt"
        );
        return "Downloaded slide-notes.txt.";
      },

      // PDF text to CSV (opens in Excel/Sheets; it is not an .xlsx).
      "pdf-to-excel": async () => {
        requirePdf();
        const pages = await extractPdfPagesText(pdfBuffer);
        const rows = [["Page", "Line", "Extracted text"]];
        for (const p of pages) {
          const lines = p.text ? p.text.split("\n") : ["(No selectable text)"];
          lines.forEach((line, i) => rows.push([p.pageNumber, i + 1, line]));
        }
        const name = baseName(pdfFile && pdfFile.name, "document") + "-text.csv";
        triggerDownloadBlob(new Blob([buildCsv(rows)], { type: "text/csv;charset=utf-8" }), name);
        return "Done! Downloaded " + name + " (CSV text — opens in Excel/Sheets).";
      },

      // Archival preparation only: metadata is normalised, but fonts are
      // not embedded and PDF/A conformance is neither produced nor checked.
      "pdf-to-pdfa": async () => {
        requirePdf();
        const { PDFDocument } = getPdfLib();
        const doc = await PDFDocument.load(pdfBuffer.slice(0));
        doc.setTitle(doc.getTitle() || baseName(pdfFile && pdfFile.name, "Archival document"));
        doc.setSubject(
          "Archival preparation copy — document metadata updated only; PDF/A conformance not verified."
        );
        doc.setKeywords(["archival preparation", "metadata"]);
        doc.setProducer("Free PDF Studio (archival metadata preparation; not PDF/A)");
        doc.setCreator("Free PDF Studio");
        const name = baseName(pdfFile && pdfFile.name, "document") + "-archival-metadata.pdf";
        downloadPdfBytes(await doc.save(), name);
        return (
          "Done! Downloaded " + name + ". Note: this updates metadata only — " +
          "it is not a guaranteed or validated PDF/A file."
        );
      },
    };

    runBtn.addEventListener("click", async () => {
      const run = runners[slug];
      if (!run) {
        setStatus("Error: unknown converter \"" + slug + "\".");
        return;
      }
      runBtn.disabled = true;
      setStatus("Processing...");
      try {
        setStatus(await run());
      } catch (err) {
        setStatus("Error: " + (err && err.message ? err.message : err));
      } finally {
        runBtn.disabled = false;
      }
    });
  }

  const api = { init, htmlToText };
  if (typeof window !== "undefined") window.PdfConvert = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
