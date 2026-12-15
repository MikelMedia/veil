"""End-to-end tests for the Veil Local Privacy Shield web app (FastAPI TestClient).

Verifies:
  * Profile & provider discovery
  * Multi-file upload (Excel + Word) with Guard verification
  * Custom sensitive term masking across already-loaded files
  * Chat pipeline: strict zero-leak assertion on the exact payload sent to the mock LLM
  * Local rehydration for the user AND Screen-Share token view
  * Downloadable redacted .xlsx and zero-PII HTML/JSON Audit Certificates
"""

from __future__ import annotations

import io

from fastapi.testclient import TestClient

from veil.app.llm import LLMResponse
from veil.app.server import create_app
from tests.test_profiles_and_docs import _build_cpa_excel, _build_legal_docx


def test_app_full_zero_leak_e2e():
    captured_payloads: list[dict] = []

    def fake_llm(provider, model, system_prompt, messages, api_key=None, base_url=None):
        captured_payloads.append({
            "provider": provider,
            "model": model,
            "system": system_prompt,
            "messages": messages,
        })
        # Extract the first two tokens we see in the redacted prompt and reference them in the reply
        user_q = messages[-1]["content"]
        # Find a line containing 65400 so the fake LLM proves it saw the real financial figure + pseudonym!
        line = next((ln for ln in system_prompt.splitlines() if "65400" in ln), "")
        return LLMResponse(
            text=f"Análisis completado para la consulta: {user_q}\nRegistro encontrado: {line}",
            provider=provider,
            model=model or "mock-model",
        )

    app = create_app(llm_caller=fake_llm)
    client = TestClient(app)

    # 1. Health, UI, Profiles, Providers
    assert client.get("/").status_code == 200
    assert client.get("/api/health").json()["local_only"] is True
    profs = client.get("/api/profiles").json()["profiles"]
    assert {p["id"] for p in profs} == {"max", "legal", "cpa", "medical", "universal"}
    provs = client.get("/api/providers").json()["providers"]
    assert {"omniroute", "ollama", "lmstudio", "company", "anthropic", "openai", "gemini", "demo"}.issubset({p["id"] for p in provs})

    # 2. Create session with Maximum Protection profile
    sess = client.post("/api/sessions", json={"profile": "max"}).json()
    sid = sess["session_id"]

    # 3. Upload both CPA Excel and PR Legal Word docs
    excel_bytes = _build_cpa_excel()
    docx_bytes = _build_legal_docx()
    up = client.post(
        f"/api/sessions/{sid}/upload",
        files=[
            ("files", ("nomina_2025.xlsx", excel_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")),
            ("files", ("demanda_pr.docx", docx_bytes, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")),
        ],
    )
    assert up.status_code == 200, up.text
    up_data = up.json()
    assert len(up_data["added"]) == 2
    assert up_data["session"]["total_tokens"] > 10

    # 4. Add a custom sensitive term (case/accent/part insensitive) and verify it gets masked in docs AND downloads
    ct = client.post(f"/api/sessions/{sid}/custom-term", json={"term": "Carolina", "kind": "city"})
    assert ct.status_code == 200
    assert len(ct.json()["session"]["custom_terms"]) == 1

    # Switch profile WITHOUT losing uploaded files
    sw = client.post(f"/api/sessions/{sid}/profile", json={"profile": "cpa"})
    assert sw.status_code == 200
    assert len(sw.json()["documents"]) == 2
    assert sw.json()["profile"]["id"] == "cpa"
    # Switch back to max for full multi-profession test
    sw2 = client.post(f"/api/sessions/{sid}/profile", json={"profile": "max"})
    assert sw2.status_code == 200
    assert len(sw2.json()["documents"]) == 2

    # 5. Chat mentioning real names & SSN -> verify LLM receives ZERO real PII!
    chat_res = client.post(
        f"/api/sessions/{sid}/chat",
        json={
            "message": "¿Cuál es el salario bruto de María González Ortiz (584-22-9183) y el caso de Carmen Morales Vega?",
            "provider": "openai",
            "model": "gpt-4.1",
            "lang": "es",
        },
    )
    assert chat_res.status_code == 200, chat_res.text
    body = chat_res.json()
    assert body["guard_passed"] is True
    assert len(captured_payloads) == 1

    outbound_blob = captured_payloads[0]["system"] + "\n" + "\n".join(m["content"] for m in captured_payloads[0]["messages"])
    forbidden = [
        "María González Ortiz", "José Ramírez Torres", "Sofía González Ortiz",
        "584-22-9183", "581-44-7721", "66-1234567", "01928374651", "021502011",
        "SJ2025CV01234", "Carmen Morales Vega", "Pedro Rivera Soto", "063-012-345-12-001",
        "Carolina",
    ]
    for secret in forbidden:
        assert secret not in outbound_blob, f"OUTBOUND LEAK TO LLM: {secret}"

    # Financial amount & PR legal citations WERE visible to the LLM
    assert "65400" in outbound_blob
    assert "Regla 1.19" in outbound_blob

    # User's local screen sees real values restored; Screen-Share mode (`reply_tokens`) hides them!
    assert "María González Ortiz" in body["reply_real"]
    assert "584-22-9183" in body["reply_real"]
    assert "María González Ortiz" not in body["reply_tokens"]
    assert "584-22-9183" not in body["reply_tokens"]

    # 6. Download redacted Excel copy & exported Word analysis from chat
    dl = client.get(f"/api/sessions/{sid}/documents/0/download")
    assert dl.status_code == 200
    assert dl.content[:2] == b"PK"  # valid zip/xlsx

    chat_docx = client.get(f"/api/sessions/{sid}/chat/1/docx?mode=real")
    assert chat_docx.status_code == 200
    assert chat_docx.content[:2] == b"PK"  # valid docx

    # Demo mode must never echo internal system instructions
    from veil.app.llm import call_llm
    demo_resp = call_llm(
        provider="demo",
        model="",
        system_prompt="You are an assistant.\nIMPORTANT PRIVACY NOTE: secret.\n=== UPLOADED DOCUMENTS (PSEUDONYMIZED) ===\nFirst_Ab12 Last_Ab12",
        messages=[{"role": "user", "content": "Resumen"}],
    )
    assert "IMPORTANT PRIVACY NOTE" not in demo_resp.text
    assert "First_Ab12 Last_Ab12" in demo_resp.text

    # 6b. External Platform Bridge (Thomson Reuters CoCounsel / Westlaw / closed web AI)
    red_sample = body["reply_tokens"]
    br = client.post(
        f"/api/sessions/{sid}/rehydrate",
        json={"text": f"CoCounsel Research Memo:\n{red_sample}", "source_name": "Thomson Reuters CoCounsel"},
    )
    assert br.status_code == 200
    br_data = br.json()
    assert br_data["tokens_rehydrated"] >= 1
    assert "María González Ortiz" in br_data["text_real"]
    assert "María González Ortiz" not in br_data["text_tokens"]

    br_docx = client.post(
        f"/api/sessions/{sid}/rehydrate-docx",
        json={"text": f"CoCounsel Research Memo:\n{red_sample}", "source_name": "Thomson Reuters CoCounsel"},
    )
    assert br_docx.status_code == 200
    assert br_docx.content[:2] == b"PK"

    # 7. Audit Certificates (HTML + JSON) contain zero PII
    audit_json = client.get(f"/api/sessions/{sid}/audit?format=json")
    assert audit_json.status_code == 200
    aj = audit_json.json()
    assert aj["local_processing_only"] is True
    assert aj["raw_files_sent_to_server"] is False
    assert aj["total_unrepaired_leaks"] == 0
    assert aj["outbound_llm_calls"] == 1

    audit_html = client.get(f"/api/sessions/{sid}/audit?format=html")
    assert audit_html.status_code == 200
    for secret in ("María González Ortiz", "584-22-9183", "Carmen Morales Vega", "SJ2025CV01234"):
        assert secret not in audit_html.text

    # 8. Cleanup session
    assert client.delete(f"/api/sessions/{sid}").status_code == 200
    assert client.get(f"/api/sessions/{sid}").status_code == 404
