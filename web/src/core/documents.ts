/**
 * 100% Client-Side Document Processor (runs entirely inside the user's browser RAM).
 * Zero files ever touch Vercel or any external server.
 *
 * Supports:
 *   - Spreadsheets : .xlsx, .xlsm, .xls, .csv (SheetJS + metadata strip + redacted .xlsx/.csv download)
 *   - Word         : .docx (JSZip OOXML + Regla 4.4 PR metadata strip + track-changes detection + redacted .docx)
 *   - PDF          : .pdf (PDF.js text extraction + automatic in-browser Tesseract.js OCR for scanned pages)
 *   - Images       : .png, .jpg, .jpeg, .webp, .tif, .tiff (in-browser Tesseract.js OCR)
 *   - Accounting   : .qbo, .ofx, .qfx, .iif (QuickBooks & bank exports preserving exact amounts & dates)
 *   - Text / JSON  : .txt, .md, .json, .jsonl
 */

import JSZip from "jszip";
import * as XLSX from "xlsx";
import { DocumentAudit, sha256Hex } from "./audit";
import { VeilEngine } from "./engine";
import { classifyColumn, classifyQuasiColumn, scanProfileText } from "./profiles";

export const SUPPORTED_EXTS = new Set([
  ".xlsx", ".xlsm", ".xls", ".csv",
  ".docx", ".pdf",
  ".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff",
  ".qbo", ".ofx", ".qfx", ".iif",
  ".json", ".jsonl", ".ndjson",
  ".txt", ".md",
]);

export interface ProcessedDocument {
  filename: string;
  file_type: string;
  sha256: string;
  redacted_text: string;
  original_preview: string;
  redacted_blob: Blob;
  redacted_download_name: string;
  audit: DocumentAudit;
}

function extOf(filename: string): string {
  const i = filename.lastIndexOf(".");
  return i >= 0 ? filename.slice(i).toLowerCase() : "";
}

function baseNameOf(filename: string): string {
  const clean = filename.split(/[/\\]/).pop() || "document";
  const i = clean.lastIndexOf(".");
  return i > 0 ? clean.slice(0, i) : clean;
}

function mergeCounts(target: Record<string, number>, src: Record<string, number>): void {
  for (const [k, v] of Object.entries(src)) {
    target[k] = (target[k] || 0) + v;
  }
}

// -- Excel & CSV -------------------------------------------------------------

