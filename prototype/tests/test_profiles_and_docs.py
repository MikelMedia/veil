"""Zero-leak and preservation tests for multi-profession profiles and document ingestors:
  * CPA / Financial (US & PR Excel .xlsx + OFX/QBO)
  * Legal & Notarial (PR Reglas ER-2025-02 Word .docx)
  * Medical / HIPAA (PDF + scanned PDF fail-closed)
  * Zero-PII Compliance Audit Certificate (JSON & HTML)
"""

from __future__ import annotations

import io

import docx
import openpyxl
from openpyxl.comments import Comment
from pypdf import PdfWriter

from veil.detect import KnownValues
from veil.engine import Veil
from veil.profiles import AuditLog, get_profile
from veil.sources.documents import process_document_bytes
from veil.vault import Vault


def _make_veil(profile_id: str) -> Veil:
    prof = get_profile(profile_id)
    return Veil(Vault(":memory:", secret=b"test-secret-key-32-bytes-long!!!"), KnownValues(), profile=prof)


def _build_cpa_excel() -> bytes:
    wb = openpyxl.Workbook()
    wb.properties.creator = "Lcdo. Carlos CPA"
    wb.properties.company = "Bufete Contable PR"

    ws = wb.active
    ws.title = "Nomina_PR"
    ws.append([
        "Nombre Completo", "Seguro Social", "EIN", "Estado Civil", "Dependientes",
        "Dirección Residencial", "Teléfono", "Correo Electrónico",
        "Cuenta Bancaria", "Ruta Bancaria", "Salario Bruto", "Retención Hacienda", "Año Fiscal", "Notas",
    ])
    ws.append([
        "María González Ortiz", "584-22-9183", "66-1234567", "Casada rindiendo en conjunto",
        "Sofía González Ortiz", "Urb. Villa Fontana Calle 4 Bloque B-12, Carolina, PR 00983",
        "(787) 642-8819", "maria.gonzalez@ejemplo-pr.org",
        "01928374651", "021502011", 65400.00, 4850.50, 2025,
        "Revisar deducción médica de María González Ortiz; Póliza: POL-9988776",
    ])
    ws.append([
        "José Ramírez Torres", "581-44-7721", "66-1234567", "MFJ",
        "Lucas Ramírez Torres", "Bo. Caimito Carr. 842 Km. 3.4, San Juan, PR 00926",
        "939-412-3300", "jose.ramirez@ejemplo-pr.org",
        "99881122334", "021502011", 82500.25, 7120.00, 2025,
        "Confirmar depósito directo a cuenta bancaria 99881122334 y SSN 581-44-7721",
    ])
    ws["A2"].comment = Comment("Llamar a María González Ortiz al (787) 642-8819 antes del 15 de abril", "Auditor")

    ws2 = wb.create_sheet("Dependientes")
    ws2.append(["Contribuyente", "Correo Electrónico", "Dependiente", "Fecha de Nacimiento", "Seguro Social"])
    ws2.append(["María González Ortiz", "maria.gonzalez@ejemplo-pr.org", "Sofía González Ortiz", "2016-08-14", "584-99-1122"])

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _build_legal_docx() -> bytes:
    d = docx.Document()
    d.core_properties.author = "Lcda. Ana Abogada"
    d.core_properties.subject = "Demanda Confidencial"
    d.add_paragraph("ESTADO LIBRE ASOCIADO DE PUERTO RICO — TRIBUNAL DE PRIMERA INSTANCIA")
    d.add_paragraph("CIVIL NÚM.: SJ2025CV01234")
    d.add_paragraph("Demandante: Carmen Morales Vega")
    d.add_paragraph("Demandado: Pedro Rivera Soto")
    d.add_paragraph("Escritura Núm.: 45 de 2025 | Catastro: 063-012-345-12-001")
    d.add_paragraph("Dirección Residencial: Urb. Santa María Calle Orquídea 18, San Juan, PR 00927")
    d.add_paragraph(
        "Conforme a la Regla 1.6, la Regla 1.19 de las Reglas de Conducta Profesional y 31 L.P.R.A. § 5141, "
        "la parte Carmen Morales Vega (SSN: 583-55-4411, correo carmen.morales@despacho-pr.org) reclama $45,000.00."
    )
    tbl = d.add_table(rows=2, cols=3)
    tbl.rows[0].cells[0].text = "Testigo"
    tbl.rows[0].cells[1].text = "Teléfono"
    tbl.rows[0].cells[2].text = "Regla"
    tbl.rows[1].cells[0].text = "Luis Delgado Cruz"
    tbl.rows[1].cells[1].text = "787-333-4455"
    tbl.rows[1].cells[2].text = "Regla 1.6"

    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


