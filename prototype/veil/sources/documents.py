"""Unified local document privacy pipeline for all supported file types:

  * Spreadsheets : .xlsx, .xlsm, .xls, .csv
  * Documents    : .docx, .pdf, .txt, .md
  * Accounting   : .qbo, .ofx, .qfx, .iif
  * Structured   : .json, .jsonl, .ndjson

Every uploaded/local file goes through:
  1. Local parsing & metadata inspection/stripping
  2. Multi-profession profile classification & seeding into veil.known
  3. Deterministic pseudonymization (preserving financial amounts / legal citations / clinical codes)
  4. Independent outbound Guard verification (fail-closed)
  5. Zero-PII DocumentAudit generation
"""

from __future__ import annotations

import csv
import datetime
import io
import os
from dataclasses import dataclass

from ..engine import Veil
from ..guard import Guard
from ..profiles.audit import DocumentAudit, sha256_bytes
from ..profiles.rules import Profile, get_profile
from .accounting import process_accounting_bytes
from .docx import process_docx_bytes
from .excel import SheetData, _format_markdown, _seed_and_redact_sheets, process_excel_bytes
from .pdf import ocr_image_bytes, process_pdf_bytes


SUPPORTED_EXTENSIONS = {
    ".xlsx", ".xlsm", ".xls", ".csv",
    ".docx", ".pdf",
    ".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff",
    ".qbo", ".ofx", ".qfx", ".iif",
    ".json", ".jsonl", ".ndjson",
    ".txt", ".md",
}


@dataclass
class ProcessedDocument:
    filename: str
    file_type: str
    sha256: str
    redacted_text: str
    original_preview: str
    redacted_bytes: bytes
    redacted_download_name: str
    redacted_mime: str
    audit: DocumentAudit


def _process_csv_bytes(
    veil: Veil,
    data: bytes,
    filename: str,
    profile: Profile,
    manual_columns: set[str] | None = None,
) -> tuple[str, str, bytes, list[dict], dict[str, int]]:
    text = data.decode("utf-8-sig", errors="replace")
    rows = list(csv.reader(io.StringIO(text)))
    non_empty = [r for r in rows if any(c.strip() for c in r)]
    if not non_empty:
        return "", "", b"", [], {}
    headers = [h.strip() or f"Column_{i+1}" for i, h in enumerate(non_empty[0])]
    width = len(headers)
    body = [r + [""] * (width - len(r)) if len(r) < width else r[:width] for r in non_empty[1:]]
    sheet = SheetData(os.path.splitext(filename)[0], headers, body)
    seeded_cols, counts, red_sheets, red_comments, orig_preview = _seed_and_redact_sheets(
        veil, [sheet], profile, filename, manual_columns=manual_columns
    )
    red_text = _format_markdown([sheet], red_sheets, red_comments)
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(headers)
    for r in red_sheets[0]:
        w.writerow(r)
    return red_text, orig_preview, out.getvalue().encode("utf-8"), seeded_cols, counts


def _process_text_bytes(
    veil: Veil,
    data: bytes,
    profile: Profile,
) -> tuple[str, str, bytes, dict[str, int]]:
    text = data.decode("utf-8", errors="replace")
    # Pass 1: seed labeled fields so later occurrences in the same file share pseudonyms
    for span in profile.scan_text(text):
        if span.kind in ("name", "party", "dependent", "case_number", "ssn", "itin", "ein", "mrn", "policy_number", "catastro", "deed_number"):
            veil.known.add(span.value, span.kind)
    red, counts = veil.redact_with_counts(text, free_text=True)
    return red, text[:15000], red.encode("utf-8"), counts


