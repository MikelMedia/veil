"""Accounting & banking file ingestor: OFX, QBO, QFX (bank/QuickBooks exports) and IIF.

Seeds bank account IDs, routing/bank IDs, and payee/customer/vendor names while
preserving transaction dates, transaction types, and exact monetary amounts so
CPAs and accountants can reconcile accounts safely with AI.
"""

from __future__ import annotations

import csv
import io
import os
import re
from dataclasses import dataclass

from ..engine import Veil
from ..profiles.rules import Profile, get_profile


@dataclass
class AccountingResult:
    redacted_text: str
    original_preview: str
    seeded_columns: list[dict]
    category_counts: dict[str, int]
    metadata_stripped: list[str]
    warnings: list[str]


_OFX_TAG = re.compile(r"<([A-Z0-9_.]+)>([^<\r\n]+)")


def _parse_ofx(text: str) -> tuple[dict[str, str], list[dict[str, str]]]:
    acct_info: dict[str, str] = {}
    for tag in ("BANKID", "ACCTID", "ACCTTYPE", "ORG", "CURDEF"):
        m = re.search(rf"<{tag}>([^<\r\n]+)", text, re.I)
        if m:
            acct_info[tag] = m.group(1).strip()

    txns: list[dict[str, str]] = []
    blocks = re.split(r"<STMTTRN>", text, flags=re.I)[1:]
    for blk in blocks:
        end = re.search(r"</STMTTRN>", blk, re.I)
        body = blk[: end.start()] if end else blk
        row: dict[str, str] = {}
        for m in _OFX_TAG.finditer(body):
            row[m.group(1).upper()] = m.group(2).strip()
        if row:
            txns.append(row)
    return acct_info, txns


def _process_ofx(veil: Veil, text: str, filename: str) -> AccountingResult:
    acct_info, txns = _parse_ofx(text)
    counts: dict[str, int] = {}
    seeded_columns: list[dict] = []
    meta_stripped: list[str] = []

    if acct_info.get("ACCTID"):
        veil.known.add(acct_info["ACCTID"], "bank_account", f"{filename}:acct")
        seeded_columns.append({"sheet": "OFX_Header", "column": "ACCTID", "kind": "bank_account", "signal": "ofx_tag"})
    if acct_info.get("BANKID"):
        veil.known.add(acct_info["BANKID"], "routing", f"{filename}:acct")
        seeded_columns.append({"sheet": "OFX_Header", "column": "BANKID", "kind": "routing", "signal": "ofx_tag"})

    # Seed payee names (individual names or account holders)
    for i, t in enumerate(txns):
        name = t.get("NAME", "")
        if name:
            veil.known.add(name, "name", f"{filename}:txn_{i}")

    headers = ["Date", "Type", "Amount", "Payee (NAME)", "Memo", "Check/Ref"]
    orig_lines = [
        f"### Bank Export ({acct_info.get('ACCTTYPE', 'ACCOUNT')} — ACCTID: {acct_info.get('ACCTID', 'N/A')}, BANKID: {acct_info.get('BANKID', 'N/A')})",
        "| " + " | ".join(headers) + " |",
        "| " + " | ".join("---" for _ in headers) + " |",
    ]
    red_acct = veil.vault.token_for("bank_account", acct_info["ACCTID"], f"{filename}:acct") if acct_info.get("ACCTID") else "N/A"
    if acct_info.get("ACCTID"):
        counts["bank_account"] = counts.get("bank_account", 0) + 1
    red_bank = veil.vault.token_for("routing", acct_info["BANKID"], f"{filename}:acct") if acct_info.get("BANKID") else "N/A"
    if acct_info.get("BANKID"):
        counts["routing"] = counts.get("routing", 0) + 1

    red_lines = [
        f"### Bank Export ({acct_info.get('ACCTTYPE', 'ACCOUNT')} — Account: {red_acct}, Routing: {red_bank}, Currency: {acct_info.get('CURDEF', 'USD')})",
        "| " + " | ".join(headers) + " |",
        "| " + " | ".join("---" for _ in headers) + " |",
    ]

    for i, t in enumerate(txns):
        dt = t.get("DTPOSTED", "")[:8]
        if len(dt) == 8 and dt.isdigit():
            dt = f"{dt[:4]}-{dt[4:6]}-{dt[6:8]}"
        ttype = t.get("TRNTYPE", "")
        amt = t.get("TRNAMT", "")  # Monetary amount preserved intact!
        raw_name = t.get("NAME", "")
        raw_memo = t.get("MEMO", "")
        ref = t.get("CHECKNUM") or t.get("REFNUM") or ""

        orig_lines.append(f"| {dt} | {ttype} | {amt} | {raw_name} | {raw_memo} | {ref} |")

        if raw_name:
            red_name = veil.vault.token_for("name", raw_name, f"{filename}:txn_{i}")
            counts["name"] = counts.get("name", 0) + 1
        else:
            red_name = ""

        red_memo, c_map = veil.redact_with_counts(raw_memo, free_text=True) if raw_memo else ("", {})
        for k, v in c_map.items():
            counts[k] = counts.get(k, 0) + v

        red_lines.append(
            f"| {dt} | {ttype} | {amt} | {red_name} | {red_memo.replace('|', '/')} | {ref} |"
        )

    return AccountingResult(
        redacted_text="\n".join(red_lines),
        original_preview="\n".join(orig_lines[:60]),
        seeded_columns=seeded_columns,
        category_counts=counts,
        metadata_stripped=meta_stripped,
        warnings=[],
    )


