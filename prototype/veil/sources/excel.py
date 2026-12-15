"""Excel (.xlsx, .xlsm, .xls) local ingestion, metadata stripping, and redaction.

Reads every sheet with evaluated values (data_only=True), cell comments, and
workbook properties. Seeds classified columns into veil's KnownValues so one
person/case/patient keeps a single consistent pseudonym across all sheets and
other uploaded documents, while preserving financial amounts, Chart of Accounts
codes, legal citations, and clinical metrics.

Also produces a clean downloadable redacted .xlsx workbook with all author/company
metadata stripped (Regla 4.4 PR / document hygiene).
"""

from __future__ import annotations

import io
import os
import re
from dataclasses import dataclass, field
from typing import Any

from ..engine import Veil
from ..profiles.rules import Profile, get_profile
from .core import classify_name, classify_values


@dataclass
class SheetData:
    name: str
    headers: list[str]
    rows: list[list[Any]]
    comments: list[tuple[str, str]] = field(default_factory=list)  # (cell_ref, comment_text)


@dataclass
class ExcelResult:
    sheets: list[SheetData]
    redacted_text: str
    original_preview: str
    redacted_xlsx_bytes: bytes
    seeded_columns: list[dict]
    category_counts: dict[str, int]
    metadata_stripped: list[str]
    warnings: list[str]


def _cell_str(v: Any) -> str:
    if v is None:
        return ""
    if hasattr(v, "strftime"):
        # Date / datetime -> ISO date if midnight
        s = v.isoformat(sep=" ")
        return s.removesuffix(" 00:00:00").removesuffix("T00:00:00")
    return str(v)


def _load_xlsx_bytes(data: bytes) -> tuple[list[SheetData], list[str], Any]:
    import openpyxl

    wb = openpyxl.load_workbook(io.BytesIO(data), data_only=True)
    metadata_stripped: list[str] = []
    props = wb.properties
    for attr in ("creator", "lastModifiedBy", "title", "subject", "description", "keywords", "company", "manager"):
        val = getattr(props, attr, None)
        if val:
            metadata_stripped.append(f"xlsx.{attr}")

    sheets: list[SheetData] = []
    for ws in wb.worksheets:
        all_rows = [list(r) for r in ws.iter_rows(values_only=True)]
        # Drop completely empty leading/trailing rows
        non_empty = [r for r in all_rows if any(c is not None and str(c).strip() != "" for c in r)]
        if not non_empty:
            continue
        # Detect header row: first row with >= 2 non-empty string cells (or row 0)
        hdr_idx = 0
        for idx, r in enumerate(non_empty[:5]):
            str_cells = sum(1 for c in r if isinstance(c, str) and c.strip())
            if str_cells >= 2:
                hdr_idx = idx
                break
        raw_headers = non_empty[hdr_idx]
        width = max(len(r) for r in non_empty[hdr_idx:])
        headers = [
            _cell_str(raw_headers[i]).strip() if i < len(raw_headers) and raw_headers[i] is not None else f"Column_{i+1}"
            for i in range(width)
        ]
        # Disambiguate duplicate headers
        seen_h: dict[str, int] = {}
        dedup_headers: list[str] = []
        for h in headers:
            base = h or "Column"
            n = seen_h.get(base, 0) + 1
            seen_h[base] = n
            dedup_headers.append(base if n == 1 else f"{base}_{n}")

        data_rows: list[list[Any]] = []
        for r in non_empty[hdr_idx + 1:]:
            padded = list(r) + [None] * (width - len(r))
            data_rows.append(padded[:width])

        comments: list[tuple[str, str]] = []
        for row in ws.iter_rows():
            for cell in row:
                if cell.comment and cell.comment.text:
                    comments.append((cell.coordinate, cell.comment.text.strip()))

        sheets.append(SheetData(ws.title, dedup_headers, data_rows, comments))
    return sheets, metadata_stripped, wb


