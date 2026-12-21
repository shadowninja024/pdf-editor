/* =====================================================================
   FREE PDF STUDIO — SHARED CLIENT-SIDE ENGINE
   ===================================================================== */
(function () {
  "use strict";

  if (typeof window !== "undefined" && window.pdfjsLib) {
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

  /* Escape a string for safe interpolation into HTML markup.
     Prefer textContent / DOM construction; this exists for the rare
     case a markup string is unavoidable. */
  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /* Deprecated: kept only so existing callers do not break. It destroys
     non-ASCII text, so new code must use encodeTextForPdf() (which
     reports what it cannot represent) or a Unicode-preserving output
     such as RTF/CSV instead. */
  function sanitizeAscii(text) {
    return String(text || "").replace(/[^\x20-\x7E]/g, " ");
  }

  function splitLines(text) {
    return String(text || "").split(/\r?\n/);
  }

  /* ---- Unicode handling for PDFs built with a standard (WinAnsi) font ----
     pdf-lib's StandardFonts use WinAnsi encoding: Latin-1 plus a set of
     punctuation/symbols. Characters outside that repertoire cannot be
     drawn with Helvetica. Rather than silently blanking them (the old
     sanitizeAscii behaviour), encodeTextForPdf() keeps everything
     representable, replaces the rest with a visible "?", and reports
     exactly which characters were replaced so callers can warn first. */
  const WIN_ANSI_EXTRA = new Set([
    0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6,
    0x2030, 0x0160, 0x2039, 0x0152, 0x017d, 0x2018, 0x2019, 0x201c,
    0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a,
    0x0153, 0x017e, 0x0178,
  ]);
  // Lossless-or-nearly equivalents for common characters WinAnsi lacks.
  const PDF_CHAR_MAP = {
    "\u00a0": " ", // non-breaking space
    "\u2011": "-", // non-breaking hyphen
    "\u2212": "-", // minus sign
    "\u2192": "->",
    "\u2190": "<-",
    "\u2194": "<->",
    "\u2713": "[ok]",
    "\u2714": "[ok]",
    "\u2717": "[x]",
    "\u2718": "[x]",
    "\u2605": "*",
    "\u00ad": "", // soft hyphen
    "\ufeff": "", // BOM / zero-width no-break space
    "\u200b": "", // zero-width space
    "\u200c": "",
    "\u200d": "",
  };

  function isRepresentableInPdf(ch) {
    const cp = ch.codePointAt(0);
    return (
      cp === 0x09 ||
      (cp >= 0x20 && cp <= 0x7e) ||
      (cp >= 0xa1 && cp <= 0xff) ||
      WIN_ANSI_EXTRA.has(cp) ||
      Object.prototype.hasOwnProperty.call(PDF_CHAR_MAP, ch)
    );
  }

  /* Returns { text, unrepresentable: [unique chars], replacedCount }.
     Newlines are preserved; tabs become spaces. */
  function encodeTextForPdf(text) {
    const unrepresentable = [];
    const seen = new Set();
    let replacedCount = 0;
    let out = "";
    for (const ch of String(text == null ? "" : text)) {
      if (ch === "\n" || ch === "\r") {
        out += ch;
      } else if (ch === "\t") {
        out += "    ";
      } else if (Object.prototype.hasOwnProperty.call(PDF_CHAR_MAP, ch)) {
        out += PDF_CHAR_MAP[ch];
      } else if (isRepresentableInPdf(ch)) {
        out += ch;
      } else {
        out += "?";
        replacedCount++;
        if (!seen.has(ch)) {
          seen.add(ch);
          unrepresentable.push(ch);
        }
      }
    }
    return { text: out, unrepresentable, replacedCount };
  }

  function findUnrepresentableChars(text) {
    return encodeTextForPdf(text).unrepresentable;
  }

  /* Human-readable warning, or "" when everything is representable. */
  function pdfUnicodeWarning(text) {
    const { unrepresentable, replacedCount } = encodeTextForPdf(text);
    if (!unrepresentable.length) return "";
    const sample = unrepresentable.slice(0, 12).join(" ");
    return (
      "This PDF uses a standard font that cannot display " +
      replacedCount +
      " character(s) (" +
      sample +
      (unrepresentable.length > 12 ? " …" : "") +
      "). They will appear as \"?\" in the PDF. " +
      "Use an RTF/CSV/text export if you need those characters preserved exactly."
    );
  }

  async function buildTextPdfBytes(lines, titleText) {
    const { PDFDocument, StandardFonts, rgb } = getPdfLib();
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    if (titleText) {
      try {
        pdfDoc.setTitle(String(titleText));
        pdfDoc.setCreator("Free PDF Studio");
      } catch (_) {}
    }

    const pageW = 595.28;
    const pageH = 841.89;
    const margin = 46;
    const fontSize = 11;
    const lineHeight = 16;
    const maxW = pageW - margin * 2;

    const title = encodeTextForPdf(titleText || "");
    const src = lines && lines.length ? lines : ["(Empty content)"];
    const encoded = src.map((raw) => encodeTextForPdf(raw));
    const unrepresentable = [];
    const seen = new Set();
    let replacedCount = 0;
    for (const part of [title].concat(encoded)) {
      replacedCount += part.replacedCount;
      for (const ch of part.unrepresentable) {
        if (!seen.has(ch)) {
          seen.add(ch);
          unrepresentable.push(ch);
        }
      }
    }

    let page = pdfDoc.addPage([pageW, pageH]);
    let y = pageH - margin;

    if (titleText) {
      page.drawText(title.text, {
        x: margin,
        y,
        size: 15,
        font: boldFont,
        color: rgb(0.06, 0.09, 0.16),
      });
      y -= 26;
    }

    const wrapped = [];
    for (const part of encoded) {
      const words = part.text.split(/\s+/).filter(Boolean);
      if (!words.length) {
        wrapped.push("");
        continue;
      }
      let cur = "";
      const pushWord = (word) => {
        // Break a single word that is wider than the page.
        let rest = word;
        while (font.widthOfTextAtSize(rest, fontSize) > maxW && rest.length > 1) {
          let cut = rest.length - 1;
          while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), fontSize) > maxW) cut--;
          wrapped.push(rest.slice(0, cut));
          rest = rest.slice(cut);
        }
        return rest;
      };
      for (const word of words) {
        const cand = cur ? cur + " " + word : word;
        if (font.widthOfTextAtSize(cand, fontSize) <= maxW) {
          cur = cand;
        } else {
          if (cur) wrapped.push(cur);
          cur = pushWord(word);
        }
      }
      if (cur) wrapped.push(cur);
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

    const bytes = await pdfDoc.save();
    // Callers can (and the converters do) check this and warn the user
    // instead of silently shipping "?" replacements.
    bytes.unrepresentableChars = unrepresentable;
    bytes.replacedCharCount = replacedCount;
    return bytes;
  }

  /* ---- Unicode-preserving text outputs (RTF / CSV) ---- */

  /* Escape text for RTF. Non-ASCII becomes \uN? escapes (signed 16-bit,
     one per UTF-16 code unit, so astral characters use a surrogate pair),
     which Word/LibreOffice render exactly. */
  function rtfEscape(text) {
    let out = "";
    const str = String(text == null ? "" : text);
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      const ch = str[i];
      if (ch === "\\") out += "\\\\";
      else if (ch === "{") out += "\\{";
      else if (ch === "}") out += "\\}";
      else if (ch === "\n") out += "\\par\n";
      else if (ch === "\r") {
        if (str[i + 1] !== "\n") out += "\\par\n";
      } else if (ch === "\t") out += "\\tab ";
      else if (code >= 0x20 && code <= 0x7e) out += ch;
      else out += "\\u" + (code > 32767 ? code - 65536 : code) + "?";
    }
    return out;
  }

  /* pages: [{ pageNumber, text }] -> a complete .rtf document string. */
  function buildRtfFromPages(pages) {
    const body = (pages || [])
      .map((p) => {
        const text = p.text && p.text.trim() ? p.text : "(No selectable text)";
        return "{\\b Page " + p.pageNumber + "}\\par\n" + rtfEscape(text) + "\\par\\par\n";
      })
      .join("");
    return (
      "{\\rtf1\\ansi\\ansicpg1252\\deff0\\uc1" +
      "{\\fonttbl{\\f0\\fnil\\fcharset0 Arial;}}\\f0\\fs22\n" +
      body +
      "}"
    );
  }

  /* One CSV cell. Also neutralises spreadsheet formula injection: a cell
     whose first non-space character is =, +, - or @ is prefixed with an
     apostrophe so Excel/Sheets treat extracted text as text, not a formula. */
  function csvCell(value) {
    let str = String(value == null ? "" : value);
    if (/^\s*[=+\-@\t\r]/.test(str)) str = "'" + str;
    return '"' + str.replace(/"/g, '""') + '"';
  }

  /* rows: array of arrays -> CSV string with a UTF-8 BOM (so Excel opens
     non-ASCII text correctly) and CRLF line endings. */
  function buildCsv(rows) {
    return (
      "\ufeff" +
      (rows || []).map((row) => row.map(csvCell).join(",")).join("\r\n") +
      "\r\n"
    );
  }

  /* Parse CSV/TSV text (quoted fields, embedded commas/newlines, "" escapes).
     Delimiter is sniffed from the first non-empty line unless given. */
  function parseDelimitedText(text, delimiter) {
    const str = String(text == null ? "" : text).replace(/^\ufeff/, "");
    let delim = delimiter;
    if (!delim) {
      const firstLine = str.split(/\r?\n/).find((l) => l.trim()) || "";
      delim = firstLine.includes("\t") && !firstLine.includes(",") ? "\t" : ",";
    }
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (inQuotes) {
        if (ch === '"') {
          if (str[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"' && field === "") {
        inQuotes = true;
      } else if (ch === delim) {
        row.push(field);
        field = "";
      } else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && str[i + 1] === "\n") i++;
        row.push(field);
        field = "";
        rows.push(row);
        row = [];
      } else {
        field += ch;
      }
    }
    if (field !== "" || row.length) {
      row.push(field);
      rows.push(row);
    }
    return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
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
      // pdf.js marks line ends with hasEOL; honouring it keeps lines
      // (and therefore RTF/CSV rows) from collapsing into one blob.
      let text = "";
      for (const item of content.items) {
        if (!item || typeof item.str !== "string") continue;
        text += item.str;
        text += item.hasEOL ? "\n" : " ";
      }
      text = text
        .split("\n")
        .map((line) => line.replace(/[ \t]+/g, " ").trim())
        .filter((line, idx, arr) => line || (idx > 0 && idx < arr.length - 1))
        .join("\n")
        .trim();
      out.push({ pageNumber: p, text });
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

  /* Text of one XML paragraph, keeping tabs and line breaks. */
  function paragraphText(p) {
    let out = "";
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        const local = child.localName || "";
        if (local === "t") out += child.textContent || "";
        else if (local === "tab") out += "\t";
        else if (local === "br" || local === "cr") out += "\n";
        else if (child.childNodes && child.childNodes.length) walk(child);
      }
    };
    walk(p);
    return out;
  }

  async function extractDocxText(file) {
    if (!window.JSZip) throw new Error("JSZip not loaded.");
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const xmlStr = await zip.file("word/document.xml")?.async("string");
    if (!xmlStr) return "";
    const xmlDoc = new DOMParser().parseFromString(xmlStr, "application/xml");
    const paragraphs = Array.from(xmlDoc.getElementsByTagNameNS("*", "p"));
    return paragraphs
      .map(paragraphText)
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
      const lines = Array.from(doc.getElementsByTagNameNS("*", "p"))
        .map((p) => paragraphText(p).trim())
        .filter(Boolean);
      out.push("=== Slide " + (i + 1) + " ===");
      out.push(lines.length ? lines.join("\n") : "(Slide without text)");
      out.push("");
    }
    return out.join("\n");
  }

  const api = {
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
    // Added for the converters / security hardening; existing exports
    // above keep their names and signatures.
    escapeHtml,
    encodeTextForPdf,
    findUnrepresentableChars,
    pdfUnicodeWarning,
    rtfEscape,
    buildRtfFromPages,
    csvCell,
    buildCsv,
    parseDelimitedText,
  };

  if (typeof window !== "undefined") window.PdfStudio = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();


  /* =====================================================================
     INSTANT CLICK / NAVIGATION FEEDBACK ON EVERY LINK & PAGE OPEN
     ===================================================================== */
  (function initPageTransitionLoader() {
    if (typeof document === "undefined") return;
    if (document.getElementById("navLoaderBar")) return;

    const bar = document.createElement("div");
    bar.id = "navLoaderBar";
    bar.className = "nav-loader-bar";

    const pill = document.createElement("div");
    pill.id = "navLoaderPill";
    pill.className = "nav-loader-pill";
    const spinner = document.createElement("span");
    spinner.className = "nav-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const pillLabel = document.createElement("span");
    pillLabel.id = "navLoaderLabel";
    pillLabel.textContent = "Opening page...";
    pill.append(spinner, pillLabel);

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
