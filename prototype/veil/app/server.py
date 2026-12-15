"""Local-only FastAPI server for Veil Local Privacy Shield.

Binds strictly to 127.0.0.1. Every client/case/patient session gets an isolated
in-memory Vault, KnownValues index, Guard verifier, and zero-PII AuditLog.
"""

from __future__ import annotations

import datetime
import os
import secrets
import threading
import webbrowser
from dataclasses import dataclass, field
from typing import Any

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, Response
from pydantic import BaseModel

from ..detect import KnownValues
from ..engine import Veil
from ..guard import Guard
from ..profiles import AuditLog, OutboundAudit, Profile, get_profile, list_profiles
from ..sources.documents import SUPPORTED_EXTENSIONS, ProcessedDocument, process_document_bytes
from ..vault import Vault
from .llm import call_llm, list_providers_status, save_api_key, save_provider_config, test_provider_connection


STATIC_DIR = os.path.join(os.path.dirname(__file__), "static")


CATEGORY_CATALOG: dict[str, dict[str, str]] = {
    "name": {"es": "Nombres y Personas", "en": "Names & People", "law": "Regla 1.6 PR · HIPAA · IRS 7216 · SOC 2"},
    "first_name": {"es": "Primer Nombre", "en": "First Name", "law": "Regla 1.6 PR · HIPAA · IRS 7216"},
    "last_name": {"es": "Apellidos", "en": "Last Name", "law": "Regla 1.6 PR · HIPAA · IRS 7216"},
    "ssn": {"es": "Seguro Social (SSN)", "en": "Social Security (SSN)", "law": "IRS Pub 4557 · IRC § 7216 · HIPAA · SOC 2"},
    "itin": {"es": "ITIN Contribuyente", "en": "Taxpayer ITIN", "law": "IRS Pub 4557 · IRC § 7216"},
    "ein": {"es": "EIN / Seguro Patronal", "en": "EIN / Employer ID", "law": "IRS Pub 4557 · Hacienda PR · GLBA"},
    "ptin": {"es": "PTIN / Especialista", "en": "PTIN / Preparer ID", "law": "IRS Pub 4557"},
    "merchant_reg": {"es": "Registro de Comerciante PR", "en": "PR Merchant Reg.", "law": "Hacienda PR · IRC § 7216"},
    "tax_form_id": {"es": "Número de Planilla / Confirmación SURI", "en": "Tax Filing / SURI Confirmation ID", "law": "Hacienda PR · IRS Pub 4557 · IRC § 7216"},
    "address": {"es": "Direcciones Residenciales", "en": "Residential Addresses", "law": "HIPAA Safe Harbor · Regla 1.6 PR · GLBA"},
    "phone": {"es": "Teléfonos / Celulares", "en": "Phone Numbers", "law": "HIPAA · Regla 1.6 PR · SOC 2"},
    "email": {"es": "Correos Electrónicos", "en": "Email Addresses", "law": "HIPAA · Regla 1.6 PR · SOC 2"},
    "dob": {"es": "Fecha de Nacimiento", "en": "Date of Birth", "law": "HIPAA Safe Harbor · IRS Pub 4557"},
    "dependent": {"es": "Dependientes / Cónyuge / Familia", "en": "Dependents / Spouse", "law": "IRC § 7216 · Regla 1.6 PR · HIPAA"},
    "marital_status": {"es": "Estado Civil / Filing Status", "en": "Marital / Filing Status", "law": "IRC § 7216 · Notaría PR"},
    "bank_account": {"es": "Cuentas Bancarias", "en": "Bank Accounts", "law": "FINRA · GLBA · FTC Safeguards · SOC 2"},
    "routing": {"es": "Ruta Bancaria (ABA)", "en": "Bank Routing (ABA)", "law": "FINRA · GLBA · FTC Safeguards"},
    "brokerage_account": {"es": "Cuentas de Corretaje", "en": "Brokerage Accounts", "law": "FINRA · SEC · GLBA"},
    "card": {"es": "Tarjetas de Crédito/Débito", "en": "Payment Cards", "law": "PCI-DSS · GLBA · SOC 2"},
    "case_number": {"es": "Número de Caso / Expediente", "en": "Court Case / Docket", "law": "Regla 1.6 y 1.19 PR · ABA 1.6"},
    "party": {"es": "Partes / Testigos / Comparecientes", "en": "Legal Parties / Witnesses", "law": "Regla 1.6 PR · Notaría PR"},
    "deed_number": {"es": "Escritura / Protocolo Notarial", "en": "Notarial Deed / Protocol", "law": "Regla 1.19 PR · Ley Notarial PR"},
    "catastro": {"es": "Catastro / Finca / CRIM", "en": "Property Catastro / CRIM", "law": "Regla 1.6 PR · Notaría PR"},
    "mrn": {"es": "Récord Médico (MRN)", "en": "Medical Record (MRN)", "law": "HIPAA Safe Harbor (45 CFR § 164.514)"},
    "policy_number": {"es": "Póliza / Plan Médico / MBI", "en": "Insurance Policy / MBI", "law": "HIPAA Safe Harbor · HITECH"},
    "medical_date": {"es": "Fechas Clínicas Exactas", "en": "Exact Clinical Dates", "law": "HIPAA Safe Harbor"},
    "id_number": {"es": "Identificación / Licencia / Pasaporte", "en": "Gov ID / License / Passport", "law": "ISO 27001 · SOC 2 · GLBA"},
    "secret": {"es": "Dato Confidencial / Manual", "en": "Confidential / Custom Term", "law": "Protección Manual del Usuario"},
    "city": {"es": "Ciudad / Municipio (Quasi-ID)", "en": "City (Quasi-ID)", "law": "Regla 1.6 Com. [4] PR · HIPAA"},
    "postal_code": {"es": "Código Postal (Quasi-ID)", "en": "ZIP / Postal Code", "law": "HIPAA Safe Harbor · Regla 1.6 PR"},
    "company": {"es": "Empresa / Patrono (Quasi-ID)", "en": "Employer / Company", "law": "Regla 1.6 PR · SOC 2"},
    "job_title": {"es": "Puesto / Cargo (Quasi-ID)", "en": "Job Title", "law": "Regla 1.6 Com. [4] PR"},
}