def _build_simple_pdf(lines: list[str]) -> bytes:
    """Create a valid minimal single-page PDF with selectable text using raw PDF operators."""
    # Construct a tiny standards-compliant PDF 1.4 with Helvetica text
    escaped = [ln.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)") for ln in lines]
    stream_cmds = ["BT", "/F1 11 Tf", "40 760 Td", "15 TL"]
    for i, ln in enumerate(escaped):
        stream_cmds.append(f"({ln}) Tj" if i == 0 else f"T* ({ln}) Tj")
    stream_cmds.append("ET")
    stream = "\n".join(stream_cmds).encode("latin-1", errors="replace")

    objs: list[bytes] = [
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        b"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n",
        b"4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
        f"5 0 obj << /Length {len(stream)} >> stream\n".encode() + stream + b"\nendstream endobj\n",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objs:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode())
    out.extend(f"trailer << /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode())
    return bytes(out)


def test_cpa_excel_zero_leak_and_number_preservation():
    veil = _make_veil("cpa")
    raw = _build_cpa_excel()
    doc = process_document_bytes(veil, raw, "nomina_clientes_2025.xlsx", profile=get_profile("cpa"))

    forbidden = [
        "María González Ortiz", "José Ramírez Torres", "Sofía González Ortiz", "Lucas Ramírez Torres",
        "584-22-9183", "581-44-7721", "584-99-1122", "66-1234567",
        "maria.gonzalez@ejemplo-pr.org", "jose.ramirez@ejemplo-pr.org",
        "642-8819", "412-3300", "01928374651", "99881122334", "021502011",
        "Villa Fontana", "Caimito", "2016-08-14", "Casada rindiendo", "MFJ",
    ]
    for secret in forbidden:
        assert secret not in doc.redacted_text, f"LEAK in redacted_text: {secret}"

    # Financial amounts and fiscal year MUST stay intact for accurate CPA analysis
    for preserved in ("65400", "4850.5", "82500.25", "7120", "2025"):
        assert preserved in doc.redacted_text, f"Accounting number lost: {preserved}"

    # Redacted downloadable Excel must ALSO have 0 leaks and stripped author metadata
    out_wb = openpyxl.load_workbook(io.BytesIO(doc.redacted_bytes))
    assert out_wb.properties.creator == "Veil Privacy Shield"
    assert "Lcdo. Carlos CPA" not in (out_wb.properties.creator or "")
    assert "xlsx.creator" in doc.audit.metadata_stripped
    xlsx_dump = "\n".join(
        str(c) for ws in out_wb.worksheets for r in ws.iter_rows(values_only=True) for c in r if c is not None
    )
    for secret in forbidden:
        assert secret not in xlsx_dump, f"LEAK in redacted .xlsx: {secret}"

    # Rehydration restores real values accurately
    rehydrated = veil.rehydrate(doc.redacted_text)
    assert "María González Ortiz" in rehydrated
    assert "584-22-9183" in rehydrated
    assert doc.audit.guard_checked is True
    assert doc.audit.guard_leaks_remaining == 0


def test_legal_pr_docx_zero_leak_and_citation_preservation():
    veil = _make_veil("legal")
    raw = _build_legal_docx()
    doc = process_document_bytes(veil, raw, "demanda_civil_pr.docx", profile=get_profile("legal"))

    forbidden = [
        "SJ2025CV01234", "Carmen Morales Vega", "Pedro Rivera Soto", "Luis Delgado Cruz",
        "063-012-345-12-001", "583-55-4411", "carmen.morales@despacho-pr.org",
        "787-333-4455", "Santa María", "45 de 2025",
    ]
    for secret in forbidden:
        assert secret not in doc.redacted_text, f"LEAK in legal text: {secret}"

    # Legal citations and claim amount must remain intact
    for preserved in ("Regla 1.6", "Regla 1.19", "31 L.P.R.A. § 5141", "$45,000.00"):
        assert preserved in doc.redacted_text, f"Legal citation/amount lost: {preserved}"

    # Metadata stripped per Regla 4.4 PR
    assert "docx.author" in doc.audit.metadata_stripped
    out_doc = docx.Document(io.BytesIO(doc.redacted_bytes))
    assert out_doc.core_properties.author == "Veil Privacy Shield"
    out_text = "\n".join(p.text for p in out_doc.paragraphs)
    for secret in forbidden:
        assert secret not in out_text, f"LEAK in redacted .docx: {secret}"

    assert "Carmen Morales Vega" in veil.rehydrate(doc.redacted_text)
    assert doc.audit.guard_leaks_remaining == 0


def test_medical_hipaa_pdf_and_scanned_pdf_safety():
    veil = _make_veil("medical")
    pdf_bytes = _build_simple_pdf([
        "CLINICAL ENCOUNTER SUMMARY",
        "Patient Name: Elena Cruz Navarro",
        "MRN: MRN-8844221",
        "Medicare MBI: 1EG4-TE5-MK72",
        "DOB: 04/19/1978",
        "Admit Date: 03/14/2025",
        "Phone: (787) 555-9988",
        "Diagnosis ICD-10: E11.9  CPT: 99214  Glucose: 118 mg/dL",
    ])
    doc = process_document_bytes(veil, pdf_bytes, "expediente_clinico.pdf", profile=get_profile("medical"))

    for secret in ("Elena Cruz Navarro", "MRN-8844221", "1EG4-TE5-MK72", "04/19/1978", "03/14/2025", "555-9988"):
        assert secret not in doc.redacted_text, f"HIPAA LEAK: {secret}"

    # Clinical codes & lab metrics stay intact
    for preserved in ("E11.9", "99214", "118 mg/dL"):
        assert preserved in doc.redacted_text, f"Clinical metric lost: {preserved}"

    assert "Elena Cruz Navarro" in veil.rehydrate(doc.redacted_text)

    # Blank page PDF must emit a fail-closed warning
    blank = PdfWriter()
    blank.add_blank_page(width=612, height=792)
    b_buf = io.BytesIO()
    blank.write(b_buf)
    scanned_doc = process_document_bytes(veil, b_buf.getvalue(), "escaneado.pdf", profile=get_profile("medical"))
    assert any("sin texto" in w.lower() or "scanned" in w.lower() for w in scanned_doc.audit.warnings)


def _render_scanned_image_bytes(lines: list[str]) -> bytes:
    """Create a crisp PNG image of text (simulating a scanned PDF / photo) using Pillow."""
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGB", (1100, 520), "white")
    draw = ImageDraw.Draw(img)
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 28)
    except Exception:
        font = ImageFont.load_default()
    y = 40
    for ln in lines:
        draw.text((40, y), ln, fill="black", font=font)
        y += 56
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_offline_ocr_on_scanned_pdf_and_png():
    from PIL import Image

    lines = [
        "FORMULARIO 480.6SP RESUMEN",
        "Contribuyente: Carlos Rivera Mendez",
        "Seguro Social: 584-33-9911",
        "EIN: 66-7654321",
        "Total Pagado: $24,500.00",
    ]
    png_bytes = _render_scanned_image_bytes(lines)

    # Convert the PNG into an image-only PDF (ZERO selectable text layer!)
    pil_img = Image.open(io.BytesIO(png_bytes)).convert("RGB")
    pdf_buf = io.BytesIO()
    pil_img.save(pdf_buf, format="PDF", resolution=150.0)
    scanned_pdf_bytes = pdf_buf.getvalue()

    veil = _make_veil("cpa")
    doc = process_document_bytes(veil, scanned_pdf_bytes, "escaneado_480.pdf", profile=get_profile("cpa"))
    assert any("OCR local" in w for w in doc.audit.warnings)
    assert "584-33-9911" not in doc.redacted_text
    assert "66-7654321" not in doc.redacted_text
    assert "Carlos Rivera" not in doc.redacted_text
    assert "24,500.00" in doc.redacted_text or "24500" in doc.redacted_text
    assert "584-33-9911" in veil.rehydrate(doc.redacted_text)

    # Direct PNG upload also goes through local offline OCR
    veil2 = _make_veil("cpa")
    img_doc = process_document_bytes(veil2, png_bytes, "foto_w2.png", profile=get_profile("cpa"))
    assert img_doc.file_type == "image_ocr"
    assert "584-33-9911" not in img_doc.redacted_text
    assert "Carlos Rivera" not in img_doc.redacted_text