function processSpreadsheet(
  engine: VeilEngine,
  buffer: ArrayBuffer,
  filename: string,
  isCsv: boolean,
): {
  redactedText: string;
  originalPreview: string;
  redactedBlob: Blob;
  downloadName: string;
  seededColumns: Array<{ sheet: string; column: string; kind: string; signal: string }>;
  counts: Record<string, number>;
  metaStripped: string[];
  warnings: string[];
} {
  const wb = XLSX.read(buffer, { type: "array" });
  const metaStripped: string[] = [];
  const props = (wb.Props || {}) as Record<string, unknown>;
  for (const key of ["Author", "LastAuthor", "Title", "Subject", "Company", "Manager", "Comments"]) {
    if (props[key]) metaStripped.push(`xlsx.${key}`);
  }

  const seededColumns: Array<{ sheet: string; column: string; kind: string; signal: string }> = [];
  const counts: Record<string, number> = {};
  const warnings: string[] = [];

  type ParsedSheet = {
    name: string;
    headers: string[];
    rows: unknown[][];
    colMap: Map<number, string>;
    comments: Array<{ ref: string; text: string }>;
  };

  const sheets: ParsedSheet[] = [];

  // Pass 1: parse & seed all sheets so cross-sheet persons keep consistent tokens
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: "" });
    const nonEmpty = aoa.filter((r) => r.some((c) => String(c ?? "").trim() !== ""));
    if (!nonEmpty.length) continue;

    let hdrIdx = 0;
    for (let i = 0; i < Math.min(5, nonEmpty.length); i++) {
      const strCount = nonEmpty[i].filter((c) => typeof c === "string" && c.trim()).length;
      if (strCount >= 2) {
        hdrIdx = i;
        break;
      }
    }

    const width = Math.max(...nonEmpty.slice(hdrIdx).map((r) => r.length));
    const rawHeaders = nonEmpty[hdrIdx];
    const seen = new Map<string, number>();
    const headers: string[] = [];
    for (let i = 0; i < width; i++) {
      const base = String(rawHeaders[i] ?? "").trim() || `Column_${i + 1}`;
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      headers.push(n === 1 ? base : `${base}_${n}`);
    }

    const rows = nonEmpty.slice(hdrIdx + 1).map((r) => {
      const copy = [...r];
      while (copy.length < width) copy.push("");
      return copy.slice(0, width);
    });

    const colMap = new Map<number, string>();
    headers.forEach((h, i) => {
      const k = classifyColumn(engine.profile, h);
      if (k) {
        colMap.set(i, k);
        seededColumns.push({ sheet: name, column: h, kind: k, signal: "profile_name" });
      } else {
        const qk = classifyQuasiColumn(engine.profile, h);
        if (qk) {
          colMap.set(i, "qi:" + qk);
          seededColumns.push({ sheet: name, column: h, kind: qk, signal: "quasi_name" });
        }
      }
    });

    // Seed values row by row
    rows.forEach((row, rIdx) => {
      let group = `${filename}:${name}:row_${rIdx}`;
      for (const [idx, kind] of colMap.entries()) {
        if (["email", "ssn", "itin", "mrn"].includes(kind)) {
          const val = String(row[idx] ?? "").trim();
          const ex = val ? engine.groupOf(val) : undefined;
          if (ex) {
            group = ex;
            break;
          }
        }
      }
      const parts: Record<string, string> = {};
      for (const [idx, kind] of colMap.entries()) {
        const val = String(row[idx] ?? "").trim();
        if (!val) continue;
        const cleanKind = kind.startsWith("qi:") ? kind.slice(3) : kind;
        engine.addKnown(val, cleanKind, group);
        if (!parts[cleanKind]) parts[cleanKind] = val;
      }
      if (parts.first_name && parts.last_name) {
        engine.addKnown(`${parts.first_name} ${parts.last_name}`, "name", group);
      }
    });

    // Extract cell comments
    const comments: Array<{ ref: string; text: string }> = [];
    for (const ref of Object.keys(ws)) {
      if (ref.startsWith("!")) continue;
      const cell = ws[ref] as { c?: Array<{ t?: string }> };
      if (cell && Array.isArray(cell.c)) {
        const txt = cell.c.map((x) => (x.t || "").trim()).filter(Boolean).join(" ");
        if (txt) comments.push({ ref, text: txt });
      }
    }

    sheets.push({ name, headers, rows, colMap, comments });
  }

  // Pass 2: redact sheets + build markdown & clean redacted workbook
  const mdBlocks: string[] = [];
  const origBlocks: string[] = [];
  const outWb = XLSX.utils.book_new();
  outWb.Props = { Author: "Veil Privacy Shield", Title: "", Subject: "", Company: "" };

  for (const sh of sheets) {
    const redRows: string[][] = [];
    const origLines = [
      `### Sheet: ${sh.name}`,
      `| ${sh.headers.join(" | ")} |`,
      `| ${sh.headers.map(() => "---").join(" | ")} |`,
    ];
    const redLines = [
      `### Sheet: ${sh.name} (${sh.rows.length} rows)`,
      `| ${sh.headers.map((h) => h.replace(/\|/g, "\\|")).join(" | ")} |`,
      `| ${sh.headers.map(() => "---").join(" | ")} |`,
    ];

    sh.rows.forEach((row, rIdx) => {
      let group = `${filename}:${sh.name}:row_${rIdx}`;
      for (const [idx, kind] of sh.colMap.entries()) {
        if (["email", "ssn", "itin", "mrn"].includes(kind)) {
          const val = String(row[idx] ?? "").trim();
          const ex = val ? engine.groupOf(val) : undefined;
          if (ex) {
            group = ex;
            break;
          }
        }
      }

      const outRow: string[] = [];
      const rawRow: string[] = [];
      row.forEach((rawCell, cIdx) => {
        const s = String(rawCell ?? "").trim();
        rawRow.push(s.replace(/\|/g, "\\|"));
        if (!s) {
          outRow.push("");
          return;
        }
        const mapped = sh.colMap.get(cIdx);
        if (mapped) {
          const isQi = mapped.startsWith("qi:");
          const cleanKind = isQi ? mapped.slice(3) : mapped;
          if (isQi && !engine.profile.redactQuasi) {
            outRow.push(s);
          } else {
            const tok = engine.tokenFor(cleanKind, s, isQi ? undefined : group);
            counts[cleanKind] = (counts[cleanKind] || 0) + 1;
            outRow.push(tok);
          }
        } else if (typeof rawCell === "number") {
          // Preserve exact numeric accounting figures!
          outRow.push(s);
        } else {
          const r = engine.redactWithCounts(s);
          mergeCounts(counts, r.counts);
          outRow.push(r.text);
        }
      });

      redRows.push(outRow);
      redLines.push(`| ${outRow.map((c) => c.replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`);
      if (rIdx < 50) origLines.push(`| ${rawRow.join(" | ")} |`);
    });

    if (sh.rows.length > 50) origLines.push(`... (${sh.rows.length - 50} more rows)`);
    mdBlocks.push(redLines.join("\n"));
    origBlocks.push(origLines.join("\n"));

    if (sh.comments.length) {
      const cLines = ["### Cell Comments (Redacted)"];
      for (const cm of sh.comments) {
        const r = engine.redactWithCounts(cm.text);
        mergeCounts(counts, r.counts);
        cLines.push(`- \`${sh.name}!${cm.ref}\`: ${r.text}`);
      }
      mdBlocks.push(cLines.join("\n"));
    }

    const outWs = XLSX.utils.aoa_to_sheet([sh.headers, ...redRows]);
    XLSX.utils.book_append_sheet(outWb, outWs, sh.name.slice(0, 31));
  }

  const base = baseNameOf(filename);
  let redactedBlob: Blob;
  let downloadName: string;
  if (isCsv && outWb.SheetNames.length) {
    const csvStr = XLSX.utils.sheet_to_csv(outWb.Sheets[outWb.SheetNames[0]]);
    redactedBlob = new Blob([csvStr], { type: "text/csv;charset=utf-8" });
    downloadName = `${base}_redacted.csv`;
  } else {
    const arr = XLSX.write(outWb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    redactedBlob = new Blob([arr], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    downloadName = `${base}_redacted.xlsx`;
  }

  return {
    redactedText: mdBlocks.join("\n\n"),
    originalPreview: origBlocks.join("\n\n"),
    redactedBlob,
    downloadName,
    seededColumns,
    counts,
    metaStripped,
    warnings,
  };
}

// -- Word (.docx) via JSZip (OOXML + Regla 4.4 PR Metadata Strip) ------------

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

async function processDocx(engine: VeilEngine, buffer: ArrayBuffer, filename: string) {
  const zip = await JSZip.loadAsync(buffer);
  const metaStripped: string[] = [];
  const warnings: string[] = [];
  const counts: Record<string, number> = {};

  // Strip core properties metadata (Regla 4.4 PR)
  const coreFile = zip.file("docProps/core.xml");
  if (coreFile) {
    const coreXml = await coreFile.async("string");
    for (const tag of ["dc:creator", "cp:lastModifiedBy", "dc:title", "dc:subject", "dc:description", "cp:keywords"]) {
      const m = coreXml.match(new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, "i"));
      if (m && m[1].trim()) metaStripped.push(`docx.${tag.split(":")[1]}`);
    }
    zip.file(
      "docProps/core.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">` +
        `<dc:creator>Veil Privacy Shield</dc:creator></cp:coreProperties>`,
    );
  }
  if (zip.file("word/comments.xml")) {
    metaStripped.push("docx.comments");
    warnings.push("El documento contenía comentarios de Word; eliminados en la copia redactada (Regla 4.4 PR).");
    zip.remove("word/comments.xml");
  }

  const docFile = zip.file("word/document.xml");
  if (!docFile) throw new Error("Invalid .docx file (missing word/document.xml)");
  const docXml = await docFile.async("string");
  if (docXml.includes("<w:ins ") || docXml.includes("<w:del ")) {
    metaStripped.push("docx.track_changes");
    warnings.push("El documento contiene Control de Cambios (Track Changes) — revisa antes de compartir externamente (Regla 4.4 PR).");
  }

  // Extract paragraphs cleanly
  const extractParagraphs = (xml: string): string[] => {
    const paras: string[] = [];
    const pMatches = xml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];
    for (const pXml of pMatches) {
      const texts = Array.from(pXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g), (m) => xmlUnescape(m[1]));
      const line = texts.join("").trim();
      if (line) paras.push(line);
    }
    return paras;
  };

  const origParas = extractParagraphs(docXml);
  // Pass 1: seed labeled fields
  for (const p of origParas) {
    for (const sp of scanProfileText(engine.profile, p)) {
      if (["name", "party", "dependent", "case_number", "ssn", "itin", "ein", "mrn", "policy_number", "catastro", "deed_number"].includes(sp.kind)) {
        engine.addKnown(sp.value, sp.kind);
      }
    }
  }

  // Pass 2: redact text paragraphs & rebuild clean XML text inside document/header/footer parts
  const redParas: string[] = [];
  for (const p of origParas) {
    const r = engine.redactWithCounts(p);
    mergeCounts(counts, r.counts);
    redParas.push(r.text);
  }

  // Redact XML parts in-place paragraph-by-paragraph so downloaded .docx keeps styles & layout
  const xmlParts = Object.keys(zip.files).filter((k) => /^word\/(document|header\d*|footer\d*)\.xml$/.test(k));
  for (const part of xmlParts) {
    const rawXml = await zip.file(part)!.async("string");
    const updatedXml = rawXml.replace(/<w:p\b[\s\S]*?<\/w:p>/g, (pXml) => {
      const tMatches = Array.from(pXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g));
      if (!tMatches.length) return pXml;
      const joined = tMatches.map((m) => xmlUnescape(m[1])).join("");
      if (!joined.trim()) return pXml;
      const red = engine.redact(joined);
      if (red === joined) return pXml;
      // Put full redacted text in the first <w:t> and clear subsequent <w:t> in this paragraph
      let first = true;
      return pXml.replace(/<w:t\b[^>]*>[\s\S]*?<\/w:t>/g, () => {
        if (first) {
          first = false;
          return `<w:t xml:space="preserve">${xmlEscape(red)}</w:t>`;
        }
        return `<w:t></w:t>`;
      });
    });
    zip.file(part, updatedXml);
  }

  const outBlob = await zip.generateAsync({
    type: "blob",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });

  return {
    redactedText: redParas.join("\n\n"),
    originalPreview: origParas.join("\n\n").slice(0, 15000),
    redactedBlob: outBlob,
    downloadName: `${baseNameOf(filename)}_redacted.docx`,
    seededColumns: [] as Array<{ sheet: string; column: string; kind: string; signal: string }>,
    counts,
    metaStripped,
    warnings,
  };
}

/** Generate a valid standalone Word .docx Blob 100% client-side (for Chat / CoCounsel Bridge export). */
export async function buildWordDocxBlob(title: string, bodyText: string): Promise<Blob> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
      `</Relationships>`,
  );
  const lines = [title, "", ...bodyText.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").replace(/\*\*/g, ""))];
  const bodyXml = lines
    .map((ln, idx) => {
      const rPr = idx === 0 ? `<w:rPr><w:b/><w:sz w:val="30"/></w:rPr>` : "";
      return `<w:p><w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(ln)}</w:t></w:r></w:p>`;
    })
    .join("");
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`,
  );
  return zip.generateAsync({
    type: "blob",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
}

// -- PDF (PDF.js) + In-Browser Offline OCR (Tesseract.js) --------------------

async function runBrowserOcr(imageSource: HTMLCanvasElement | Blob | Uint8Array, onStatus?: (msg: string) => void): Promise<string> {
  onStatus?.("Ejecutando OCR local en tu navegador (0 imágenes salen de tu PC)...");
  const Tesseract = await import("tesseract.js");
  const { data } = await Tesseract.recognize(imageSource as never, "spa+eng");
  return (data?.text || "").trim();
}

async function processPdf(
  engine: VeilEngine,
  buffer: ArrayBuffer,
  filename: string,
  onStatus?: (msg: string) => void,
) {
  const pdfjs = await import("pdfjs-dist");
  // Load PDF.js worker via explicit override (Chrome Extension MV3) or Vite URL bundling
  const overrideWorker = (globalThis as Record<string, unknown>).__VEIL_PDF_WORKER_SRC__;
  pdfjs.GlobalWorkerOptions.workerSrc =
    typeof overrideWorker === "string" && overrideWorker
      ? overrideWorker
      : new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();

  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buffer.slice(0)) });
  const pdf = await loadingTask.promise;

  const metaStripped: string[] = [];
  try {
    const meta = await pdf.getMetadata();
    const info = (meta.info || {}) as Record<string, unknown>;
    for (const k of ["Author", "Creator", "Producer", "Title", "Subject"]) {
      if (info[k]) metaStripped.push(`pdf.${k}`);
    }
  } catch {
    // ignore metadata errors
  }

  const pagesRaw: string[] = [];
  let ocrPages = 0;
  let blankPages = 0;
  const warnings: string[] = [];

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    // Reconstruct lines respecting Y coordinates so "Label: Value" stays together
    const items = tc.items as Array<{ str?: string; transform?: number[] }>;
    const byLine: Array<{ y: number; x: number; text: string }> = [];
    for (const it of items) {
      const s = (it.str || "").trim();
      if (!s) continue;
      const tr = it.transform || [1, 0, 0, 1, 0, 0];
      byLine.push({ y: Math.round(tr[5] / 4) * 4, x: tr[4], text: s });
    }
    byLine.sort((a, b) => b.y - a.y || a.x - b.x);
    const lines: string[] = [];
    let curY: number | null = null;
    let buf: string[] = [];
    for (const it of byLine) {
      if (curY !== null && Math.abs(it.y - curY) > 6) {
        lines.push(buf.join(" "));
        buf = [it.text];
        curY = it.y;
      } else {
        buf.push(it.text);
        curY = curY ?? it.y;
      }
    }
    if (buf.length) lines.push(buf.join(" "));
    let txt = lines.join("\n").trim();

    if (txt.length < 25 && typeof document !== "undefined") {
      try {
        onStatus?.(`OCR local en página ${p}/${pdf.numPages} (100% en tu navegador)...`);
        const vp = page.getViewport({ scale: 2.0 });
        const canvas = document.createElement("canvas");
        canvas.width = vp.width;
        canvas.height = vp.height;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          await page.render({ canvasContext: ctx, viewport: vp }).promise;
          const ocrTxt = await runBrowserOcr(canvas, onStatus);
          if (ocrTxt) {
            txt = ocrTxt;
            ocrPages++;
          } else {
            blankPages++;
          }
        }
      } catch (err) {
        warnings.push(`OCR local en página ${p}: ${String(err)}`);
        blankPages++;
      }
    }
    pagesRaw.push(txt);
  }

  if (ocrPages > 0) {
    warnings.push(`OCR local ejecutado en tu navegador sobre ${ocrPages} página(s) escaneada(s) — ninguna imagen salió de tu PC.`);
  }
  if (blankPages > 0) {
    warnings.push(`${blankPages} página(s) sin texto detectable tras OCR fueron omitidas (fail-closed: nunca se envían imágenes crudas).`);
  }

  // Pass 1: seed labeled values
  for (const txt of pagesRaw) {
    if (!txt) continue;
    for (const sp of scanProfileText(engine.profile, txt)) {
      if (["name", "party", "dependent", "case_number", "ssn", "itin", "ein", "mrn", "policy_number", "catastro", "deed_number", "bank_account"].includes(sp.kind)) {
        engine.addKnown(sp.value, sp.kind);
      }
    }
  }

  const counts: Record<string, number> = {};
  const redSections: string[] = [];
  const origSections: string[] = [];
  pagesRaw.forEach((txt, idx) => {
    if (!txt) return;
    origSections.push(`### Page ${idx + 1}\n${txt}`);
    const r = engine.redactWithCounts(txt);
    mergeCounts(counts, r.counts);
    redSections.push(`### Page ${idx + 1}\n${r.text}`);
  });

  const redactedText = redSections.join("\n\n");
  return {
    redactedText,
    originalPreview: origSections.join("\n\n").slice(0, 15000),
    redactedBlob: new Blob([redactedText], { type: "text/plain;charset=utf-8" }),
    downloadName: `${baseNameOf(filename)}_redacted.txt`,
    seededColumns: [] as Array<{ sheet: string; column: string; kind: string; signal: string }>,
    counts,
    metaStripped,
    warnings,
  };
}