@dataclass
class ChatTurn:
    role: str
    content_real: str
    content_tokens: str
    provider: str = ""
    model: str = ""
    guard_passed: bool = True
    guard_repaired: int = 0
    tokens_in_prompt: int = 0
    tokens_rehydrated: int = 0
    timestamp_utc: str = ""


@dataclass
class CustomTermEntry:
    term: str
    kind: str
    token: str
    matches: int = 0


@dataclass
class SessionState:
    session_id: str
    profile: Profile
    veil: Veil
    audit: AuditLog
    raw_files: list[tuple[str, bytes]] = field(default_factory=list)  # RAM-only, wiped on reset
    documents: list[ProcessedDocument] = field(default_factory=list)
    custom_terms: list[CustomTermEntry] = field(default_factory=list)
    chat: list[ChatTurn] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)


class CreateSessionReq(BaseModel):
    profile: str = "max"


class SwitchProfileReq(BaseModel):
    profile: str


class CustomTermReq(BaseModel):
    term: str
    kind: str = "name"


class SaveKeyReq(BaseModel):
    provider: str
    api_key: str


class SaveProviderConfigReq(BaseModel):
    provider: str
    base_url: str | None = None
    model: str | None = None
    auth_header: str | None = None


class TestProviderReq(BaseModel):
    provider: str
    base_url: str | None = None
    api_key: str | None = None


class RehydrateReq(BaseModel):
    text: str
    source_name: str = "Thomson Reuters / Plataforma Externa"


class ChatReq(BaseModel):
    message: str
    provider: str = "demo"
    model: str = ""
    base_url: str = ""
    api_key: str = ""
    lang: str = "es"


