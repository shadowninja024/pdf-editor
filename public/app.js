/* =====================================================================
   FREE PDF STUDIO — SHARED CLIENT-SIDE ENGINE
   ===================================================================== */
(function () {
  "use strict";

  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  }

  function getPdfLib() {
    if (!window.PDFLib) {
      throw new Error("PDF engine is still loading. Please refresh and try again.");
    }
    return window.PDFLib;
  }

  function triggerDownloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function downloadPdfBytes(bytes, filename) {
    const clean = (filename || "output.pdf").trim().endsWith(".pdf")
      ? (filename || "output.pdf").trim()
      : (filename || "output").trim() + ".pdf";
    triggerDownloadBlob(new Blob([bytes], { type: "application/pdf" }), clean);
  }

  function sanitizeAscii(text) {
    return String(text || "").replace(/[^\x20-\x7E]/g, " ");
  }

  function splitLines(text) {
    return String(text || "").split(/\r?\n/);
  }

  async function buildTextPdfBytes(lines, titleText) {
    const { PDFDocument, StandardFonts, rgb } = getPdfLib();
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    const pageW = 595.28;
    const pageH = 841.89;
    const margin = 46;
    const fontSize = 11;
    const lineHeight = 16;
    const maxW = pageW - margin * 2;

    let page = pdfDoc.addPage([pageW, pageH]);
    let y = pageH - margin;

    if (titleText) {
      page.drawText(sanitizeAscii(titleText), {
        x: margin,
        y,
        size: 15,
        font: boldFont,
        color: rgb(0.06, 0.09, 0.16),
      });
      y -= 26;
    }

    const wrapped = [];
    const src = lines && lines.length ? lines : ["(Empty content)"];
    for (const raw of src) {
      const clean = sanitizeAscii(raw);
      const words = clean.split(/\s+/).filter(Boolean);
      if (!words.length) {
        wrapped.push("");
        continue;
      }
      let cur = words[0];
      for (let i = 1; i < words.length; i++) {
        const cand = cur + " " + words[i];
        if (font.widthOfTextAtSize(cand, fontSize) <= maxW) {
          cur = cand;
        } else {
          wrapped.push(cur);
          cur = words[i];
        }
      }
      wrapped.push(cur);
    }

    for (const line of wrapped) {
      if (y < margin + lineHeight) {
        page = pdfDoc.addPage([pageW, pageH]);
        y = pageH - margin;
      }
      if (line) {
        page.drawText(line, {
          x: margin,
          y,
          size: fontSize,
          font,
          color: rgb(0.12, 0.16, 0.23),
        });
      }
      y -= lineHeight;
    }

    return await pdfDoc.save();
  }

  async function extractPdfPagesText(arrayBuffer) {
    if (!window.pdfjsLib) {
      throw new Error("pdf.js library did not load. Please refresh.");
    }
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer.slice(0) }).promise;
    const out = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const content = await page.getTextContent();
      const joined = content.items
        .map((it) => it.str)
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      out.push({ pageNumber: p, text: joined });
    }
    return out;
  }

  async function normalizeImageForPdf(file, rotationDeg) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Could not read image: " + file.name));
      reader.readAsDataURL(file);
    });

    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Unsupported image format: " + file.name));
      el.src = dataUrl;
    });

    const rot = ((rotationDeg % 360) + 360) % 360;
    const swap = rot === 90 || rot === 270;
    const cw = swap ? img.naturalHeight : img.naturalWidth;
    const ch = swap ? img.naturalWidth : img.naturalHeight;

    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, cw);
    canvas.height = Math.max(1, ch);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((rot * Math.PI) / 180);
    ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
    ctx.restore();

    const jpegDataUrl = canvas.toDataURL("image/jpeg", 0.92);
    const base64 = jpegDataUrl.split(",")[1];
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes, width: canvas.width, height: canvas.height, previewUrl: jpegDataUrl };
  }

  async function extractDocxText(file) {
    if (!window.JSZip) throw new Error("JSZip not loaded.");
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const xmlStr = await zip.file("word/document.xml")?.async("string");
    if (!xmlStr) return "";
    const xmlDoc = new DOMParser().parseFromString(xmlStr, "application/xml");
    const paragraphs = Array.from(xmlDoc.getElementsByTagNameNS("*", "p"));
    return paragraphs
      .map((p) =>
        Array.from(p.getElementsByTagNameNS("*", "t"))
          .map((t) => t.textContent || "")
          .join("")
      )
      .filter((line) => line.trim().length > 0)
      .join("\n");
  }

  async function extractPptxText(file) {
    if (!window.JSZip) throw new Error("JSZip not loaded.");
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const slides = Object.keys(zip.files)
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
      .sort((a, b) => {
        const na = Number((a.match(/slide(\d+)/i) || [0, 0])[1]);
        const nb = Number((b.match(/slide(\d+)/i) || [0, 0])[1]);
        return na - nb;
      });

    const out = [];
    const parser = new DOMParser();
    for (let i = 0; i < slides.length; i++) {
      const xml = await zip.file(slides[i]).async("string");
      const doc = parser.parseFromString(xml, "application/xml");
      const texts = Array.from(doc.getElementsByTagNameNS("*", "t"))
        .map((el) => (el.textContent || "").trim())
        .filter(Boolean);
      out.push("=== Slide " + (i + 1) + " ===");
      out.push(texts.length ? texts.join(" ") : "(Slide without text)");
      out.push("");
    }
    return out.join("\n");
  }

  window.PdfStudio = {
    getPdfLib,
    triggerDownloadBlob,
    downloadPdfBytes,
    sanitizeAscii,
    splitLines,
    buildTextPdfBytes,
    extractPdfPagesText,
    normalizeImageForPdf,
    extractDocxText,
    extractPptxText,
  };
})();


  /* =====================================================================
     INSTANT CLICK / NAVIGATION FEEDBACK ON EVERY LINK & PAGE OPEN
     ===================================================================== */
  (function initPageTransitionLoader() {
    if (document.getElementById("navLoaderBar")) return;

    const bar = document.createElement("div");
    bar.id = "navLoaderBar";
    bar.className = "nav-loader-bar";

    const pill = document.createElement("div");
    pill.id = "navLoaderPill";
    pill.className = "nav-loader-pill";
    pill.innerHTML = '<span class="nav-spinner" aria-hidden="true"></span><span id="navLoaderLabel">Opening page...</span>';

    document.addEventListener("DOMContentLoaded", () => {
      document.body.appendChild(bar);
      document.body.appendChild(pill);
    });

    let progressTimer = null;
    let currentWidth = 0;

    function startLoader(labelText) {
      if (!bar.parentNode && document.body) document.body.appendChild(bar);
      if (!pill.parentNode && document.body) document.body.appendChild(pill);

      const labelEl = document.getElementById("navLoaderLabel");
      if (labelEl) labelEl.textContent = labelText || "Opening page...";

      clearInterval(progressTimer);
      currentWidth = 18;
      bar.style.transition = "none";
      bar.style.width = currentWidth + "%";
      bar.classList.add("active");
      pill.classList.add("active");

      requestAnimationFrame(() => {
        bar.style.transition = "width 0.35s ease, opacity 0.2s ease";
        bar.style.width = "42%";
      });

      progressTimer = setInterval(() => {
        if (currentWidth < 88) {
          currentWidth += (88 - currentWidth) * 0.22;
          bar.style.width = currentWidth.toFixed(1) + "%";
        }
      }, 180);
    }

    function finishLoader() {
      clearInterval(progressTimer);
      currentWidth = 100;
      bar.style.width = "100%";
      setTimeout(() => {
        bar.classList.remove("active");
        pill.classList.remove("active");
        bar.style.width = "0%";
      }, 180);
    }

    // Show immediately on link / button navigation click (including mobile tap)
    document.addEventListener("click", (e) => {
      const anchor = e.target.closest("a[href]");
      if (!anchor) return;
      const href = anchor.getAttribute("href") || "";
      if (
        !href ||
        href.startsWith("#") ||
        href.startsWith("mailto:") ||
        href.startsWith("tel:") ||
        href.startsWith("javascript:") ||
        anchor.target === "_blank" ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey
      ) {
        return;
      }

      const titleText =
        anchor.querySelector("h3")?.textContent?.trim() ||
        anchor.textContent?.trim() ||
        "page";
      startLoader("Opening " + titleText + "...");
    });

    // Also show on browser back/forward or unload
    window.addEventListener("beforeunload", () => {
      startLoader("Opening page...");
    });

    window.addEventListener("pageshow", () => {
      finishLoader();
    });

    window.addEventListener("load", () => {
      finishLoader();
    });
  })();