// -- Accounting (.qbo / .ofx / .qfx / .iif) ----------------------------------

function processAccounting(engine: VeilEngine, text: string, filename: string) {
  const counts: Record<string, number> = {};
  const seededColumns: Array<{ sheet: string; column: string; kind: string; signal: string }> = [];

  if (extOf(filename) === ".iif") {
    const lines = text.split(/\r?\n/);
    const redLines = lines.map((ln) => {
      const r = engine.redactWithCounts(ln);
      mergeCounts(counts, r.counts);
      return r.text;
    });
    const out = redLines.join("\n");
    return {
      redactedText: out,
      originalPreview: text.slice(0, 15000),
      redactedBlob: new Blob([out], { type: "text/plain;charset=utf-8" }),
      downloadName: `${baseNameOf(filename)}_redacted.txt`,
      seededColumns,
      counts,
      metaStripped: [] as string[],
      warnings: [] as string[],
    };
  }

  const getTag = (tag: string) => text.match(new RegExp(`<${tag}>([^<\\r\\n]+)`, "i"))?.[1]?.trim() || "";
  const acctId = getTag("ACCTID");
  const bankId = getTag("BANKID");
  const acctType = getTag("ACCTTYPE") || "ACCOUNT";
  const cur = getTag("CURDEF") || "USD";

  if (acctId) {
    engine.addKnown(acctId, "bank_account", `${filename}:acct`);
    seededColumns.push({ sheet: "OFX_Header", column: "ACCTID", kind: "bank_account", signal: "ofx_tag" });
  }
  if (bankId) {
    engine.addKnown(bankId, "routing", `${filename}:acct`);
    seededColumns.push({ sheet: "OFX_Header", column: "BANKID", kind: "routing", signal: "ofx_tag" });
  }

  const blocks = text.split(/<STMTTRN>/i).slice(1);
  const txns = blocks.map((blk) => {
    const body = blk.split(/<\/STMTTRN>/i)[0] || blk;
    const row: Record<string, string> = {};
    for (const m of body.matchAll(/<([A-Z0-9_.]+)>([^<\r\n]+)/gi)) {
      row[m[1].toUpperCase()] = m[2].trim();
    }
    return row;
  });

  txns.forEach((t, i) => {
    if (t.NAME) engine.addKnown(t.NAME, "name", `${filename}:txn_${i}`);
  });

  const redAcct = acctId ? engine.tokenFor("bank_account", acctId, `${filename}:acct`) : "N/A";
  if (acctId) counts.bank_account = (counts.bank_account || 0) + 1;
  const redBank = bankId ? engine.tokenFor("routing", bankId, `${filename}:acct`) : "N/A";
  if (bankId) counts.routing = (counts.routing || 0) + 1;

  const headers = ["Date", "Type", "Amount", "Payee", "Memo", "Ref"];
  const redLines = [
    `### Bank Export (${acctType} — Account: ${redAcct}, Routing: ${redBank}, Currency: ${cur})`,
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
  ];
  const origLines = [
    `### Bank Export (${acctType} — ACCTID: ${acctId || "N/A"}, BANKID: ${bankId || "N/A"})`,
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
  ];

  txns.forEach((t, i) => {
    let dt = (t.DTPOSTED || "").slice(0, 8);
    if (/^\d{8}$/.test(dt)) dt = `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6, 8)}`;
    const amt = t.TRNAMT || "";
    const rawName = t.NAME || "";
    const rawMemo = t.MEMO || "";
    const ref = t.CHECKNUM || t.REFNUM || "";
    origLines.push(`| ${dt} | ${t.TRNTYPE || ""} | ${amt} | ${rawName} | ${rawMemo} | ${ref} |`);

    const redName = rawName ? engine.tokenFor("name", rawName, `${filename}:txn_${i}`) : "";
    if (rawName) counts.name = (counts.name || 0) + 1;
    const mRes = engine.redactWithCounts(rawMemo);
    mergeCounts(counts, mRes.counts);
    redLines.push(`| ${dt} | ${t.TRNTYPE || ""} | ${amt} | ${redName} | ${mRes.text.replace(/\|/g, "/")} | ${ref} |`);
  });

  const redactedText = redLines.join("\n");
  return {
    redactedText,
    originalPreview: origLines.slice(0, 60).join("\n"),
    redactedBlob: new Blob([redactedText], { type: "text/markdown;charset=utf-8" }),
    downloadName: `${baseNameOf(filename)}_redacted.md`,
    seededColumns,
    counts,
    metaStripped: [] as string[],
    warnings: [] as string[],
  };
}