def test_custom_name_case_accent_and_part_variants():
    veil = _make_veil("max")
    veil.add_custom_term("Mikel Martinez", kind="name")
    text = (
        "Preparado por Mikel Martinez y MIKEL MARTÍNEZ. "
        "Referencia: Martínez, Mikel. Contacto directo: mikel o MARTINEZ."
    )
    red, counts = veil.redact_with_counts(text, free_text=True)
    for leak in ("Mikel", "MIKEL", "mikel", "Martinez", "MARTINEZ", "Martínez", "MARTÍNEZ"):
        assert leak not in red, f"Custom name variant leaked: {leak} -> {red}"
    assert counts
    restored = veil.rehydrate(red)
    assert "Mikel Martinez" in restored or "MIKEL MARTÍNEZ" in restored


def test_pr_hacienda_suri_id_masked_ssn_and_zip4():
    veil = _make_veil("cpa")
    sample = (
        "PLANILLA PROCESADA POR EL DEPARTAMENTO DE HACIENDA 1805138208-01\n"
        "Contribuyente: Juan Pérez Soto  ***-**-9571\n"
        "Urb. El Señorial Calle 5 #12\n"
        "SAN JUAN PR 00926-0000\n"
        "Contribución Determinada: $3,420.00"
    )
    red, _ = veil.redact_with_counts(sample, free_text=True)
    for leak in ("1805138208-01", "***-**-9571", "9571", "00926-0000", "El Señorial"):
        assert leak not in red, f"Hacienda PR leak: {leak} -> {red}"
    assert "$3,420.00" in red
    assert "1805138208-01" in veil.rehydrate(red)