def _load_xls_bytes(data: bytes) -> tuple[list[SheetData], list[str], None]:
    import xlrd

    book = xlrd.open_workbook(file_contents=data)
    metadata_stripped: list[str] = []
    if getattr(book, "user_name", None):
        metadata_stripped.append("xls.user_name")
    sheets: list[SheetData] = []
    for sh in book.sheets():
        if sh.nrows == 0:
            continue
        rows = [[sh.cell_value(r, c) for c in range(sh.ncols)] for r in range(sh.nrows)]
        non_empty = [r for r in rows if any(str(c).strip() != "" for c in r)]
        if not non_empty:
            continue
        headers = [str(c).strip() or f"Column_{i+1}" for i, c in enumerate(non_empty[0])]
        sheets.append(SheetData(sh.name, headers, non_empty[1:]))
    return sheets, metadata_stripped, None


def _classify_sheet_columns(sheet: SheetData, profile: Profile, filename: str) -> dict[int, tuple[str, str]]:
    """Map column_index -> (kind, signal). Kind prefixed with 'qi:' for quasi-identifiers."""
    container = f"{os.path.splitext(filename)[0]}.{sheet.name}"
    mapping: dict[int, tuple[str, str]] = {}
    for i, col in enumerate(sheet.headers):
        samples = [_cell_str(r[i]).strip() for r in sheet.rows[:300] if i < len(r) and r[i] is not None and _cell_str(r[i]).strip()]
        if profile.is_safe_column(col):
            continue
        # 1. Profile bilingual column rules (EN/ES/PR)
        pkind = profile.classify_column(col)
        if pkind:
            mapping[i] = (pkind, "profile_name")
            continue
        # 2. Core veil classifier (includes pg_anonymizer dictionary)
        ckind = classify_name(container, col)
        if ckind:
            mapping[i] = (ckind, "core_name")
            continue
        # 3. Value-based sampling (emails, phones, IPs, SSNs, EINs, routing)
        vkind = classify_values(samples, threshold=0.6, min_n=1)
        if vkind:
            mapping[i] = (vkind, "values")
            continue
        if samples:
            # Check profile patterns on sample values (e.g. unnamed column full of SSNs or EINs)
            for pat_kind, rx, check in profile.patterns:
                hits = sum(1 for v in samples[:50] if rx.fullmatch(v) and (check is None or check(v)))
                if hits >= max(1, int(len(samples[:50]) * 0.6)):
                    mapping[i] = (pat_kind, "profile_values")
                    break
            if i in mapping:
                continue
        # 4. Bilingual quasi-identifiers (dob, zip, city, company, job_title)
        qkind = profile.classify_quasi_column(col)
        if qkind:
            mapping[i] = ("qi:" + qkind, "quasi_name")
    return mapping