def _new_session(profile_id: str = "max") -> SessionState:
    prof = get_profile(profile_id)
    sid = secrets.token_hex(8)
    vault = Vault(":memory:", secret=secrets.token_bytes(32))
    known = KnownValues()
    veil = Veil(vault, known, profile=prof)
    audit = AuditLog(sid, prof.id, prof.frameworks)
    return SessionState(session_id=sid, profile=prof, veil=veil, audit=audit)


def _rebuild_session_documents(s: SessionState) -> None:
    """Re-process all RAM-held raw files under the current profile & custom terms so
    both previews AND downloadable redacted files (.xlsx/.docx/.csv/.txt) reflect every change."""
    # Reset KnownValues + AuditLog documents while preserving Vault secret & custom terms
    s.veil.known = KnownValues()
    s.veil._custom_patterns.clear()
    s.veil.profile = s.profile
    if s.profile.redact_quasi:
        s.veil.quasi_mode = "redact"

    for ct in s.custom_terms:
        ct.token = s.veil.add_custom_term(ct.term, kind=ct.kind)
        ct.matches = 0

    s.audit = AuditLog(s.session_id, s.profile.id, s.profile.frameworks)
    new_docs: list[ProcessedDocument] = []
    for fname, raw in s.raw_files:
        doc = process_document_bytes(s.veil, raw, fname, profile=s.profile)
        new_docs.append(doc)
        s.audit.add_document(doc.audit)
    s.documents = new_docs

    # Count how many times each custom term was caught across all original previews
    all_orig = "\n".join(d.original_preview for d in s.documents)
    for ct in s.custom_terms:
        from ..engine import _accent_insensitive_regex
        rx = _accent_insensitive_regex(ct.term)
        ct.matches = len(rx.findall(all_orig))

    # Re-redact existing chat turns so screen-share & history stay protected
    for turn in s.chat:
        turn.content_tokens = s.veil.redact(turn.content_real, free_text=True)


def _system_prompt_for(session: SessionState, lang: str = "es") -> str:
    lang_hint = (
        "Responde en español claro, preciso y estructurado."
        if lang.startswith("es")
        else "Respond in clear, precise, structured English."
    )
    doc_sections: list[str] = []
    budget = 140_000
    used = 0
    for doc in session.documents:
        header = f"\n--- FILE: {doc.filename} ({doc.file_type}) ---\n"
        body = doc.redacted_text
        if used + len(body) > budget:
            remaining = max(0, budget - used)
            body = body[:remaining] + "\n[... truncated for context window ...]"
        doc_sections.append(header + body)
        used += len(body)

    docs_blob = "\n".join(doc_sections) if doc_sections else "(No documents uploaded yet.)"
    return (
        "You are an expert analytical assistant helping a professional (attorney, notary, CPA, physician, or business user).\n"
        "IMPORTANT PRIVACY NOTE: All sensitive identifiers (names, SSNs, EINs, bank accounts, case numbers, MRNs, addresses, etc.) "
        "have been replaced with consistent deterministic pseudonyms (e.g., First_Ab12 Last_Ab12, SSN_ab12, ACCT_ab12, CASE_ab12, MRN_ab12). "
        "Always preserve these exact pseudonym tokens verbatim in your analysis so the user's local software can restore the real values automatically. "
        "Monetary amounts, balances, legal citations, and clinical codes are real and unmasked for accurate analysis.\n"
        f"{lang_hint}\n\n"
        "=== UPLOADED DOCUMENTS (PSEUDONYMIZED) ===\n"
        f"{docs_blob}"
    )