def _process_iif(veil: Veil, text: str, filename: str, profile: Profile) -> AccountingResult:
    """Parse QuickBooks Desktop .IIF tab-delimited sections."""
    counts: dict[str, int] = {}
    seeded_columns: list[dict] = []
    orig_lines: list[str] = []
    red_lines: list[str] = []

    reader = csv.reader(io.StringIO(text), delimiter="\t")
    headers_by_tag: dict[str, list[str]] = {}
    for row in reader:
        if not row:
            continue
        tag = row[0].strip()
        if tag.startswith("!"):
            key = tag[1:]
            headers_by_tag[key] = row[1:]
            orig_lines.append("\t".join(row))
            red_lines.append("\t".join(row))
            for h in row[1:]:
                k = profile.classify_column(h)
                if k:
                    seeded_columns.append({"sheet": key, "column": h, "kind": k, "signal": "profile_name"})
            continue

        orig_lines.append("\t".join(row))
        cols = headers_by_tag.get(tag, [])
        out_row = [tag]
        for idx, val in enumerate(row[1:]):
            col_name = cols[idx] if idx < len(cols) else ""
            if col_name and not profile.is_safe_column(col_name):
                kind = profile.classify_column(col_name)
                if kind and val.strip():
                    veil.known.add(val.strip(), kind)
                    tok = veil.vault.token_for(kind, val.strip())
                    counts[kind] = counts.get(kind, 0) + 1
                    out_row.append(tok)
                    continue
            red_val, cmap = veil.redact_with_counts(val, free_text=True)
            for k, v in cmap.items():
                counts[k] = counts.get(k, 0) + v
            out_row.append(red_val)
        red_lines.append("\t".join(out_row))

    return AccountingResult(
        redacted_text="\n".join(red_lines),
        original_preview="\n".join(orig_lines[:80]),
        seeded_columns=seeded_columns,
        category_counts=counts,
        metadata_stripped=[],
        warnings=[],
    )


def process_accounting_bytes(
    veil: Veil,
    data: bytes,
    filename: str,
    profile: Profile | None = None,
) -> AccountingResult:
    prof = profile or veil.profile or get_profile("cpa")
    ext = os.path.splitext(filename)[1].lower()
    text = data.decode("utf-8", errors="replace")
    if ext == ".iif":
        return _process_iif(veil, text, filename, prof)
    return _process_ofx(veil, text, filename)
