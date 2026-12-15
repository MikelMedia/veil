"""Word (.docx) local ingestion, metadata stripping (Regla 4.4 PR), and redaction.

Reads paragraphs, tables, headers, and footers. Detects embedded metadata
(author, last_modified_by, company, comments, tracked changes), strips metadata
completely in the redacted .docx export, seeds tabular cells + labeled legal/CPA/
medical fields into veil.known, and redacts all text deterministically.
"""

from __future__ import annotations

import io
import zipfile
from dataclasses import dataclass

from ..engine import Veil
from ..profiles.rules import Profile, get_profile


@dataclass
class DocxResult:
    redacted_text: str
    original_preview: str
    redacted_docx_bytes: bytes
    seeded_columns: list[dict]
    category_counts: dict[str, int]
    metadata_stripped: list[str]
    warnings: list[str]


def _inspect_xml_hygiene(data: bytes) -> tuple[list[str], list[str]]:
    """Detect comments and tracked changes (w:ins / w:del) in the raw OOXML zip."""
    meta: list[str] = []
    warnings: list[str] = []
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            names = set(zf.namelist())
            if "word/comments.xml" in names:
                meta.append("docx.comments")
                warnings.append("Document contained embedded Word comments; stripped from redacted export.")
            if "word/document.xml" in names:
                xml = zf.read("word/document.xml").decode("utf-8", errors="ignore")
                if "<w:ins " in xml or "<w:del " in xml:
                    meta.append("docx.track_changes")
                    warnings.append("Document contained tracked changes (Control de Cambios); review before external sharing (Regla 4.4 PR).")
    except zipfile.BadZipFile:
        pass
    return meta, warnings


def process_docx_bytes(
    veil: Veil,
    data: bytes,
    filename: str,
    profile: Profile | None = None,
) -> DocxResult:
    import docx

    prof = profile or veil.profile or get_profile("max")
    doc = docx.Document(io.BytesIO(data))

    metadata_stripped, warnings = _inspect_xml_hygiene(data)
    cp = doc.core_properties
    for attr in ("author", "last_modified_by", "title", "subject", "keywords", "comments", "category"):
        if getattr(cp, attr, None):
            metadata_stripped.append(f"docx.{attr}")
            setattr(cp, attr, "")
    cp.author = "Veil Privacy Shield"

    counts: dict[str, int] = {}
    seeded_columns: list[dict] = []
    orig_blocks: list[str] = []
    red_blocks: list[str] = []

    # Pass 1: seed any structured tables first so names/IDs in tables are also caught in prose
    for t_idx, table in enumerate(doc.tables):
        if len(table.rows) < 2:
            continue
        headers = [c.text.strip() for c in table.rows[0].cells]
        col_kinds: dict[int, str] = {}
        for i, h in enumerate(headers):
            k = prof.classify_column(h)
            if k:
                col_kinds[i] = k
                seeded_columns.append({"sheet": f"Table_{t_idx+1}", "column": h, "kind": k, "signal": "profile_name"})
            else:
                qk = prof.classify_quasi_column(h)
                if qk:
                    col_kinds[i] = "qi:" + qk
                    seeded_columns.append({"sheet": f"Table_{t_idx+1}", "column": h, "kind": qk, "signal": "quasi_name"})
        for r_idx, row in enumerate(table.rows[1:]):
            group = f"{filename}:table_{t_idx}:row_{r_idx}"
            for i, kind in col_kinds.items():
                if i < len(row.cells):
                    val = row.cells[i].text.strip()
                    if not val:
                        continue
                    if kind.startswith("qi:"):
                        veil.known.add_quasi(val, kind[3:], group)
                    else:
                        veil.known.add(val, kind, group)

    # Also seed labeled values found in paragraphs so later mentions (e.g. only last name or case no) are linked
    all_raw_paras = [p.text for p in doc.paragraphs if p.text.strip()]
    for p_text in all_raw_paras:
        for span in prof.scan_text(p_text):
            if span.kind in ("name", "party", "dependent", "case_number", "ssn", "itin", "ein", "mrn", "policy_number", "catastro", "deed_number"):
                veil.known.add(span.value, span.kind)

    # Pass 2: redact headers & footers
    for sec in doc.sections:
        for hf in (sec.header, sec.footer):
            if hf is None:
                continue
            for p in hf.paragraphs:
                if p.text.strip():
                    red, c_map = veil.redact_with_counts(p.text, free_text=True)
                    for k, v in c_map.items():
                        counts[k] = counts.get(k, 0) + v
                    p.text = red

    # Redact body paragraphs
    for p in doc.paragraphs:
        txt = p.text
        if not txt.strip():
            continue
        orig_blocks.append(txt)
        red, c_map = veil.redact_with_counts(txt, free_text=True)
        for k, v in c_map.items():
            counts[k] = counts.get(k, 0) + v
        p.text = red
        red_blocks.append(red)

    # Redact tables
    for t_idx, table in enumerate(doc.tables):
        headers = [c.text.strip() for c in table.rows[0].cells] if table.rows else []
        col_kinds: dict[int, str] = {}
        for i, h in enumerate(headers):
            k = prof.classify_column(h)
            if k:
                col_kinds[i] = k
            else:
                qk = prof.classify_quasi_column(h)
                if qk:
                    col_kinds[i] = "qi:" + qk

        orig_t_lines: list[str] = []
        red_t_lines: list[str] = []
        for r_idx, row in enumerate(table.rows):
            o_cells: list[str] = []
            r_cells: list[str] = []
            group = f"{filename}:table_{t_idx}:row_{r_idx}"
            for c_idx, cell in enumerate(row.cells):
                raw_c = cell.text.strip()
                o_cells.append(raw_c.replace("|", "\\|").replace("\n", " "))
                if r_idx > 0 and c_idx in col_kinds and raw_c:
                    kind = col_kinds[c_idx]
                    if kind.startswith("qi:"):
                        qkind = kind[3:]
                        tok = veil.vault.token_for(qkind, raw_c, None) if prof.redact_quasi else raw_c
                        if tok != raw_c:
                            counts[qkind] = counts.get(qkind, 0) + 1
                    else:
                        tok = veil.vault.token_for(kind, raw_c, group)
                        counts[kind] = counts.get(kind, 0) + 1
                    cell.text = tok
                    r_cells.append(tok)
                else:
                    red_c, c_map = veil.redact_with_counts(raw_c, free_text=True)
                    for k, v in c_map.items():
                        counts[k] = counts.get(k, 0) + v
                    if red_c != raw_c:
                        cell.text = red_c
                    r_cells.append(red_c.replace("|", "\\|").replace("\n", " "))
            orig_t_lines.append("| " + " | ".join(o_cells) + " |")
            red_t_lines.append("| " + " | ".join(r_cells) + " |")
            if r_idx == 0:
                sep = "| " + " | ".join("---" for _ in o_cells) + " |"
                orig_t_lines.append(sep)
                red_t_lines.append(sep)
        if red_t_lines:
            orig_blocks.append("\n".join(orig_t_lines))
            red_blocks.append("\n".join(red_t_lines))

    buf = io.BytesIO()
    doc.save(buf)
    return DocxResult(
        redacted_text="\n\n".join(red_blocks),
        original_preview="\n\n".join(orig_blocks)[:15000],
        redacted_docx_bytes=buf.getvalue(),
        seeded_columns=seeded_columns,
        category_counts=counts,
        metadata_stripped=metadata_stripped,
        warnings=warnings,
    )