def process_document_bytes(
    veil: Veil,
    data: bytes,
    filename: str,
    profile: Profile | None = None,
    manual_columns: set[str] | None = None,
) -> ProcessedDocument:
    """Process any supported document locally, verify with Guard, and return redacted output + audit."""
    prof = profile or veil.profile or get_profile("max")
    # Ensure the engine uses this active profile during redaction & guard checks
    veil.profile = prof
    if prof.redact_quasi:
        veil.quasi_mode = "redact"

    ext = os.path.splitext(filename)[1].lower()
    if ext not in SUPPORTED_EXTENSIONS:
        raise ValueError(f"Unsupported file type '{ext}'. Supported: {', '.join(sorted(SUPPORTED_EXTENSIONS))}")

    digest = sha256_bytes(data)
    base = os.path.splitext(os.path.basename(filename))[0]
    seeded_cols: list[dict] = []
    counts: dict[str, int] = {}
    meta_stripped: list[str] = []
    warnings: list[str] = []

    if ext in (".xlsx", ".xlsm", ".xls"):
        res = process_excel_bytes(veil, data, filename, profile=prof, manual_columns=manual_columns)
        red_text = res.redacted_text
        orig_preview = res.original_preview
        red_bytes = res.redacted_xlsx_bytes
        dl_name = f"{base}_redacted.xlsx"
        dl_mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        seeded_cols = res.seeded_columns
        counts = res.category_counts
        meta_stripped = res.metadata_stripped
        warnings = res.warnings
        file_type = "excel"
    elif ext == ".csv":
        red_text, orig_preview, red_bytes, seeded_cols, counts = _process_csv_bytes(
            veil, data, filename, prof, manual_columns=manual_columns
        )
        dl_name = f"{base}_redacted.csv"
        dl_mime = "text/csv; charset=utf-8"
        file_type = "csv"
    elif ext == ".docx":
        res = process_docx_bytes(veil, data, filename, profile=prof)
        red_text = res.redacted_text
        orig_preview = res.original_preview
        red_bytes = res.redacted_docx_bytes
        dl_name = f"{base}_redacted.docx"
        dl_mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        seeded_cols = res.seeded_columns
        counts = res.category_counts
        meta_stripped = res.metadata_stripped
        warnings = res.warnings
        file_type = "docx"
    elif ext == ".pdf":
        res = process_pdf_bytes(veil, data, filename, profile=prof)
        red_text = res.redacted_text
        orig_preview = res.original_preview
        red_bytes = red_text.encode("utf-8")
        dl_name = f"{base}_redacted.txt"
        dl_mime = "text/plain; charset=utf-8"
        seeded_cols = res.seeded_columns
        counts = res.category_counts
        meta_stripped = res.metadata_stripped
        warnings = res.warnings
        file_type = "pdf"
    elif ext in (".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff"):
        extracted = ocr_image_bytes(data)
        if not extracted.strip():
            warnings.append("Imagen procesada con OCR local (offline), pero no se detectó texto legible. Fail-closed: la imagen nunca se envía a la IA.")
            red_text, orig_preview, red_bytes, counts = "", "", b"", {}
        else:
            warnings.append("OCR local (100% offline) aplicado a la imagen — la imagen original nunca salió de tu computadora.")
            red_text, orig_preview, red_bytes, counts = _process_text_bytes(veil, extracted.encode("utf-8"), prof)
        dl_name = f"{base}_ocr_redacted.txt"
        dl_mime = "text/plain; charset=utf-8"
        file_type = "image_ocr"
    elif ext in (".qbo", ".ofx", ".qfx", ".iif"):
        res = process_accounting_bytes(veil, data, filename, profile=prof)
        red_text = res.redacted_text
        orig_preview = res.original_preview
        red_bytes = red_text.encode("utf-8")
        dl_name = f"{base}_redacted.md"
        dl_mime = "text/markdown; charset=utf-8"
        seeded_cols = res.seeded_columns
        counts = res.category_counts
        meta_stripped = res.metadata_stripped
        warnings = res.warnings
        file_type = "accounting"
    else:
        red_text, orig_preview, red_bytes, counts = _process_text_bytes(veil, data, prof)
        dl_name = f"{base}_redacted{ext}"
        dl_mime = "text/plain; charset=utf-8"
        file_type = ext.lstrip(".")

    # Independent outbound Guard check (fail-closed)
    guard = Guard(veil)
    repaired_body, findings = guard.enforce({"messages": [{"role": "user", "content": red_text}]})
    unrepaired = [f for f in findings if not f.repaired and not f.allowed]
    repaired_n = sum(1 for f in findings if f.repaired)
    if unrepaired:
        raise RuntimeError(
            f"Veil Guard fail-closed: blocked {len(unrepaired)} unrepaired sensitive finding(s) in {filename}"
        )
    final_redacted = repaired_body["messages"][0]["content"]
    for f in findings:
        if f.repaired:
            counts[f.kind] = counts.get(f.kind, 0) + 1

    audit = DocumentAudit(
        filename=os.path.basename(filename),
        sha256=digest,
        file_type=file_type,
        profile_id=prof.id,
        timestamp_utc=datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        seeded_columns=seeded_cols,
        category_counts=counts,
        metadata_stripped=meta_stripped,
        warnings=warnings,
        guard_checked=True,
        guard_leaks_remaining=len(unrepaired),
        guard_repaired=repaired_n,
        total_tokens_issued=len(veil.vault.tokens()),
    )
    return ProcessedDocument(
        filename=os.path.basename(filename),
        file_type=file_type,
        sha256=digest,
        redacted_text=final_redacted,
        original_preview=orig_preview,
        redacted_bytes=red_bytes,
        redacted_download_name=dl_name,
        redacted_mime=dl_mime,
        audit=audit,
    )


def process_document_path(
    veil: Veil,
    path: str,
    profile: Profile | None = None,
    manual_columns: set[str] | None = None,
) -> ProcessedDocument:
    with open(path, "rb") as f:
        data = f.read()
    return process_document_bytes(veil, data, os.path.basename(path), profile=profile, manual_columns=manual_columns)
