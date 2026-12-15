"""PDF (.pdf) and scanned image local ingestion, offline OCR, table extraction, and redaction.

Handles both digital PDFs and scanned/image-only PDFs (tax forms W-2, 1099, K-1,
PR Hacienda 480.6A/B/SP, 499R-2, bank statements, court filings, deeds, clinical records).
When a PDF page has no selectable text layer, renders it locally with pypdfium2
and runs 100% offline OCR via rapidocr-onnxruntime so raw images NEVER leave the machine.
"""

from __future__ import annotations

import io
import threading
from dataclasses import dataclass

from ..engine import Veil
from ..profiles.rules import Profile, get_profile


_OCR_LOCK = threading.Lock()
_OCR_ENGINE = None


def _get_ocr():
    """Lazy-init offline RapidOCR engine (pure ONNX, zero network calls)."""
    global _OCR_ENGINE
    if _OCR_ENGINE is None:
        with _OCR_LOCK:
            if _OCR_ENGINE is None:
                from rapidocr_onnxruntime import RapidOCR
                _OCR_ENGINE = RapidOCR()
    return _OCR_ENGINE


def _lines_from_ocr_result(result) -> str:
    """Reconstruct reading-order lines from RapidOCR bounding boxes so
    'Label: Value' pairs stay together on the same line."""
    if not result:
        return ""
    items: list[tuple[float, float, float, str]] = []
    for entry in result:
        if not entry or len(entry) < 2:
            continue
        box, txt = entry[0], str(entry[1]).strip()
        if not txt:
            continue
        ys = [pt[1] for pt in box]
        xs = [pt[0] for pt in box]
        y_mid = (min(ys) + max(ys)) / 2.0
        h = max(10.0, max(ys) - min(ys))
        items.append((y_mid, min(xs), h, txt))
    if not items:
        return ""
    items.sort(key=lambda t: (t[0], t[1]))
    lines: list[list[tuple[float, str]]] = []
    cur_y = items[0][0]
    cur_tol = items[0][2] * 0.65
    cur_line: list[tuple[float, str]] = []
    for y_mid, x_left, h, txt in items:
        if abs(y_mid - cur_y) <= max(cur_tol, h * 0.65):
            cur_line.append((x_left, txt))
        else:
            cur_line.sort(key=lambda p: p[0])
            lines.append(cur_line)
            cur_line = [(x_left, txt)]
            cur_y = y_mid
            cur_tol = h * 0.65
    if cur_line:
        cur_line.sort(key=lambda p: p[0])
        lines.append(cur_line)
    return "\n".join("  ".join(txt for _, txt in ln) for ln in lines)


def ocr_image_bytes(data: bytes) -> str:
    """Run 100% offline local OCR on PNG/JPG/TIFF/WEBP bytes."""
    import numpy as np
    from PIL import Image

    img = Image.open(io.BytesIO(data)).convert("RGB")
    ocr = _get_ocr()
    res, _ = ocr(np.array(img))
    return _lines_from_ocr_result(res)


def _ocr_pdf_page(pdf_bytes: bytes, page_index: int, scale: float = 2.0) -> str:
    """Render a single PDF page locally using pypdfium2 and run offline RapidOCR."""
    import numpy as np
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(pdf_bytes)
    try:
        page = doc[page_index]
        pil_img = page.render(scale=scale).to_pil().convert("RGB")
        page.close()
    finally:
        doc.close()

    ocr = _get_ocr()
    res, _ = ocr(np.array(pil_img))
    return _lines_from_ocr_result(res)


@dataclass
class PdfResult:
    redacted_text: str
    original_preview: str
    page_count: int
    scanned_pages: int
    ocr_pages: int
    seeded_columns: list[dict]
    category_counts: dict[str, int]
    metadata_stripped: list[str]
    warnings: list[str]