def test_accounting_ofx_zero_leak_and_amounts_preserved():
    veil = _make_veil("cpa")
    ofx = """OFXHEADER:100
<OFX>
<BANKMSGSRSV1><STMTTRNRS><STMTRS>
<CURDEF>USD
<BANKACCTFROM><BANKID>021502011<ACCTID>884400112233<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20250310<TRNAMT>-1450.25<NAME>Roberto Vance Ortiz<MEMO>Pago servicios SSN 584-22-9183</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20250315<TRNAMT>8200.00<NAME>Clinica Salud Caribe<MEMO>Transferencia juan@clinica.pr</STMTTRN>
</BANKTRANLIST>
</STMTRS></STMTTRNRS></BANKMSGSRSV1>
</OFX>""".encode("utf-8")

    doc = process_document_bytes(veil, ofx, "banco_marzo.qbo", profile=get_profile("cpa"))
    for secret in ("021502011", "884400112233", "Roberto Vance Ortiz", "584-22-9183", "juan@clinica.pr"):
        assert secret not in doc.redacted_text, f"OFX LEAK: {secret}"
    for preserved in ("-1450.25", "8200.00", "2025-03-10", "2025-03-15"):
        assert preserved in doc.redacted_text


def test_audit_certificate_contains_zero_pii():
    veil = _make_veil("max")
    raw = _build_cpa_excel()
    doc = process_document_bytes(veil, raw, "nomina.xlsx", profile=get_profile("max"))
    log = AuditLog("sess_test", "max", get_profile("max").frameworks)
    log.add_document(doc.audit)

    for output in (log.to_json(), log.to_html()):
        for secret in ("María González Ortiz", "584-22-9183", "66-1234567", "01928374651", "maria.gonzalez@ejemplo-pr.org"):
            assert secret not in output, f"PII leaked into audit certificate: {secret}"
        assert "nomina.xlsx" in output
        assert "0" in output
