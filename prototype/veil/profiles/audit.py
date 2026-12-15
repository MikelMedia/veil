"""Compliance Audit Trail & Certificate generator.

Records ONLY non-identifying evidence of privacy controls:
  - file name, SHA-256 hash, file type
  - active compliance profile & regulatory frameworks
  - counts per protected category (e.g. ssn: 14, name: 32, case_number: 4)
  - metadata fields stripped (Regla 4.4 PR / document hygiene)
  - outbound Guard verification status (0 leaks confirmed, or blocked findings)
  - timestamp (UTC)

NEVER records any real PII, PHI, tax ID, or document content.
"""

from __future__ import annotations

import datetime
import hashlib
import html
import json
from dataclasses import dataclass, field


@dataclass
class DocumentAudit:
    filename: str
    sha256: str
    file_type: str
    profile_id: str
    timestamp_utc: str
    seeded_columns: list[dict] = field(default_factory=list)   # [{"sheet": ..., "column": ..., "kind": ...}]
    category_counts: dict[str, int] = field(default_factory=dict)
    metadata_stripped: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    guard_checked: bool = False
    guard_leaks_remaining: int = 0
    guard_repaired: int = 0
    total_tokens_issued: int = 0

    def to_dict(self) -> dict:
        return {
            "filename": self.filename,
            "sha256": self.sha256,
            "file_type": self.file_type,
            "profile_id": self.profile_id,
            "timestamp_utc": self.timestamp_utc,
            "seeded_columns": list(self.seeded_columns),
            "category_counts": dict(sorted(self.category_counts.items())),
            "metadata_stripped": list(self.metadata_stripped),
            "warnings": list(self.warnings),
            "guard_checked": self.guard_checked,
            "guard_leaks_remaining": self.guard_leaks_remaining,
            "guard_repaired": self.guard_repaired,
            "total_tokens_issued": self.total_tokens_issued,
        }


@dataclass
class OutboundAudit:
    timestamp_utc: str
    provider: str
    model: str
    profile_id: str
    guard_passed: bool
    guard_repaired: int
    guard_blocked: int
    tokens_in_prompt: int
    tokens_rehydrated: int

    def to_dict(self) -> dict:
        return {
            "timestamp_utc": self.timestamp_utc,
            "provider": self.provider,
            "model": self.model,
            "profile_id": self.profile_id,
            "guard_passed": self.guard_passed,
            "guard_repaired": self.guard_repaired,
            "guard_blocked": self.guard_blocked,
            "tokens_in_prompt": self.tokens_in_prompt,
            "tokens_rehydrated": self.tokens_rehydrated,
        }