def process_pdf_bytes(
    veil: Veil,
    data: bytes,
    filename: str,
    profile: Profile | None = None,
    enable_ocr: bool = True,
) -> PdfResult:
    from pypdf import PdfReader

    prof = profile or veil.profile or get_profile("max")
    reader = PdfReader(io.BytesIO(data))

    metadata_stripped: list[str] = []
    meta = reader.metadata or {}
    for k, v in meta.items():
        if v:
            metadata_stripped.append(f"pdf.{str(k).lstrip('/')}")

    pages_raw: list[str] = []
    tables_by_page: dict[int, list[list[list[str]]]] = {}
    scanned_pages = 0
    ocr_pages = 0
    warnings: list[str] = []

    # 1. Extract digital text + tables with pdfplumber (fallback to pypdf)
    try:
        import pdfplumber

        with pdfplumber.open(io.BytesIO(data)) as pdf:
            for idx, page in enumerate(pdf.pages):
                txt = (page.extract_text() or "").strip()
                tbls = page.extract_tables() or []
                clean_tbls: list[list[list[str]]] = []
                for t in tbls:
                    cleaned = [[(c or "").strip().replace("\n", " ") for c in row] for row in t if any(c for c in row)]
                    if len(cleaned) >= 2:
                        clean_tbls.append(cleaned)
                if clean_tbls:
                    tables_by_page[idx] = clean_tbls
                pages_raw.append(txt)
    except Exception:
        for page in reader.pages:
            pages_raw.append((page.extract_text() or "").strip())

    # 2. Automatic 100% offline OCR fallback for pages without selectable text
    for idx, txt in enumerate(pages_raw):
        has_tables = idx in tables_by_page
        if len(txt.strip()) < 25 and not has_tables:
            if enable_ocr:
                try:
                    ocr_txt = _ocr_pdf_page(data, idx)
                    if ocr_txt.strip():
                        pages_raw[idx] = ocr_txt.strip()
                        ocr_pages += 1
                        continue
                except Exception as e:
                    warnings.append(f"OCR local error en página {idx+1}: {e}")
            scanned_pages += 1

    if ocr_pages > 0:
        warnings.append(
            f"OCR local (100% offline) aplicado a {ocr_pages} página(s) escaneada(s) — ninguna imagen salió de tu computadora."
        )
    if scanned_pages > 0:
        if scanned_pages == len(pages_raw):
            warnings.append(
                f"PDF sin texto detectable ({scanned_pages}/{len(pages_raw)} página(s) en blanco o ilegibles tras OCR local). "
                "Fail-closed: las imágenes originales NUNCA se envían a la IA."
            )
        else:
            warnings.append(
                f"{scanned_pages} de {len(pages_raw)} página(s) sin texto tras OCR local fueron omitidas de forma segura."
            )

    # 3. Pass 1: seed labeled fields & extracted table columns into veil.known
    seeded_columns: list[dict] = []
    for p_idx, tbls in tables_by_page.items():
        for t_idx, tbl in enumerate(tbls):
            headers = tbl[0]
            col_kinds: dict[int, str] = {}
            for i, h in enumerate(headers):
                k = prof.classify_column(h)
                if k:
                    col_kinds[i] = k
                    seeded_columns.append({"sheet": f"Page_{p_idx+1}_Table_{t_idx+1}", "column": h, "kind": k, "signal": "profile_name"})
            for r_idx, row in enumerate(tbl[1:]):
                group = f"{filename}:p{p_idx}_t{t_idx}_r{r_idx}"
                for i, kind in col_kinds.items():
                    if i < len(row) and row[i]:
                        veil.known.add(row[i], kind, group)

    for txt in pages_raw:
        if not txt:
            continue
        for span in prof.scan_text(txt):
            if span.kind in ("name", "party", "dependent", "case_number", "ssn", "itin", "ein", "mrn", "policy_number", "catastro", "deed_number", "bank_account"):
                veil.known.add(span.value, span.kind)

    # 4. Pass 2: redact page-by-page
    counts: dict[str, int] = {}
    red_sections: list[str] = []
    orig_sections: list[str] = []

    for idx, txt in enumerate(pages_raw):
        if not txt and idx not in tables_by_page:
            continue
        orig_sections.append(f"### Page {idx+1}\n{txt}")
        red_txt, c_map = veil.redact_with_counts(txt, free_text=True)
        for k, v in c_map.items():
            counts[k] = counts.get(k, 0) + v
        block = f"### Page {idx+1}\n{red_txt}" if red_txt else f"### Page {idx+1}"

        for t_idx, tbl in enumerate(tables_by_page.get(idx, [])):
            headers = tbl[0]
            col_kinds = {i: prof.classify_column(h) for i, h in enumerate(headers) if prof.classify_column(h)}
            md_lines = [
                f"\n#### Extracted Table {t_idx+1}",
                "| " + " | ".join(h.replace("|", "\\|") for h in headers) + " |",
                "| " + " | ".join("---" for _ in headers) + " |",
            ]
            for r_idx, row in enumerate(tbl[1:]):
                group = f"{filename}:p{idx}_t{t_idx}_r{r_idx}"
                cells: list[str] = []
                for c_idx, val in enumerate(row):
                    if c_idx in col_kinds and val:
                        kind = col_kinds[c_idx]
                        tok = veil.vault.token_for(kind, val, group)
                        counts[kind] = counts.get(kind, 0) + 1
                        cells.append(tok)
                    else:
                        rc, cmap = veil.redact_with_counts(val, free_text=True)
                        for k, v in cmap.items():
                            counts[k] = counts.get(k, 0) + v
                        cells.append(rc.replace("|", "\\|"))
                md_lines.append("| " + " | ".join(cells) + " |")
            block += "\n" + "\n".join(md_lines)
        red_sections.append(block)

    return PdfResult(
        redacted_text="\n\n".join(red_sections),
        original_preview="\n\n".join(orig_sections)[:15000],
        page_count=len(pages_raw),
        scanned_pages=scanned_pages,
        ocr_pages=ocr_pages,
        seeded_columns=seeded_columns,
        category_counts=counts,
        metadata_stripped=metadata_stripped,
        warnings=warnings,
    )