def _seed_and_redact_sheets(
    veil: Veil,
    sheets: list[SheetData],
    profile: Profile,
    filename: str,
    manual_columns: set[str] | None = None,
) -> tuple[list[dict], dict[str, int], list[list[list[str]]], list[tuple[str, str, str]], str]:
    """Seed all sheets into veil.known first, then redact every cell & comment consistently."""
    manual_cols = {c.strip().lower() for c in (manual_columns or set()) if c.strip()}
    sheet_maps: list[dict[int, tuple[str, str]]] = []
    seeded_columns: list[dict] = []

    # Pass 1: classify & seed into veil.known across all sheets so cross-sheet references match
    for sheet in sheets:
        col_map = _classify_sheet_columns(sheet, profile, filename)
        for i, h in enumerate(sheet.headers):
            if h.strip().lower() in manual_cols and i not in col_map:
                col_map[i] = ("pii", "manual")
        sheet_maps.append(col_map)

        for idx, (kind, signal) in sorted(col_map.items()):
            seeded_columns.append({
                "sheet": sheet.name,
                "column": sheet.headers[idx],
                "kind": kind.removeprefix("qi:"),
                "signal": signal,
            })

        for r_idx, row in enumerate(sheet.rows):
            group = f"{filename}:{sheet.name}:row_{r_idx}"
            # Link to an existing person by email/SSN if already seeded in another sheet
            for idx, (kind, _) in col_map.items():
                if kind in ("email", "ssn", "itin", "mrn") and idx < len(row):
                    val = _cell_str(row[idx]).strip()
                    if val:
                        existing = veil.known.group_of(val)
                        if existing:
                            group = existing
                            break
            parts: dict[str, str] = {}
            for idx, (kind, _) in col_map.items():
                if idx >= len(row):
                    continue
                val = _cell_str(row[idx]).strip()
                if not val:
                    continue
                if kind.startswith("qi:"):
                    veil.known.add_quasi(val, kind[3:], group)
                else:
                    store_kind = "secret" if kind == "pii" else kind
                    veil.known.add(val, store_kind, group)
                    parts.setdefault(store_kind, val)
            if parts.get("first_name") and parts.get("last_name"):
                veil.known.add(f"{parts['first_name']} {parts['last_name']}", "name", group)

    # Pass 2: redact every sheet cell-by-cell and comment-by-comment
    counts: dict[str, int] = {}
    redacted_sheets: list[list[list[str]]] = []
    redacted_comments: list[tuple[str, str, str]] = []
    preview_parts: list[str] = []

    for sheet, col_map in zip(sheets, sheet_maps):
        out_rows: list[list[str]] = []
        preview_lines = [f"### Sheet: {sheet.name}", "| " + " | ".join(sheet.headers) + " |", "| " + " | ".join("---" for _ in sheet.headers) + " |"]
        for r_idx, row in enumerate(sheet.rows):
            group = f"{filename}:{sheet.name}:row_{r_idx}"
            for idx, (kind, _) in col_map.items():
                if kind in ("email", "ssn", "itin", "mrn") and idx < len(row):
                    val = _cell_str(row[idx]).strip()
                    if val and veil.known.group_of(val):
                        group = veil.known.group_of(val) or group
                        break
            out_row: list[str] = []
            raw_cells: list[str] = []
            for c_idx, raw_val in enumerate(row):
                s = _cell_str(raw_val).strip()
                raw_cells.append(s.replace("|", "\\|"))
                if not s:
                    out_row.append("")
                    continue
                if c_idx in col_map:
                    kind, _ = col_map[c_idx]
                    if kind.startswith("qi:"):
                        qkind = kind[3:]
                        if profile.redact_quasi or veil.quasi_mode == "redact":
                            tok = veil.vault.token_for(qkind, s, None)
                            counts[qkind] = counts.get(qkind, 0) + 1
                            out_row.append(tok)
                        else:
                            out_row.append(s)
                    else:
                        store_kind = "secret" if kind == "pii" else kind
                        tok = veil.vault.token_for(store_kind, s, group)
                        counts[store_kind] = counts.get(store_kind, 0) + 1
                        out_row.append(tok)
                else:
                    # Free-text / unclassified cell: preserve pure numbers/amounts, scan everything else
                    if isinstance(raw_val, (int, float)) and not isinstance(raw_val, bool):
                        out_row.append(s)
                    else:
                        red, c_map = veil.redact_with_counts(s, free_text=True)
                        for k, v in c_map.items():
                            counts[k] = counts.get(k, 0) + v
                        out_row.append(red)
            out_rows.append(out_row)
            if r_idx < 50:
                preview_lines.append("| " + " | ".join(raw_cells) + " |")
        redacted_sheets.append(out_rows)
        if len(sheet.rows) > 50:
            preview_lines.append(f"... ({len(sheet.rows) - 50} more rows)")
        preview_parts.append("\n".join(preview_lines))

        for coord, text in sheet.comments:
            red_c, c_map = veil.redact_with_counts(text, free_text=True)
            for k, v in c_map.items():
                counts[k] = counts.get(k, 0) + v
            redacted_comments.append((sheet.name, coord, red_c))

    return seeded_columns, counts, redacted_sheets, redacted_comments, "\n\n".join(preview_parts)


def _build_redacted_xlsx(sheets: list[SheetData], redacted_sheets: list[list[list[str]]]) -> bytes:
    import openpyxl

    out_wb = openpyxl.Workbook()
    # Strip default metadata completely
    out_wb.properties.creator = "Veil Privacy Shield"
    out_wb.properties.lastModifiedBy = ""
    out_wb.properties.title = ""
    out_wb.properties.subject = ""
    out_wb.properties.description = ""
    out_wb.properties.company = ""

    # Remove default sheet if we have sheets to write
    if sheets:
        out_wb.remove(out_wb.active)
    for sheet, rows in zip(sheets, redacted_sheets):
        ws = out_wb.create_sheet(title=sheet.name[:31])
        ws.append(sheet.headers)
        for r in rows:
            ws.append(r)

    buf = io.BytesIO()
    out_wb.save(buf)
    return buf.getvalue()