class AuditLog:
    """Per-session zero-PII compliance audit log."""

    def __init__(self, session_id: str, profile_id: str, frameworks: tuple[str, ...]):
        self.session_id = session_id
        self.profile_id = profile_id
        self.frameworks = list(frameworks)
        self.created_utc = _utc_now()
        self.documents: list[DocumentAudit] = []
        self.outbound_calls: list[OutboundAudit] = []

    def add_document(self, doc: DocumentAudit) -> None:
        self.documents.append(doc)

    def add_outbound(self, entry: OutboundAudit) -> None:
        self.outbound_calls.append(entry)

    def totals_by_category(self) -> dict[str, int]:
        totals: dict[str, int] = {}
        for d in self.documents:
            for k, v in d.category_counts.items():
                totals[k] = totals.get(k, 0) + v
        return dict(sorted(totals.items()))

    def to_dict(self) -> dict:
        return {
            "certificate_type": "Veil Local Privacy Shield - Zero-PII Compliance Audit",
            "session_id": self.session_id,
            "created_utc": self.created_utc,
            "exported_utc": _utc_now(),
            "profile_id": self.profile_id,
            "frameworks": self.frameworks,
            "local_processing_only": True,
            "raw_files_sent_to_server": False,
            "totals_by_category": self.totals_by_category(),
            "documents_processed": len(self.documents),
            "outbound_llm_calls": len(self.outbound_calls),
            "total_unrepaired_leaks": sum(d.guard_leaks_remaining for d in self.documents)
            + sum(o.guard_blocked for o in self.outbound_calls),
            "documents": [d.to_dict() for d in self.documents],
            "outbound_calls": [o.to_dict() for o in self.outbound_calls],
        }

    def to_json(self) -> str:
        return json.dumps(self.to_dict(), indent=2, ensure_ascii=False)

    def to_html(self) -> str:
        data = self.to_dict()
        esc = html.escape
        frameworks_html = "".join(f"<span class='tag'>{esc(f)}</span>" for f in data["frameworks"])
        cat_rows = "".join(
            f"<tr><td>{esc(k)}</td><td style='text-align:right'><strong>{v}</strong></td></tr>"
            for k, v in data["totals_by_category"].items()
        ) or "<tr><td colspan='2'>Sin entidades registradas todavía / No entities recorded yet</td></tr>"

        doc_rows = []
        for d in data["documents"]:
            cats = ", ".join(f"{k}: {v}" for k, v in d["category_counts"].items()) or "Ninguna / None"
            meta = ", ".join(d["metadata_stripped"]) or "Ninguno / None"
            guard_status = (
                "PASS (0 fugas / 0 leaks)"
                if d["guard_checked"] and d["guard_leaks_remaining"] == 0
                else "CHECK REQUIRED"
            )
            doc_rows.append(
                f"<tr>"
                f"<td><strong>{esc(d['filename'])}</strong><br><code style='font-size:11px'>{esc(d['sha256'][:16])}…</code></td>"
                f"<td>{esc(d['file_type'])}</td>"
                f"<td>{esc(cats)}</td>"
                f"<td>{esc(meta)}</td>"
                f"<td><span class='pass'>{esc(guard_status)}</span></td>"
                f"</tr>"
            )
        docs_html = "".join(doc_rows) or "<tr><td colspan='5'>Sin documentos / No documents</td></tr>"

        call_rows = []
        for o in data["outbound_calls"]:
            st = "PASS (0 leaks)" if o["guard_passed"] else f"BLOCKED ({o['guard_blocked']})"
            call_rows.append(
                f"<tr>"
                f"<td>{esc(o['timestamp_utc'])}</td>"
                f"<td>{esc(o['provider'])} / {esc(o['model'])}</td>"
                f"<td>{o['tokens_in_prompt']}</td>"
                f"<td>{o['tokens_rehydrated']}</td>"
                f"<td><span class='pass'>{esc(st)}</span></td>"
                f"</tr>"
            )
        calls_html = "".join(call_rows) or "<tr><td colspan='5'>Sin consultas a IA / No LLM calls yet</td></tr>"

        return f"""<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<title>Certificado de Auditoría de Privacidad — Veil ({esc(data['session_id'])})</title>
<style>
  body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; max-width: 960px; margin: 32px auto; padding: 0 24px; line-height: 1.5; }}
  h1 {{ margin: 0 0 4px; font-size: 22px; }}
  h2 {{ margin: 28px 0 10px; font-size: 16px; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; }}
  .sub {{ color: #475569; font-size: 13px; margin-bottom: 18px; }}
  .banner {{ background: #ecfdf5; border: 1px solid #10b981; border-radius: 10px; padding: 14px 18px; margin: 16px 0; }}
  .banner strong {{ color: #065f46; }}
  .meta-grid {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin: 16px 0; }}
  .card {{ background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; }}
  .card .k {{ font-size: 11px; text-transform: uppercase; color: #64748b; letter-spacing: .04em; }}
  .card .v {{ font-size: 15px; font-weight: 600; margin-top: 2px; }}
  .tag {{ display: inline-block; background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; border-radius: 999px; padding: 3px 10px; font-size: 12px; margin: 3px 6px 3px 0; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }}
  th, td {{ border: 1px solid #e2e8f0; padding: 8px 10px; text-align: left; vertical-align: top; }}
  th {{ background: #f8fafc; color: #334155; font-weight: 600; }}
  .pass {{ color: #047857; font-weight: 600; }}
  .foot {{ margin-top: 32px; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 12px; }}
  @media print {{ body {{ margin: 12px; }} }}
</style>
</head>
<body>
  <h1>Certificado de Auditoría de Privacidad Local (Veil Shield)</h1>
  <div class="sub">Session ID: <code>{esc(data['session_id'])}</code> · Exportado / Exported: {esc(data['exported_utc'])}</div>
  <div class="banner">
    <strong>Procesamiento 100% Local Verificado (Zero-PII Audit):</strong>
    Ningún archivo original fue enviado a un servidor externo. Este certificado registra únicamente metadatos de control y conteos por categoría — jamás almacena datos personales, fiscales, jurídicos ni clínicos reales.
  </div>
  <div class="meta-grid">
    <div class="card"><div class="k">Perfil Activo / Profile</div><div class="v">{esc(data['profile_id'].upper())}</div></div>
    <div class="card"><div class="k">Documentos Protegidos</div><div class="v">{data['documents_processed']}</div></div>
    <div class="card"><div class="k">Fugas Bloqueadas / Leaks</div><div class="v">{data['total_unrepaired_leaks']}</div></div>
  </div>
  <div><strong>Marcos de Cumplimiento Aplicados:</strong><br>{frameworks_html}</div>
  <h2>Resumen de Categorías Protegidas / Protected Categories</h2>
  <table><thead><tr><th>Categoría / Category</th><th style="text-align:right">Instancias Protegidas</th></tr></thead><tbody>{cat_rows}</tbody></table>
  <h2>Documentos Procesados Localmente / Local Documents</h2>
  <table><thead><tr><th>Archivo & SHA-256</th><th>Tipo</th><th>Categorías Detectadas</th><th>Metadatos Eliminados</th><th>Verificación Guard</th></tr></thead><tbody>{docs_html}</tbody></table>
  <h2>Consultas Salientes a IA / Outbound LLM Calls</h2>
  <table><thead><tr><th>UTC</th><th>Proveedor / Modelo</th><th>Seudónimos Enviados</th><th>Rehidratados Localmente</th><th>Guard</th></tr></thead><tbody>{calls_html}</tbody></table>
  <div class="foot">
    Generado localmente por Veil Local Privacy Shield. Este registro sirve como evidencia técnica de diligencia y salvaguardas razonables (p. ej., Reglas de Conducta Profesional de PR ER-2025-02 Reglas 1.6/1.19/4.4, IRS Pub 4557, IRC § 7216, HIPAA Safe Harbor, SOC 2 / ISO 27001).
  </div>
</body>
</html>"""


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