def create_app(llm_caller=None) -> FastAPI:
    app = FastAPI(title="Veil Local Privacy Shield", docs_url=None, redoc_url=None)
    sessions: dict[str, SessionState] = {}
    _llm = llm_caller or call_llm

    def _get_session(sid: str) -> SessionState:
        s = sessions.get(sid)
        if not s:
            raise HTTPException(status_code=404, detail="Session not found")
        return s

    @app.get("/", response_class=HTMLResponse)
    def index() -> HTMLResponse:
        path = os.path.join(STATIC_DIR, "index.html")
        with open(path, encoding="utf-8") as f:
            return HTMLResponse(f.read())

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {"ok": True, "local_only": True, "ocr_enabled": True, "supported_extensions": sorted(SUPPORTED_EXTENSIONS)}

    @app.get("/api/profiles")
    def api_profiles() -> dict[str, Any]:
        return {"profiles": list_profiles(), "categories": CATEGORY_CATALOG}

    @app.get("/api/providers")
    def api_providers() -> dict[str, Any]:
        return {"providers": list_providers_status()}

    @app.post("/api/providers/key")
    def api_save_key(req: SaveKeyReq) -> dict[str, Any]:
        try:
            where = save_api_key(req.provider, req.api_key)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"ok": True, "provider": req.provider, "storage": where, "providers": list_providers_status()}

    @app.post("/api/providers/config")
    def api_save_provider_config(req: SaveProviderConfigReq) -> dict[str, Any]:
        try:
            entry = save_provider_config(req.provider, base_url=req.base_url, model=req.model, auth_header=req.auth_header)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"ok": True, "provider": req.provider, "config": entry, "providers": list_providers_status()}

    @app.post("/api/providers/test")
    def api_test_provider(req: TestProviderReq) -> dict[str, Any]:
        try:
            res = test_provider_connection(req.provider, base_url=req.base_url, api_key=req.api_key)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return res

    @app.post("/api/sessions/{sid}/rehydrate")
    def api_rehydrate_external(sid: str, req: RehydrateReq) -> dict[str, Any]:
        """External Platform Bridge (Thomson Reuters CoCounsel, Westlaw, Lexis+ AI, Harvey, etc.):
        Restores real values locally from any response produced by a closed external AI platform."""
        s = _get_session(sid)
        raw = req.text or ""
        with s.lock:
            tokens_found = len(s.veil.tokens_in(raw))
            restored = s.veil.rehydrate(raw)
        return {
            "text_real": restored,
            "text_tokens": raw,
            "tokens_rehydrated": tokens_found,
            "source_name": req.source_name,
        }

    @app.post("/api/sessions/{sid}/rehydrate-docx")
    def api_rehydrate_docx(sid: str, req: RehydrateReq) -> Response:
        import io as _io
        import docx as _docx

        s = _get_session(sid)
        with s.lock:
            restored = s.veil.rehydrate(req.text or "")
        d = _docx.Document()
        d.core_properties.author = "Veil Privacy Shield"
        d.add_heading(f"Documento Restaurado Localmente ({req.source_name})", level=1)
        for raw_ln in restored.splitlines():
            ln = raw_ln.strip()
            if not ln or ln == "---":
                continue
            if ln.startswith("### "):
                d.add_heading(ln[4:], level=3)
            elif ln.startswith("## "):
                d.add_heading(ln[3:], level=2)
            elif ln.startswith("# "):
                d.add_heading(ln[2:], level=1)
            elif ln.startswith(("- ", "* ")):
                d.add_paragraph(ln[2:].replace("**", ""), style="List Bullet")
            else:
                d.add_paragraph(ln.replace("**", ""))
        buf = _io.BytesIO()
        d.save(buf)
        return Response(
            content=buf.getvalue(),
            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            headers={"Content-Disposition": f'attachment; filename="veil_restaurado_{sid}.docx"'},
        )

    @app.post("/api/sessions")
    def api_create_session(req: CreateSessionReq) -> dict[str, Any]:
        try:
            s = _new_session(req.profile)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        sessions[s.session_id] = s
        return _serialize_session(s)

    @app.post("/api/sessions/{sid}/profile")
    def api_switch_profile(sid: str, req: SwitchProfileReq) -> dict[str, Any]:
        s = _get_session(sid)
        try:
            new_prof = get_profile(req.profile)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        with s.lock:
            s.profile = new_prof
            _rebuild_session_documents(s)
        return _serialize_session(s)

    @app.get("/api/sessions/{sid}")
    def api_get_session(sid: str) -> dict[str, Any]:
        return _serialize_session(_get_session(sid))

    @app.delete("/api/sessions/{sid}")
    def api_delete_session(sid: str) -> dict[str, Any]:
        s = sessions.pop(sid, None)
        if s:
            s.raw_files.clear()
            s.veil.vault.close()
        return {"ok": True}

    @app.post("/api/sessions/{sid}/upload")
    async def api_upload(sid: str, files: list[UploadFile] = File(...)) -> dict[str, Any]:
        s = _get_session(sid)
        added: list[dict] = []
        with s.lock:
            for uf in files:
                fname = os.path.basename(uf.filename or "upload.txt")
                raw = await uf.read()
                if not raw:
                    continue
                try:
                    doc = process_document_bytes(s.veil, raw, fname, profile=s.profile)
                except ValueError as e:
                    raise HTTPException(status_code=400, detail=str(e))
                except RuntimeError as e:
                    raise HTTPException(status_code=422, detail=str(e))
                s.raw_files.append((fname, raw))
                s.documents.append(doc)
                s.audit.add_document(doc.audit)
                added.append(_serialize_doc(doc, len(s.documents) - 1))
            # Update match counts for any already-registered custom terms
            if s.custom_terms:
                all_orig = "\n".join(d.original_preview for d in s.documents)
                from ..engine import _accent_insensitive_regex
                for ct in s.custom_terms:
                    ct.matches = len(_accent_insensitive_regex(ct.term).findall(all_orig))
        return {"added": added, "session": _serialize_session(s)}

    @app.post("/api/sessions/{sid}/custom-term")
    def api_custom_term(sid: str, req: CustomTermReq) -> dict[str, Any]:
        s = _get_session(sid)
        term = " ".join(req.term.strip().split())
        if len(term) < 2:
            raise HTTPException(status_code=400, detail="El término debe tener al menos 2 caracteres.")
        kind = req.kind or "name"
        with s.lock:
            existing = next((c for c in s.custom_terms if c.term.lower() == term.lower()), None)
            if existing is None:
                tok = s.veil.add_custom_term(term, kind=kind)
                s.custom_terms.append(CustomTermEntry(term=term, kind=kind, token=tok))
            if s.raw_files:
                _rebuild_session_documents(s)
            else:
                for turn in s.chat:
                    turn.content_tokens = s.veil.redact(turn.content_real, free_text=True)
        return {"ok": True, "session": _serialize_session(s)}

    @app.delete("/api/sessions/{sid}/custom-term/{idx}")
    def api_remove_custom_term(sid: str, idx: int) -> dict[str, Any]:
        s = _get_session(sid)
        with s.lock:
            if not 0 <= idx < len(s.custom_terms):
                raise HTTPException(status_code=404, detail="Custom term not found")
            s.custom_terms.pop(idx)
            _rebuild_session_documents(s)
        return {"ok": True, "session": _serialize_session(s)}

    @app.get("/api/sessions/{sid}/documents/{idx}/download")
    def api_download_doc(sid: str, idx: int) -> Response:
        s = _get_session(sid)
        if not 0 <= idx < len(s.documents):
            raise HTTPException(status_code=404, detail="Document not found")
        doc = s.documents[idx]
        return Response(
            content=doc.redacted_bytes,
            media_type=doc.redacted_mime,
            headers={"Content-Disposition": f'attachment; filename="{doc.redacted_download_name}"'},
        )

    @app.get("/api/sessions/{sid}/audit")
    def api_audit(sid: str, format: str = "html") -> Response:
        s = _get_session(sid)
        if format.lower() == "json":
            return JSONResponse(content=s.audit.to_dict())
        return HTMLResponse(
            content=s.audit.to_html(),
            headers={"Content-Disposition": f'inline; filename="veil_audit_{sid}.html"'},
        )

    @app.get("/api/sessions/{sid}/chat/{idx}/docx")
    def api_export_chat_docx(sid: str, idx: int, mode: str = "real") -> Response:
        import io as _io
        import docx as _docx

        s = _get_session(sid)
        if not 0 <= idx < len(s.chat):
            raise HTTPException(status_code=404, detail="Chat turn not found")
        turn = s.chat[idx]
        text = turn.content_tokens if mode == "tokens" else turn.content_real
        d = _docx.Document()
        d.core_properties.author = "Veil Privacy Shield"
        d.add_heading("Análisis Generado con Veil Privacy Shield", level=1)
        p_meta = d.add_paragraph(
            f"Perfil: {s.profile.name_es} | Proveedor: {turn.provider}/{turn.model} | "
            f"Guard: 0 fugas | Modo: {'Seudonimizado' if mode == 'tokens' else 'Rehidratado localmente'}"
        )
        p_meta.runs[0].italic = True
        for raw_ln in text.splitlines():
            ln = raw_ln.strip()
            if not ln or ln == "---":
                continue
            if ln.startswith("### "):
                d.add_heading(ln[4:], level=3)
            elif ln.startswith("## "):
                d.add_heading(ln[3:], level=2)
            elif ln.startswith("# "):
                d.add_heading(ln[2:], level=1)
            elif ln.startswith(("- ", "* ")):
                d.add_paragraph(ln[2:].replace("**", ""), style="List Bullet")
            else:
                d.add_paragraph(ln.replace("**", ""))
        buf = _io.BytesIO()
        d.save(buf)
        return Response(
            content=buf.getvalue(),
            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            headers={"Content-Disposition": f'attachment; filename="veil_analisis_{sid}_{idx}.docx"'},
        )

    @app.post("/api/sessions/{sid}/chat")
    def api_chat(sid: str, req: ChatReq) -> dict[str, Any]:
        s = _get_session(sid)
        msg_raw = req.message.strip()
        if not msg_raw:
            raise HTTPException(status_code=400, detail="Message cannot be empty.")

        with s.lock:
            msg_redacted = s.veil.redact(msg_raw, free_text=True)
            system_prompt = _system_prompt_for(s, lang=req.lang)
            outbound_messages = [
                {"role": t.role, "content": t.content_tokens}
                for t in s.chat[-12:]
            ]
            outbound_messages.append({"role": "user", "content": msg_redacted})

            guard = Guard(s.veil)
            payload_to_check = {"system": system_prompt, "messages": outbound_messages}
            repaired_payload, findings = guard.enforce(payload_to_check)
            unrepaired = [f for f in findings if not f.repaired and not f.allowed]
            repaired_n = sum(1 for f in findings if f.repaired)

            if unrepaired:
                s.audit.add_outbound(OutboundAudit(
                    timestamp_utc=_utc_now(),
                    provider=req.provider,
                    model=req.model or "default",
                    profile_id=s.profile.id,
                    guard_passed=False,
                    guard_repaired=repaired_n,
                    guard_blocked=len(unrepaired),
                    tokens_in_prompt=0,
                    tokens_rehydrated=0,
                ))
                raise HTTPException(
                    status_code=422,
                    detail=f"Veil Guard blocked this request (fail-closed): {len(unrepaired)} unrepaired sensitive finding(s).",
                )

            safe_system = repaired_payload["system"]
            safe_messages = repaired_payload["messages"]
            safe_user_msg = safe_messages[-1]["content"]
            tokens_sent = len(s.veil.tokens_in(safe_system + "\n" + safe_user_msg))

            try:
                resp = _llm(
                    provider=req.provider,
                    model=req.model,
                    system_prompt=safe_system,
                    messages=safe_messages,
                    api_key=req.api_key or None,
                    base_url=req.base_url or None,
                )
            except Exception as e:
                raise HTTPException(status_code=502, detail=f"LLM provider error ({req.provider}): {e}")

            reply_tokens = resp.text
            tokens_in_reply = len(s.veil.tokens_in(reply_tokens))
            reply_real = s.veil.rehydrate(reply_tokens)

            now = _utc_now()
            user_turn = ChatTurn(
                role="user",
                content_real=msg_raw,
                content_tokens=safe_user_msg,
                guard_passed=True,
                guard_repaired=repaired_n,
                tokens_in_prompt=tokens_sent,
                timestamp_utc=now,
            )
            ai_turn = ChatTurn(
                role="assistant",
                content_real=reply_real,
                content_tokens=reply_tokens,
                provider=resp.provider,
                model=resp.model,
                guard_passed=True,
                guard_repaired=repaired_n,
                tokens_in_prompt=tokens_sent,
                tokens_rehydrated=tokens_in_reply,
                timestamp_utc=now,
            )
            s.chat.extend([user_turn, ai_turn])
            s.audit.add_outbound(OutboundAudit(
                timestamp_utc=now,
                provider=resp.provider,
                model=resp.model,
                profile_id=s.profile.id,
                guard_passed=True,
                guard_repaired=repaired_n,
                guard_blocked=0,
                tokens_in_prompt=tokens_sent,
                tokens_rehydrated=tokens_in_reply,
            ))

        return {
            "reply_real": reply_real,
            "reply_tokens": reply_tokens,
            "prompt_sent_to_ai": safe_user_msg,
            "provider": resp.provider,
            "model": resp.model,
            "guard_passed": True,
            "guard_repaired": repaired_n,
            "tokens_in_prompt": tokens_sent,
            "tokens_rehydrated": tokens_in_reply,
            "session": _serialize_session(s),
        }

    return app