def _format_markdown(sheets: list[SheetData], redacted_sheets: list[list[list[str]]], comments: list[tuple[str, str, str]]) -> str:
    blocks: list[str] = []
    for sheet, rows in zip(sheets, redacted_sheets):
        lines = [
            f"### Sheet: {sheet.name} ({len(rows)} rows)",
            "| " + " | ".join(h.replace("|", "\\|") for h in sheet.headers) + " |",
            "| " + " | ".join("---" for _ in sheet.headers) + " |",
        ]
        for r in rows:
            lines.append("| " + " | ".join(c.replace("|", "\\|").replace("\n", " ") for c in r) + " |")
        blocks.append("\n".join(lines))
    if comments:
        c_lines = ["### Cell Comments (Redacted)"]
        for sh, coord, txt in comments:
            c_lines.append(f"- `{sh}!{coord}`: {txt}")
        blocks.append("\n".join(c_lines))
    return "\n\n".join(blocks)


def process_excel_bytes(
    veil: Veil,
    data: bytes,
    filename: str,
    profile: Profile | None = None,
    manual_columns: set[str] | None = None,
) -> ExcelResult:
    """Ingest, seed, redact, strip metadata, and rebuild a clean redacted Excel file."""
    prof = profile or veil.profile or get_profile("max")
    ext = os.path.splitext(filename)[1].lower()
    warnings: list[str] = []

    if ext == ".xls":
        sheets, meta_stripped, _ = _load_xls_bytes(data)
    else:
        sheets, meta_stripped, _ = _load_xlsx_bytes(data)

    if not sheets:
        warnings.append("No non-empty worksheets found in workbook.")
        return ExcelResult([], "", "", _build_redacted_xlsx([], []), [], {}, meta_stripped, warnings)

    seeded_cols, counts, red_sheets, red_comments, orig_preview = _seed_and_redact_sheets(
        veil, sheets, prof, filename, manual_columns=manual_columns
    )
    red_text = _format_markdown(sheets, red_sheets, red_comments)
    red_xlsx = _build_redacted_xlsx(sheets, red_sheets)
    return ExcelResult(
        sheets=sheets,
        redacted_text=red_text,
        original_preview=orig_preview,
        redacted_xlsx_bytes=red_xlsx,
        seeded_columns=seeded_cols,
        category_counts=counts,
        metadata_stripped=meta_stripped,
        warnings=warnings,
    )


def seed_excel(known, path: str, profile: Profile | None = None):
    """CLI/Seeder compatibility helper: seed an Excel file directly into KnownValues."""
    from .core import Field, Report

    prof = profile or get_profile("max")
    with open(path, "rb") as f:
        data = f.read()
    ext = os.path.splitext(path)[1].lower()
    sheets, _, _ = _load_xls_bytes(data) if ext == ".xls" else _load_xlsx_bytes(data)
    report = Report()
    before = len(known)
    fname = os.path.basename(path)
    for sheet in sheets:
        col_map = _classify_sheet_columns(sheet, prof, fname)
        fields_by_idx: dict[int, Field] = {}
        for idx, (kind, signal) in sorted(col_map.items()):
            f_obj = Field(f"{fname}.{sheet.name}", sheet.headers[idx], kind, signal)
            fields_by_idx[idx] = f_obj
            report.fields.append(f_obj)
        for r_idx, row in enumerate(sheet.rows):
            group = f"{fname}:{sheet.name}:row_{r_idx}"
            parts: dict[str, str] = {}
            for idx, (kind, _) in col_map.items():
                if idx >= len(row):
                    continue
                val = _cell_str(row[idx]).strip()
                if not val:
                    continue
                if kind.startswith("qi:"):
                    known.add_quasi(val, kind[3:], group)
                else:
                    store_kind = "secret" if kind == "pii" else kind
                    n = len(known)
                    known.add(val, store_kind, group)
                    fields_by_idx[idx].values += len(known) - n
                    parts.setdefault(store_kind, val)
            if parts.get("first_name") and parts.get("last_name"):
                known.add(f"{parts['first_name']} {parts['last_name']}", "name", group)
    report.added = len(known) - before
    return report
