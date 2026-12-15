"""Bilingual (EN/ES) detection rules, validators, and preservation filters for
US & Puerto Rico multi-profession privacy profiles:

  * universal : General personal & business PII (EN/ES)
  * legal     : Attorneys & Notaries (PR Reglas de Conducta Profesional ER-2025-02 & ABA)
  * cpa       : CPAs, Tax & Financial (IRS Pub 4557, IRC § 7216, Hacienda PR 480, FINRA, SOC 2)
  * medical   : Physicians & Healthcare (HIPAA Safe Harbor 18 identifiers)
  * max       : Combined maximum protection across all professions
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from typing import Callable

from ..detect import Span


def strip_accents(text: str) -> str:
    return "".join(
        ch for ch in unicodedata.normalize("NFKD", text)
        if not unicodedata.combining(ch)
    )


def normalize_col(name: str) -> str:
    s = strip_accents(name).strip().lower()
    s = re.sub(r"[^a-z0-9]+", "_", s).strip("_")
    return s


# -- Checksum validators ----------------------------------------------------

def valid_aba_routing(raw: str) -> bool:
    """Validate 9-digit US/PR ABA bank routing number checksum."""
    digits = re.sub(r"\D", "", raw)
    if len(digits) != 9:
        return False
    # Valid ABA Federal Reserve routing prefixes: 00-12, 21-32, 61-72, 80 (PR uses 0215/2215)
    prefix = int(digits[:2])
    if not (0 <= prefix <= 12 or 21 <= prefix <= 32 or 61 <= prefix <= 72 or prefix == 80):
        return False
    d = [int(c) for c in digits]
    checksum = 3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8])
    return checksum % 10 == 0


def valid_ein(raw: str) -> bool:
    """Validate US/PR Employer Identification Number prefix."""
    m = re.fullmatch(r"(\d{2})-(\d{7})", raw.strip())
    if not m:
        return False
    prefix = int(m.group(1))
    # IRS valid EIN campus prefixes (66 is Puerto Rico!)
    invalid = {0, 7, 8, 9, 17, 18, 19, 28, 29, 49, 69, 70, 78, 79, 89, 96, 97}
    return prefix not in invalid


def valid_itin(raw: str) -> bool:
    """US Individual Taxpayer Identification Number: 9XX-XX-XXXX (specific middle ranges)."""
    m = re.fullmatch(r"9\d{2}-(\d{2})-\d{4}", raw.strip())
    if not m:
        return False
    mid = int(m.group(1))
    return (50 <= mid <= 65) or (70 <= mid <= 88) or (90 <= mid <= 92) or (94 <= mid <= 99)


def valid_mbi(raw: str) -> bool:
    """Medicare Beneficiary Identifier (11 chars, excluding S,L,O,I,B,Z)."""
    clean = re.sub(r"[-\s]", "", raw.upper())
    return bool(re.fullmatch(
        r"[1-9][AC-HJKMNPQRT-Y][AC-HJKMNPQRT-Y0-9]\d[AC-HJKMNPQRT-Y][AC-HJKMNPQRT-Y0-9]\d[AC-HJKMNPQRT-Y]{2}\d{2}",
        clean,
    ))


# -- Preservation filters (protect accounting numbers & legal citations) ----

# Financial values that must NEVER be accidentally redacted by free-text patterns
FINANCIAL_SAFE_RE = re.compile(
    r"^(?:"
    r"[-+]?\$?\s*\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?"   # $12,345.67 or 12,345.67
    r"|[-+]?\$\s*\d+(?:\.\d{1,4})?"                  # $450.00
    r"|\(\s*\$?\d{1,3}(?:,\d{3})*(?:\.\d{1,4})?\s*\)"  # accounting negative (1,250.00)
    r"|\d+(?:\.\d+)?%"                               # percentages 11.5%
    r"|(?:19|20)\d{2}"                               # bare fiscal year 2024, 2025
    r")$"
)

# Legal citations & statutes (PR & US) that must remain intact for legal reasoning
LEGAL_CITATION_RE = re.compile(
    r"^(?:"
    r"(?:Regla|Rule|Art[ií]culo|Art\.|Secci[oó]n|Sec\.|Ley|Law|Canon|C[aá]non|IRC)\s+[\dA-Za-z.\-§() ]+"
    r"|\d+\s+L\.P\.R\.A\.?\s+§?\s*[\dA-Za-z.\-]+"
    r"|\d+\s+(?:U\.S\.C\.|C\.F\.R\.|D\.P\.R\.|F\.\d+d|U\.S\.)\s+[\dA-Za-z.\-§ ]+"
    r"|(?:ER|TSPR|KLCE|KLAN)-\d{4}-\d+"
    r")$",
    re.I,
)

# Clinical codes (ICD-10, CPT) preserved when medical profile keeps clinical data
CLINICAL_CODE_RE = re.compile(
    r"^(?:[A-TV-Z]\d{2}(?:\.[0-9A-Z]{1,4})?|\d{5})$"
)


# -- Column classification rules (normalized ASCII snake_case) --------------

UNIVERSAL_COLUMNS: list[tuple[str, re.Pattern]] = [
    ("secret", re.compile(r"(?:password|passwd|contrasena|clave|secret|api_?key|token|pin_?code|access_?key)", re.I)),
    ("ssn", re.compile(r"(?:^|_)(?:ssn|ss_?num|ss_?no|social_?security|seguro_?social|num_?seguro_?social|nss|ss)(?:$|_)", re.I)),
    ("itin", re.compile(r"(?:^|_)(?:itin|individual_?tax_?id)(?:$|_)", re.I)),
    ("id_number", re.compile(
        r"(?:passport|pasaporte|driver_?s?_?licen[cs]e|licencia_?conducir|num_?licencia|national_?id|"
        r"cedula|identificacion|id_?gobierno|gov_?id|iban|sin_?number|tax_?id|tin)(?:$|_)", re.I)),
    ("email", re.compile(r"(?:e_?mail|correo|correo_?electronico)", re.I)),
    ("phone", re.compile(r"(?:phone|telefono|tel_?cel|celular|movil|mobile|fax|whatsapp|contacto_?tel)", re.I)),
    ("first_name", re.compile(r"(?:^|_)(?:first|given|primer|segundo)_?(?:name|nombre)(?:$|_)", re.I)),
    ("last_name", re.compile(r"(?:^|_)(?:last|family|sur|paterno|materno)_?(?:name|apellido)(?:$|_)|(?:^|_)apellidos?(?:$|_)", re.I)),
    ("dependent", re.compile(
        r"(?:depend(?:ent|iente)s?|beneficiar(?:y|io|ia)s?|hijos?|menores?|spouse|conyuge|espos[oa]|"
        r"emergency_?contact|contacto_?emergencia)", re.I)),
    ("marital_status", re.compile(
        r"(?:marital_?status|estado_?civil|filing_?status|estatus_?contributivo|estatus_?civil|civil_?status)", re.I)),
    ("name", re.compile(
        r"(?:^|_)(?:full_?name|nombre_?completo|nombre_?cliente|nombre_?empleado|nombre_?paciente|"
        r"nombre_?contribuyente|nombre_?persona|nombre_?completo|taxpayer_?name|client_?name|"
        r"employee_?name|customer_?name|person_?name|owner_?name|holder_?name|titular|"
        r"contribuyente|empleado|cliente|solicitante|propietario|nombre)(?:$|_)", re.I)),
    ("address", re.compile(
        r"(?:^(?!.*(?:ip|mac|email|web|url)_?addr).*(?:address|direccion|domicilio|residencia|"
        r"street|calle|urbanizacion|urb|barrio|apartamento|mailing_?addr|physical_?addr|dir_?postal|dir_?fisica))", re.I)),
    ("bank_account", re.compile(
        r"(?:bank_?acc(?:ount|t)?|cuenta_?bancaria|num_?cuenta_?banc|checking_?acc|savings_?acc|"
        r"account_?number|numero_?de_?cuenta|num_?cuenta|direct_?deposit_?acc|ach_?account)", re.I)),
    ("routing", re.compile(r"(?:routing|aba_?num|numero_?ruta|ruta_?bancaria|bank_?routing|transit_?num)", re.I)),
    ("card", re.compile(r"(?:credit_?card|debit_?card|card_?num|tarjeta|num_?tarjeta)", re.I)),
    ("dob", re.compile(
        r"(?:^|_)(?:dob|date_?of_?birth|birth_?date|birthday|fecha_?nacimiento|fecha_?nac|f_?nac|nacimiento)(?:$|_)", re.I)),
]

CPA_COLUMNS: list[tuple[str, re.Pattern]] = [
    ("ein", re.compile(
        r"(?:^|_)(?:ein|fein|employer_?id|patronal|seguro_?social_?patronal|num_?patronal|federal_?id)(?:$|_)", re.I)),
    ("ptin", re.compile(r"(?:^|_)(?:ptin|preparer_?id|num_?especialista)(?:$|_)", re.I)),
    ("merchant_reg", re.compile(r"(?:registro_?comerciante|merchant_?reg|ivu_?num|certificado_?comerciante)", re.I)),
    ("brokerage_account", re.compile(
        r"(?:brokerage|corretaje|crd_?num|investment_?acc|ira_?acc|401k_?acc|retirement_?acc|portfolio_?id|custodian_?acc)", re.I)),
    ("tax_form_id", re.compile(r"(?:control_?number|num_?control_?480|confirmacion_?suri|suri_?id|hacienda_?id)", re.I)),
]

LEGAL_COLUMNS: list[tuple[str, re.Pattern]] = [
    ("case_number", re.compile(
        r"(?:case_?num|case_?no|docket|expediente|num_?caso|numero_?caso|civil_?num|crim_?num|radicacion)", re.I)),
    ("party", re.compile(
        r"(?:plaintiff|defendant|petitioner|respondent|claimant|witness|minor|ward|"
        r"demandante|demandado|peticionario|querellante|querellado|testigo|compareciente|"
        r"otorgante|comprador|vendedor|heredero|causante|imputado|acusado|representado)", re.I)),
    ("deed_number", re.compile(r"(?:escritura|protocolo|deed_?num|notarial_?num|instrumento_?publico|affidavit_?num)", re.I)),
    ("catastro", re.compile(r"(?:catastro|finca|num_?finca|crim_?num|parcel_?id|registro_?propiedad|folio_?tomo)", re.I)),
]

MEDICAL_COLUMNS: list[tuple[str, re.Pattern]] = [
    ("mrn", re.compile(
        r"(?:^|_)(?:mrn|medical_?record|record_?medico|num_?expediente_?medico|chart_?num|patient_?id|id_?paciente)(?:$|_)", re.I)),
    ("policy_number", re.compile(
        r"(?:policy_?num|poliza|num_?poliza|insurance_?id|plan_?medico|member_?id|subscriber_?id|"
        r"medicare_?id|mbi|medicaid_?id|group_?number|num_?contrato_?salud)", re.I)),
    ("name", re.compile(r"(?:^|_)(?:patient|paciente|asegurado|suscriptor|medico_?tratante|attending)(?:$|_)", re.I)),
    ("medical_date", re.compile(
        r"(?:admit_?date|admission_?date|discharge_?date|fecha_?admision|fecha_?alta|"
        r"fecha_?servicio|service_?date|visit_?date|fecha_?cita|fecha_?procedimiento|date_?of_?death|fecha_?defuncion)", re.I)),
    ("device_id", re.compile(r"(?:device_?serial|implant_?id|udi|num_?serie_?dispositivo)", re.I)),
]

# Columns that MUST be protected from accidental classification as PII in CPA/accounting sheets
SAFE_NUMERIC_ACCOUNTING_COLS = re.compile(
    r"^(?:"
    r"amount|monto|importe|total|subtotal|balance|saldo|debit|debito|credit|credito|"
    r"gross|bruto|net|neto|salary|salario|wage|sueldo|bonus|bono|commission|comision|"
    r"tax|impuesto|contribucion|withholding|retencion|deduction|deduccion|credit_?amount|"
    r"income|ingreso|expense|gasto|revenue|venta|sales|cost|costo|profit|ganancia|loss|perdida|"
    r"rate|tasa|percent|porcentaje|qty|quantity|cantidad|hours|horas|units|unidades|"
    r"account_?code|codigo_?cuenta|gl_?code|gl_?account|coa|chart_?of_?account|category|categoria|"
    r"fiscal_?year|tax_?year|ano_?fiscal|year|ano|quarter|trimestre|month|mes|period|periodo|"
    r"depreciation|amortization|asset|activo|liability|pasivo|equity|capital|cash|efectivo|"
    r"ivu|fica|medicare_?tax|ss_?tax|futa|suta|sinot|choferil"
    r")$",
    re.I,
)

# Columns that should NOT be classified as PII in legal/medical tables
SAFE_LEGAL_COLS = re.compile(
    r"^(?:statute|ley|articulo|regla|rule|citation|cita|jurisdiction|jurisdiccion|court|tribunal|sala|status|estatus|tipo_?caso)$",
    re.I,
)
SAFE_MEDICAL_COLS = re.compile(
    r"^(?:icd10|icd_?10|cpt|cpt_?code|hcpcs|drg|diagnosis_?code|procedure_?code|dosage|dosis|unit|unidad|lab_?value|resultado|vital|bp|pulse|temp|bmi|weight|peso|height|estatura)$",
    re.I,
)

# Quasi-identifiers expanded for EN + ES
QUASI_COLUMNS_BILINGUAL: list[tuple[str, re.Pattern]] = [
    ("dob", re.compile(r"(?:^|_)(?:dob|birth_?date|date_?of_?birth|birthday|fecha_?nacimiento|fecha_?nac|nacimiento)(?:$|_)", re.I)),
    ("postal_code", re.compile(r"(?:^|_)(?:zip|zip_?code|postal_?code|codigo_?postal|cp)(?:$|_)", re.I)),
    ("city", re.compile(r"(?:^|_)(?:city|ciudad|municipio|pueblo|town|locality)(?:$|_)", re.I)),
    ("company", re.compile(r"(?:^|_)(?:company|empresa|patrono|empleador|employer|organizacion|negocio|business_?name)(?:$|_)", re.I)),
    ("job_title", re.compile(r"(?:^|_)(?:job_?title|puesto|cargo|ocupacion|occupation|position|profesion)(?:$|_)", re.I)),
]


# -- Free-text regex patterns per profile -----------------------------------

PatternRule = tuple[str, re.Pattern, Callable[[str], bool] | None]

UNIVERSAL_PATTERNS: list[PatternRule] = [
    # US/PR SSN (full AND partially-masked like ***-**-9571 or XXX-XX-9571 on tax/W-2/Hacienda forms)
    ("ssn", re.compile(r"(?<![\w-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-])"), None),
    ("ssn", re.compile(r"(?<![\w*])(?:\*{3}|X{3})-(?:\*{2}|X{2})-\d{4}(?![\w-])", re.I), None),
    # US/PR ITIN
    ("itin", re.compile(r"(?<![\w-])9\d{2}-\d{2}-\d{4}(?![\w-])"), valid_itin),
    # PR residential addresses (Urb., Bo., Carr., Km., Cond., Calle + number)
    ("address", re.compile(
        r"\b(?:Urb\.?|Urbanizaci[oó]n|Cond\.?|Condominio|Bo\.?|Barrio|Sector|Res\.?|Residencial|"
        r"Carr\.?|Carretera|Ave\.?|Avenida|Calle|C\/)\s+[A-ZÁÉÍÓÚÑ0-9][^\n,;|]{3,65}"
        r"(?:,\s*(?:Apt\.?|Suite|Ste\.?|Unidad|Casa|Buz[oó]n|Km\.?|Hm\.?|Bloque|Calle|PR|Puerto Rico)[^\n;|]{1,40})?",
        re.I,
    ), None),
    # US street addresses (123 Main St / 450 Ponce de Leon Ave, Apt 4B)
    ("address", re.compile(
        r"\b\d{1,6}\s+[A-Za-zÁÉÍÓÚÑáéíóúñ0-9.\- ]{2,40}\s+"
        r"(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Boulevard|Blvd\.?|Drive|Dr\.?|Lane|Ln\.?|Court|Ct\.?|Way|Parkway|Pkwy\.?|Circle|Cir\.?)"
        r"(?:\s*,?\s*(?:Apt\.?|Suite|Ste\.?|Unit|#)\s*[A-Za-z0-9\-]+)?\b",
        re.I,
    ), None),
    # PO Box / Apartado Postal
    ("address", re.compile(
        r"\b(?:P\.?\s*O\.?\s*Box|Apartado(?:\s+Postal)?|HC\s*\d+\s*Box)\s+[A-Za-z0-9\-]{2,16}\b",
        re.I,
    ), None),
    # US/PR ZIP+4 postal code (e.g. 00926-0000 on Hacienda/IRS forms)
    ("postal_code", re.compile(r"(?<![\w-])\d{5}-\d{4}(?![\w-])"), None),
    # Phone numbers (including PR 787 / 939 and international formats)
    ("phone", re.compile(r"(?<![\w+])(?:\+?1[ .-]?)?(?:\((?:787|939|\d{3})\)|(?:787|939|\d{3}))[ .-]\d{3}[ .-]\d{4}(?!\w)"), None),
]

CPA_PATTERNS: list[PatternRule] = [
    # US/PR EIN (XX-XXXXXXX, validated campus prefix including 66 for PR)
    ("ein", re.compile(r"(?<![\w-])\d{2}-\d{7}(?![\w-])"), valid_ein),
    # IRS PTIN (P + 8 digits)
    ("ptin", re.compile(r"\bP\d{8}\b"), None),
    # PR Registro de Comerciante (7 digits - 4 digits)
    ("merchant_reg", re.compile(r"(?<![\w-])\d{7}-\d{4}(?![\w-])"), None),
    # PR Departamento de Hacienda / SURI confirmation / filing number (e.g. 1805138208-01)
    ("tax_form_id", re.compile(r"(?<![\w-])\d{9,12}-\d{2}(?![\w-])"), None),
]

LEGAL_PATTERNS: list[PatternRule] = [
    # Puerto Rico SUMAC / Tribunal de Primera Instancia case numbers:
    # e.g. SJ2025CV01234, BY2024RF00456, CA2023CR00123, K AC2024-0123, D DI2022-0987, CIVIL NÚM. ...
    ("case_number", re.compile(
        r"\b(?:SJ|BY|CA|PO|MA|AR|AG|FA|GU|HU|AI|UT)\d{4}(?:CV|CR|RF|EV|VP|JV|AL)\d{4,6}\b"
        r"|\b[A-Z]{1,2}\s+(?:AC|CD|PE|DI|RF|CR|CI|AL|EX|JV)\d{4}-\d{3,6}\b"
        r"|\b\d{1,2}:\d{2}-(?:cv|cr|bk|mc|mj)-\d{4,6}(?:-[A-Z]{2,4})?\b",  # Federal US/PR District Court docket
    ), None),
    # Puerto Rico Catastro / CRIM numbers (XXX-XXX-XXX-XX-XXX)
    ("catastro", re.compile(r"\b\d{3}-\d{3}-\d{3}-\d{2}-\d{3}\b"), None),
]

MEDICAL_PATTERNS: list[PatternRule] = [
    # Medicare Beneficiary Identifier (MBI)
    ("policy_number", re.compile(
        r"\b[1-9][AC-HJKMNPQRT-Y][AC-HJKMNPQRT-Y0-9]\d-?[AC-HJKMNPQRT-Y][AC-HJKMNPQRT-Y0-9]\d-?[AC-HJKMNPQRT-Y]{2}\d{2}\b"
    ), valid_mbi),
    # Explicit MRN tokens like MRN-123456 or MRN# 1234567
    ("mrn", re.compile(r"\bMRN[-#: ]?[A-Z0-9]{5,14}\b", re.I), None),
]


# -- Contextual labeled-field extractors (crucial for PDFs, Word, notes) ----
# Matches "Label: Value" or "Label # Value" and redacts ONLY the value group.

LabeledRule = tuple[str, re.Pattern, Callable[[str], bool] | None]

def _lbl(label_rx: str, val_rx: str = r"[^\n\r;|]{2,90}") -> re.Pattern:
    return re.compile(rf"(?:^|(?<=[\s,;|(]))(?:{label_rx})\s*[:#=\-]\s*({val_rx})", re.I | re.M)


UNIVERSAL_LABELED: list[LabeledRule] = [
    ("ssn", _lbl(r"SSN|Social\s+Security(?:\s+(?:No|Number|Num\.?))?|Seguro\s+Social|N[uú]m\.?\s*(?:de\s+)?Seguro\s+Social|NSS",
                 r"(?:\d{3}[-\s]?\d{2}[-\s]?\d{4}|XXX-XX-\d{4})"), None),
    ("itin", _lbl(r"ITIN|Individual\s+Tax(?:payer)?\s+ID", r"9\d{2}[-\s]?\d{2}[-\s]?\d{4}"), None),
    ("name", _lbl(
        r"Full\s+Name|Nombre\s+Completo|Nombre(?:\s+del?\s+(?:Cliente|Empleado|Contribuyente|Solicitante|Titular))?|"
        r"Taxpayer(?:\s+Name)?|Employee\s+Name|Client\s+Name|Contribuyente|Empleado|Titular",
        r"[A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ'.\-]+(?:\s+[A-ZÁÉÍÓÚÑa-z][A-Za-zÁÉÍÓÚÑáéíóúñ'.\-]+){1,4}",
    ), None),
    ("dependent", _lbl(
        r"Spouse(?:\s+Name)?|C[oó]nyuge|Espos[oa]|Dependent(?:s|\s+Name)?|Dependiente(?:s)?|Beneficiar(?:y|io|ia)|"
        r"Emergency\s+Contact|Contacto\s+de\s+Emergencia",
        r"[A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ'.\-]+(?:\s+[A-Za-zÁÉÍÓÚÑáéíóúñ'.\-]+){0,5}",
    ), None),
    ("marital_status", _lbl(
        r"Marital\s+Status|Filing\s+Status|Estado\s+Civil|Estatus\s+(?:Civil|Contributivo)",
        r"(?:Married\s+Filing\s+(?:Jointly|Separately)|Head\s+of\s+Household|Qualifying\s+(?:Widow(?:er)?|Surviving\s+Spouse)|"
        r"Single|Married|Divorced|Widowed|Separated|MFJ|MFS|HOH|QSS|"
        r"Casad[oa](?:\s+(?:rindiendo\s+)?(?:en\s+conjunto|por\s+separado))?|Solter[oa]|Divorciad[oa]|Viud[oa]|"
        r"Jefe\s+de\s+Familia|Separad[oa])",
    ), None),
    ("address", _lbl(
        r"(?:Residential|Mailing|Physical|Home)?\s*Address|Direcci[oó]n(?:\s+(?:Residencial|Postal|F[ií]sica))?|Domicilio",
        r"[^\n\r;|]{6,110}",
    ), None),
    ("dob", _lbl(
        r"DOB|Date\s+of\s+Birth|Birth\s*Date|Fecha\s+de\s+Nacimiento|F\.?\s*Nac\.?",
        r"(?:\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}|\d{4}[/\-.]\d{1,2}[/\-.]\d{1,2}|[A-Za-zÁÉÍÓÚáéíóú]{3,12}\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+de\s+[A-Za-záéíóú]{3,12}\s+de\s+\d{4})",
    ), None),
    ("bank_account", _lbl(
        r"(?:Bank\s+)?Account\s*(?:No\.?|Number|Num\.?|#)|Cuenta\s+Bancaria|N[uú]m\.?\s*(?:de\s+)?Cuenta(?:\s+Bancaria)?|Checking|Savings",
        r"[A-Z0-9][A-Z0-9\- ]{5,22}",
    ), lambda v: sum(c.isdigit() for c in v) >= 5),
    ("routing", _lbl(
        r"(?:Bank\s+)?Routing\s*(?:No\.?|Number|Num\.?|#)?|ABA(?:\s+Number)?|N[uú]m\.?\s*(?:de\s+)?Ruta(?:\s+Bancaria)?|Ruta\s+Bancaria",
        r"\d{9}",
    ), valid_aba_routing),
    ("id_number", _lbl(
        r"Driver'?s?\s+Licen[cs]e(?:\s+(?:No\.?|Number|#))?|Licencia\s+de\s+Conducir|Passport(?:\s+(?:No\.?|Number|#))?|Pasaporte",
        r"[A-Z0-9\-]{5,18}",
    ), None),
]

CPA_LABELED: list[LabeledRule] = [
    ("ein", _lbl(
        r"EIN|FEIN|Employer\s+ID(?:\s+Number)?|Seguro\s+Social\s+Patronal|N[uú]m\.?\s*Patronal",
        r"\d{2}-\d{7}",
    ), valid_ein),
    ("merchant_reg", _lbl(
        r"Registro\s+de\s+Comerciante|Merchant\s+Reg(?:istration)?(?:\s+(?:No\.?|#))?|N[uú]m\.?\s*Comerciante",
        r"\d{7}-\d{4}",
    ), None),
    ("brokerage_account", _lbl(
        r"Brokerage\s+Account|Cuenta\s+de\s+Corretaje|CRD\s*(?:No\.?|#)|Portfolio\s+Account|IRA\s+Account",
        r"[A-Z0-9\-]{5,20}",
    ), None),
]

LEGAL_LABELED: list[LabeledRule] = [
    ("case_number", _lbl(
        r"Case\s*(?:No\.?|Number|#)|Docket\s*(?:No\.?|#)|Civil\s+N[uú]m\.?|Crim\.?\s+N[uú]m\.?|Caso\s+N[uú]m\.?|Expediente(?:\s+N[uú]m\.?)?",
        r"[A-Z0-9][A-Z0-9\-:/. ]{4,32}",
    ), lambda v: not LEGAL_CITATION_RE.match(v.strip())),
    ("party", _lbl(
        r"Plaintiff|Defendant|Petitioner|Respondent|Claimant|Witness|Minor|"
        r"Demandante|Demandado|Peticionario|Querellante|Querellado|Testigo|Compareciente|"
        r"Otorgante|Comprador|Vendedor|Causante|Imputado|Acusado|Parte\s+(?:Demandante|Demandada|Peticionaria)",
        r"[A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ'.\-]+(?:\s+[A-Za-zÁÉÍÓÚÑáéíóúñ'.\-]+){1,5}",
    ), None),
    ("deed_number", _lbl(
        r"Escritura\s+(?:P[uú]blica\s+)?N[uú]m\.?|Protocolo\s+N[uú]m\.?|Deed\s*(?:No\.?|Number|#)|Affidavit\s*N[uú]m\.?",
        r"[A-Z0-9\-]{1,16}(?:\s+de\s+\d{4})?",
    ), None),
    ("catastro", _lbl(
        r"(?:N[uú]m\.?\s*(?:de\s+)?)?Catastro|Finca\s+N[uú]m\.?|N[uú]mero\s+de\s+Finca|CRIM\s*(?:No\.?|N[uú]m\.?|#)",
        r"[0-9][0-9\-]{3,24}",
    ), None),
]

MEDICAL_LABELED: list[LabeledRule] = [
    ("name", _lbl(
        r"Patient(?:\s+Name)?|Nombre\s+del?\s+Paciente|Paciente|Asegurado|Suscriptor",
        r"[A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ'.\-]+(?:\s+[A-Za-zÁÉÍÓÚÑáéíóúñ'.\-]+){1,4}",
    ), None),
    ("mrn", _lbl(
        r"MRN|Medical\s+Record(?:\s+(?:No\.?|Number|#))?|R[eé]cord\s+M[eé]dico|Expediente\s+M[eé]dico|Chart\s*(?:No\.?|#)|Patient\s+ID",
        r"[A-Z0-9\-]{4,18}",
    ), None),
    ("policy_number", _lbl(
        r"Policy\s*(?:No\.?|Number|#)|P[oó]liza(?:\s+N[uú]m\.?)?|Insurance\s+(?:ID|No\.?|#)|Plan\s+M[eé]dico(?:\s+(?:ID|N[uú]m\.?))?|"
        r"Member\s+ID|Subscriber\s+ID|Medicare\s+(?:ID|MBI)|Medicaid\s+ID|Contrato\s+M[eé]dico",
        r"[A-Z0-9\-]{5,22}",
    ), None),
    ("medical_date", _lbl(
        r"Admit\s+Date|Admission\s+Date|Discharge\s+Date|Service\s+Date|Date\s+of\s+Service|"
        r"Fecha\s+de\s+(?:Admisi[oó]n|Alta|Servicio|Cita|Procedimiento)",
        r"(?:\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}|\d{4}[/\-.]\d{1,2}[/\-.]\d{1,2})",
    ), None),
]


@dataclass(frozen=True)
class Profile:
    """A compliance & profession privacy profile."""
    id: str
    name_en: str
    name_es: str
    description_en: str
    description_es: str
    frameworks: tuple[str, ...]
    column_rules: tuple[tuple[str, re.Pattern], ...]
    patterns: tuple[PatternRule, ...]
    labeled_rules: tuple[LabeledRule, ...]
    preserve_financial: bool = True
    preserve_legal_citations: bool = False
    preserve_clinical_codes: bool = False
    redact_quasi: bool = True
    disclaimer_en: str = ""
    disclaimer_es: str = ""
    quick_prompts_es: tuple[str, ...] = ()
    quick_prompts_en: tuple[str, ...] = ()
    safe_col_patterns: tuple[re.Pattern, ...] = field(default_factory=tuple)

    def should_preserve_value(self, kind: str, value: str) -> bool:
        """Protect accounting numbers, legal citations, or clinical codes from false positives."""
        v = value.strip()
        if self.preserve_financial and kind not in ("ssn", "itin", "ein", "routing", "bank_account", "card", "phone", "dob", "medical_date"):
            if FINANCIAL_SAFE_RE.match(v):
                return True
        if self.preserve_legal_citations and kind not in ("ssn", "itin", "email", "phone"):
            if LEGAL_CITATION_RE.match(v):
                return True
        if self.preserve_clinical_codes and kind not in ("ssn", "itin", "mrn", "policy_number", "dob", "medical_date"):
            if CLINICAL_CODE_RE.match(v):
                return True
        return False

    def is_safe_column(self, col_name: str) -> bool:
        norm = normalize_col(col_name)
        return any(rx.match(norm) for rx in self.safe_col_patterns)

    def classify_column(self, col_name: str) -> str | None:
        norm = normalize_col(col_name)
        if not norm or self.is_safe_column(norm):
            return None
        for kind, rx in self.column_rules:
            if rx.search(norm):
                return kind
        return None

    def classify_quasi_column(self, col_name: str) -> str | None:
        norm = normalize_col(col_name)
        if not norm or self.is_safe_column(norm):
            return None
        for kind, rx in QUASI_COLUMNS_BILINGUAL:
            if rx.search(norm):
                return kind
        return None

    def scan_text(self, text: str) -> list[Span]:
        """Run profile-specific regex patterns and bilingual labeled-field extractors."""
        spans: list[Span] = []
        for kind, rx, check in self.patterns:
            for m in rx.finditer(text):
                v = m.group().strip()
                if not v or self.should_preserve_value(kind, v):
                    continue
                if check is not None and not check(v):
                    continue
                spans.append(Span(m.start(), m.end(), kind, v, priority=7))
        for kind, rx, check in self.labeled_rules:
            for m in rx.finditer(text):
                v = m.group(1).strip().rstrip(".,;:")
                if not v or len(v) < 2 or self.should_preserve_value(kind, v):
                    continue
                if check is not None and not check(v):
                    continue
                s = m.start(1)
                e = s + len(v)
                spans.append(Span(s, e, kind, v, priority=8))
        return spans


PROFILES: dict[str, Profile] = {
    "max": Profile(
        id="max",
        name_en="Maximum Protection (All Professions)",
        name_es="Protección Máxima (Todas las Profesiones)",
        description_en="Combines Universal PII, Legal/Notarial (PR & US), CPA/Financial (IRS/FINRA), and Medical (HIPAA) shields.",
        description_es="Combina PII Universal, Legal/Notarial (PR y EE.UU.), CPA/Finanzas (IRS/Hacienda/FINRA) y Médico (HIPAA).",
        frameworks=(
            "Reglas de Conducta Profesional PR (ER-2025-02: 1.6, 1.19, 4.4)",
            "IRS Pub 4557 & IRC § 7216",
            "HIPAA Safe Harbor",
            "FINRA / GLBA",
            "SOC 2 / ISO 27001",
        ),
        column_rules=tuple(UNIVERSAL_COLUMNS + CPA_COLUMNS + LEGAL_COLUMNS + MEDICAL_COLUMNS),
        patterns=tuple(UNIVERSAL_PATTERNS + CPA_PATTERNS + LEGAL_PATTERNS + MEDICAL_PATTERNS),
        labeled_rules=tuple(UNIVERSAL_LABELED + CPA_LABELED + LEGAL_LABELED + MEDICAL_LABELED),
        preserve_financial=True,
        preserve_legal_citations=True,
        preserve_clinical_codes=True,
        redact_quasi=True,
        safe_col_patterns=(SAFE_NUMERIC_ACCOUNTING_COLS, SAFE_LEGAL_COLS, SAFE_MEDICAL_COLS),
        disclaimer_es="Todo contenido generado por IA debe ser revisado por un profesional cualificado antes de utilizarse ante clientes, agencias o tribunales (Regla 1.19 PR).",
        disclaimer_en="All AI-generated output must be verified by a qualified professional before reliance or filing.",
        quick_prompts_es=(
            "Resume los hallazgos principales y detecta inconsistencias o datos faltantes.",
            "Identifica duplicados, anomalías o riesgos importantes en estos documentos.",
            "Prepara un resumen ejecutivo estructurado listo para revisión profesional.",
        ),
        quick_prompts_en=(
            "Summarize the key findings and flag any inconsistencies or missing data.",
            "Identify duplicates, anomalies, or notable risks across these files.",
            "Draft a structured executive summary ready for professional review.",
        ),
    ),
    "legal": Profile(
        id="legal",
        name_en="Legal & Notarial (PR & US)",
        name_es="Abogados y Notarios (PR y EE.UU.)",
        description_en="Aligned with Puerto Rico Rules of Professional Conduct (ER-2025-02: Rules 1.6, 1.19, 4.4, 5.3) & ABA. Masks parties, dockets, deeds, catastro, and metadata while preserving legal citations.",
        description_es="Alineado con las Reglas de Conducta Profesional de PR (ER-2025-02: Reglas 1.6, 1.19, 4.4, 5.3) y ABA. Protege partes, casos, escrituras, catastro y metadatos preservando citas legales.",
        frameworks=(
            "Reglas de Conducta Profesional PR (ER-2025-02: Reglas 1.6, 1.19, 4.4, 5.1, 5.3)",
            "ABA Model Rules 1.1, 1.6, 5.3",
            "Privilegio Abogado-Cliente & Notaría PR",
        ),
        column_rules=tuple(LEGAL_COLUMNS + UNIVERSAL_COLUMNS),
        patterns=tuple(LEGAL_PATTERNS + UNIVERSAL_PATTERNS),
        labeled_rules=tuple(LEGAL_LABELED + UNIVERSAL_LABELED),
        preserve_financial=True,
        preserve_legal_citations=True,
        preserve_clinical_codes=False,
        redact_quasi=True,
        safe_col_patterns=(SAFE_LEGAL_COLS, SAFE_NUMERIC_ACCOUNTING_COLS),
        disclaimer_es="Recordatorio ético (Regla 1.19 Com. [7] y Regla 3.3 PR): La IA no sustituye el criterio jurídico ni notarial. Valide toda cita, hecho y documento antes de presentarlo ante un tribunal o autorizar un instrumento público.",
        disclaimer_en="Ethical reminder (PR Rule 1.19 / ABA): AI assists analysis but never replaces independent legal judgment. Verify every citation and fact before court filing.",
        quick_prompts_es=(
            "Resume los hechos cronológicamente y señala contradicciones o lagunas probatorias.",
            "Revisa este contrato/escritura e identifica cláusulas de riesgo, obligaciones y plazos clave.",
            "Prepara un listado de controversias legales y preguntas para la entrevista/deposición.",
        ),
        quick_prompts_en=(
            "Build a chronological summary of facts and flag evidentiary gaps or contradictions.",
            "Review this contract/deed and highlight risk clauses, obligations, and deadlines.",
            "List key legal issues and follow-up questions for client review or deposition.",
        ),
    ),
    "cpa": Profile(
        id="cpa",
        name_en="CPA, Tax & Financial (US & PR)",
        name_es="CPA, Impuestos y Finanzas (EE.UU. y PR)",
        description_en="Masks SSN, ITIN, EIN, PTIN, PR Merchant Reg, bank/ABA routing, dependents, and filing status while keeping dollar amounts, balances, and Chart of Accounts intact.",
        description_es="Protege SSN, ITIN, EIN, PTIN, Registro de Comerciante PR, cuentas/rutas bancarias, dependientes y estado civil manteniendo intactos montos, balances y cuentas contables.",
        frameworks=(
            "IRS Publication 4557",
            "IRC § 7216",
            "FTC Safeguards Rule (GLBA)",
            "Hacienda PR (Formularios 480 / W-2PR)",
            "FINRA & SOC 2",
        ),
        column_rules=tuple(CPA_COLUMNS + UNIVERSAL_COLUMNS),
        patterns=tuple(CPA_PATTERNS + UNIVERSAL_PATTERNS),
        labeled_rules=tuple(CPA_LABELED + UNIVERSAL_LABELED),
        preserve_financial=True,
        preserve_legal_citations=True,
        preserve_clinical_codes=False,
        redact_quasi=True,
        safe_col_patterns=(SAFE_NUMERIC_ACCOUNTING_COLS,),
        disclaimer_es="Verifique siempre los cálculos contributivos y reconciliaciones frente a los libros originales y normativas vigentes del IRS y Departamento de Hacienda.",
        disclaimer_en="Always verify tax calculations and reconciliations against source ledgers and current IRS/Hacienda guidance.",
        quick_prompts_es=(
            "Cuadra los totales por categoría/empleado y señala cualquier discrepancia o pago duplicado.",
            "Resume ingresos, retenciones y deducciones por contribuyente y verifica si faltan datos requeridos.",
            "Identifica transacciones inusuales o gastos que requieran documentación de soporte para auditoría.",
        ),
        quick_prompts_en=(
            "Reconcile totals by category/employee and flag discrepancies or duplicate payments.",
            "Summarize income, withholdings, and deductions per taxpayer and list missing fields.",
            "Flag unusual transactions or expenses requiring supporting documentation for audit.",
        ),
    ),
    "medical": Profile(
        id="medical",
        name_en="Medical & Healthcare (HIPAA)",
        name_es="Médicos y Salud (HIPAA Safe Harbor)",
        description_en="Masks HIPAA identifiers (patients, MRN, insurance/MBI, exact clinical dates, contacts) while keeping ICD-10/CPT codes, dosages, and lab metrics analyzable.",
        description_es="Protege los identificadores de HIPAA (pacientes, MRN, pólizas/planes médicos, fechas clínicas exactas y contactos) preservando códigos ICD-10/CPT, dosis y resultados clínicos.",
        frameworks=(
            "HIPAA Privacy Rule (45 CFR § 164.514 Safe Harbor)",
            "HIPAA Security Rule",
            "HITECH Act",
        ),
        column_rules=tuple(MEDICAL_COLUMNS + UNIVERSAL_COLUMNS),
        patterns=tuple(MEDICAL_PATTERNS + UNIVERSAL_PATTERNS),
        labeled_rules=tuple(MEDICAL_LABELED + UNIVERSAL_LABELED),
        preserve_financial=True,
        preserve_legal_citations=False,
        preserve_clinical_codes=True,
        redact_quasi=True,
        safe_col_patterns=(SAFE_MEDICAL_COLS, SAFE_NUMERIC_ACCOUNTING_COLS),
        disclaimer_es="Herramienta de apoyo administrativo y analítico. No sustituye el criterio clínico ni reemplaza el BAA requerido para flujos regulados con PHI.",
        disclaimer_en="Analytical and administrative support only. Does not replace clinical judgment or applicable BAA obligations.",
        quick_prompts_es=(
            "Resume la evolución clínica, medicamentos y resultados de laboratorio clave por paciente.",
            "Identifica citas/servicios con códigos de facturación inconsistentes o información incompleta.",
            "Organiza un resumen estructurado para referencia o auditoría clínica sin datos identificables.",
        ),
        quick_prompts_en=(
            "Summarize clinical progression, medications, and key lab results per patient.",
            "Flag billing/coding inconsistencies or missing fields across encounter records.",
            "Generate a structured de-identified clinical summary for review.",
        ),
    ),
    "universal": Profile(
        id="universal",
        name_en="General / Personal Privacy",
        name_es="Uso General / Privacidad Personal",
        description_en="Zero-setup privacy shield for anyone analyzing spreadsheets, contracts, HR lists, or personal files locally.",
        description_es="Escudo universal sin configuración para cualquier persona o empresa que quiera analizar Excel, Word o PDFs manteniendo sus datos privados.",
        frameworks=("ISO 27001", "SOC 2", "Privacidad Personal Local-First"),
        column_rules=tuple(UNIVERSAL_COLUMNS),
        patterns=tuple(UNIVERSAL_PATTERNS),
        labeled_rules=tuple(UNIVERSAL_LABELED),
        preserve_financial=True,
        preserve_legal_citations=False,
        preserve_clinical_codes=False,
        redact_quasi=True,
        safe_col_patterns=(SAFE_NUMERIC_ACCOUNTING_COLS,),
        disclaimer_es="Los datos originales nunca salieron de tu computadora. Revisa las respuestas generadas por la IA antes de tomar decisiones críticas.",
        disclaimer_en="Original data never left your computer. Review AI-generated answers before making critical decisions.",
        quick_prompts_es=(
            "Resume este documento en puntos clave y extrae las métricas más importantes.",
            "Encuentra errores, filas duplicadas o datos incompletos en los archivos cargados.",
            "Organiza la información en una tabla comparativa clara.",
        ),
        quick_prompts_en=(
            "Summarize these files in bullet points and extract the most important metrics.",
            "Find errors, duplicate rows, or missing values across the uploaded files.",
            "Organize the key details into a clear comparison table.",
        ),
    ),
}


def get_profile(profile_id: str | None) -> Profile:
    key = (profile_id or "max").strip().lower()
    if key not in PROFILES:
        valid = ", ".join(sorted(PROFILES))
        raise ValueError(f"Unknown privacy profile '{profile_id}'. Available: {valid}")
    return PROFILES[key]


def list_profiles() -> list[dict]:
    return [
        {
            "id": p.id,
            "name_en": p.name_en,
            "name_es": p.name_es,
            "description_en": p.description_en,
            "description_es": p.description_es,
            "frameworks": list(p.frameworks),
            "disclaimer_es": p.disclaimer_es,
            "disclaimer_en": p.disclaimer_en,
            "quick_prompts_es": list(p.quick_prompts_es),
            "quick_prompts_en": list(p.quick_prompts_en),
        }
        for p in PROFILES.values()
    ]