// -- Unified Entrypoint ------------------------------------------------------

export async function processFileLocally(
  engine: VeilEngine,
  buffer: ArrayBuffer,
  filename: string,
  onStatus?: (msg: string) => void,
): Promise<ProcessedDocument> {
  const ext = extOf(filename);
  if (!SUPPORTED_EXTS.has(ext)) {
    throw new Error(`Formato no soportado (${ext}). Soportados: Excel, Word, PDF, fotos, CSV, QuickBooks/OFX, JSON, TXT.`);
  }

  const digest = await sha256Hex(buffer);
  let res: {
    redactedText: string;
    originalPreview: string;
    redactedBlob: Blob;
    downloadName: string;
    seededColumns: Array<{ sheet: string; column: string; kind: string; signal: string }>;
    counts: Record<string, number>;
    metaStripped: string[];
    warnings: string[];
  };
  let fileType = ext.slice(1);

  if ([".xlsx", ".xlsm", ".xls", ".csv"].includes(ext)) {
    res = processSpreadsheet(engine, buffer, filename, ext === ".csv");
    fileType = ext === ".csv" ? "csv" : "excel";
  } else if (ext === ".docx") {
    res = await processDocx(engine, buffer, filename);
    fileType = "docx";
  } else if (ext === ".pdf") {
    res = await processPdf(engine, buffer, filename, onStatus);
    fileType = "pdf";
  } else if ([".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff"].includes(ext)) {
    const blob = new Blob([buffer]);
    const extracted = await runBrowserOcr(blob, onStatus);
    const warnings = extracted
      ? ["OCR local ejecutado en tu navegador — la imagen original nunca salió de tu PC."]
      : ["No se detectó texto legible en la imagen tras OCR local (fail-closed: la imagen nunca se envía a la IA)."];
    for (const sp of scanProfileText(engine.profile, extracted)) {
      if (["name", "party", "dependent", "case_number", "ssn", "itin", "ein", "mrn", "policy_number"].includes(sp.kind)) {
        engine.addKnown(sp.value, sp.kind);
      }
    }
    const r = engine.redactWithCounts(extracted);
    res = {
      redactedText: r.text,
      originalPreview: extracted.slice(0, 15000),
      redactedBlob: new Blob([r.text], { type: "text/plain;charset=utf-8" }),
      downloadName: `${baseNameOf(filename)}_ocr_redacted.txt`,
      seededColumns: [],
      counts: r.counts,
      metaStripped: [],
      warnings,
    };
    fileType = "image_ocr";
  } else if ([".qbo", ".ofx", ".qfx", ".iif"].includes(ext)) {
    const text = new TextDecoder("utf-8").decode(buffer);
    res = processAccounting(engine, text, filename);
    fileType = "accounting";
  } else {
    const text = new TextDecoder("utf-8").decode(buffer);
    for (const sp of scanProfileText(engine.profile, text)) {
      if (["name", "party", "dependent", "case_number", "ssn", "itin", "ein", "mrn", "policy_number"].includes(sp.kind)) {
        engine.addKnown(sp.value, sp.kind);
      }
    }
    const r = engine.redactWithCounts(text);
    res = {
      redactedText: r.text,
      originalPreview: text.slice(0, 15000),
      redactedBlob: new Blob([r.text], { type: "text/plain;charset=utf-8" }),
      downloadName: `${baseNameOf(filename)}_redacted${ext}`,
      seededColumns: [],
      counts: r.counts,
      metaStripped: [],
      warnings: [],
    };
  }

  // Independent Fail-Closed Guard pass before returning
  const guarded = engine.guardEnforce(res.redactedText);
  if (guarded.leaksRemaining > 0) {
    throw new Error(`Veil Guard fail-closed: bloqueó ${guarded.leaksRemaining} dato(s) sin redactar en ${filename}.`);
  }
  mergeCounts(res.counts, guarded.counts);

  let outputDigest = "";
  try {
    outputDigest = await sha256Hex(await res.redactedBlob.arrayBuffer());
  } catch {
    outputDigest = "";
  }

  const audit: DocumentAudit = {
    filename: filename.split(/[/\\]/).pop() || filename,
    sha256: digest,
    output_sha256: outputDigest || undefined,
    file_type: fileType,
    profile_id: engine.profile.id,
    timestamp_utc: new Date().toISOString(),
    seeded_columns: res.seededColumns,
    category_counts: res.counts,
    metadata_stripped: res.metaStripped,
    warnings: res.warnings,
    guard_checked: true,
    guard_leaks_remaining: guarded.leaksRemaining,
    guard_repaired: guarded.repaired,
    total_tokens_issued: engine.tokenCount(),
  };

  return {
    filename: audit.filename,
    file_type: fileType,
    sha256: digest,
    redacted_text: guarded.text,
    original_preview: res.originalPreview,
    redacted_blob: res.redactedBlob,
    redacted_download_name: res.downloadName,
    audit,
  };
}