def _serialize_doc(doc: ProcessedDocument, idx: int) -> dict[str, Any]:
    return {
        "index": idx,
        "filename": doc.filename,
        "file_type": doc.file_type,
        "sha256": doc.sha256,
        "redacted_text": doc.redacted_text,
        "original_preview": doc.original_preview,
        "download_name": doc.redacted_download_name,
        "audit": doc.audit.to_dict(),
    }


def _serialize_session(s: SessionState) -> dict[str, Any]:
    totals = s.audit.totals_by_category()
    protection_breakdown = [
        {
            "kind": k,
            "count": v,
            "label_es": CATEGORY_CATALOG.get(k, {}).get("es", k),
            "label_en": CATEGORY_CATALOG.get(k, {}).get("en", k),
            "law": CATEGORY_CATALOG.get(k, {}).get("law", ", ".join(s.profile.frameworks[:2])),
        }
        for k, v in totals.items()
    ]
    return {
        "session_id": s.session_id,
        "profile": {
            "id": s.profile.id,
            "name_en": s.profile.name_en,
            "name_es": s.profile.name_es,
            "description_es": s.profile.description_es,
            "description_en": s.profile.description_en,
            "frameworks": list(s.profile.frameworks),
            "disclaimer_es": s.profile.disclaimer_es,
            "disclaimer_en": s.profile.disclaimer_en,
            "quick_prompts_es": list(s.profile.quick_prompts_es),
            "quick_prompts_en": list(s.profile.quick_prompts_en),
        },
        "totals_by_category": totals,
        "protection_breakdown": protection_breakdown,
        "total_tokens": len(s.veil.vault.tokens()),
        "custom_terms_count": len(s.custom_terms),
        "custom_terms": [
            {"term": c.term, "kind": c.kind, "token": c.token, "matches": c.matches}
            for c in s.custom_terms
        ],
        "audit_summary": s.audit.to_dict(),
        "documents": [_serialize_doc(d, i) for i, d in enumerate(s.documents)],
        "chat": [
            {
                "role": t.role,
                "content_real": t.content_real,
                "content_tokens": t.content_tokens,
                "provider": t.provider,
                "model": t.model,
                "guard_passed": t.guard_passed,
                "guard_repaired": t.guard_repaired,
                "tokens_in_prompt": t.tokens_in_prompt,
                "tokens_rehydrated": t.tokens_rehydrated,
                "timestamp_utc": t.timestamp_utc,
            }
            for t in s.chat
        ],
    }


def _utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def run_app(port: int = 8790, open_browser: bool = True) -> None:
    import uvicorn

    url = f"http://127.0.0.1:{port}"
    print(f"[veil] Local Privacy Shield running strictly on {url} (127.0.0.1 only — raw files never leave this machine)")
    if open_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    uvicorn.run(create_app(), host="127.0.0.1", port=port, log_level="warning")
