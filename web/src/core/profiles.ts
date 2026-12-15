/**
 * Bilingual (EN/ES) US & Puerto Rico multi-profession privacy profiles.
 * Shared core usable across Web App, Chrome Extension, and Excel Add-in.
 */

export interface Span {
  start: number;
  end: number;
  kind: string;
  value: string;
  group?: string;
  priority: number;
}

export type PatternRule = {
  kind: string;
  rx: RegExp;
  check?: (v: string) => boolean;
};

export type LabeledRule = {
  kind: string;
  rx: RegExp;
  check?: (v: string) => boolean;
};

export interface Profile {
  id: string;
  name_en: string;
  name_es: string;
  description_en: string;
  description_es: string;
  frameworks: string[];
  columnRules: Array<[string, RegExp]>;
  patterns: PatternRule[];
  labeledRules: LabeledRule[];
  preserveFinancial: boolean;
  preserveLegalCitations: boolean;
  preserveClinicalCodes: boolean;
  redactQuasi: boolean;
  disclaimer_es: string;
  disclaimer_en: string;
  quick_prompts_es: string[];
  quick_prompts_en: string[];
  safeColPatterns: RegExp[];
}

export function stripAccents(s: string): string {
  return s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
}

export function normalizeCol(name: string): string {
  return stripAccents(name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// -- Validators --------------------------------------------------------------

export function validLuhn(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let total = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) {
      d = d > 4 ? d * 2 - 9 : d * 2;
    }
    total += d;
    alt = !alt;
  }
  return total % 10 === 0;
}

export function validIban(raw: string): boolean {
  const v = raw.replace(/\s+/g, "").toUpperCase();
  if (v.length < 15 || v.length > 34) return false;
  const rearranged = v.slice(4) + v.slice(0, 4);
  let mod = 0;
  for (const ch of rearranged) {
    const code = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of code) {
      mod = (mod * 10 + (d.charCodeAt(0) - 48)) % 97;
    }
  }
  return mod === 1;
}

export function validAbaRouting(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  if (digits.length !== 9) return false;
  const prefix = parseInt(digits.slice(0, 2), 10);
  if (!((prefix >= 0 && prefix <= 12) || (prefix >= 21 && prefix <= 32) || (prefix >= 61 && prefix <= 72) || prefix === 80)) {
    return false;
  }
  const d = Array.from(digits, (c) => parseInt(c, 10));
  return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8])) % 10 === 0;
}

export function validEin(raw: string): boolean {
  const m = raw.trim().match(/^(\d{2})-(\d{7})$/);
  if (!m) return false;
  const prefix = parseInt(m[1], 10);
  const invalid = new Set([0, 7, 8, 9, 17, 18, 19, 28, 29, 49, 69, 70, 78, 79, 89, 96, 97]);
  return !invalid.has(prefix);
}

export function validItin(raw: string): boolean {
  const m = raw.trim().match(/^9\d{2}-(\d{2})-\d{4}$/);
  if (!m) return false;
  const mid = parseInt(m[1], 10);
  return (mid >= 50 && mid <= 65) || (mid >= 70 && mid <= 88) || (mid >= 90 && mid <= 92) || (mid >= 94 && mid <= 99);
}

export function validMbi(raw: string): boolean {
  const clean = raw.replace(/[-\s]/g, "").toUpperCase();
  return /^[1-9][AC-HJKMNPQRT-Y][AC-HJKMNPQRT-Y0-9]\d[AC-HJKMNPQRT-Y][AC-HJKMNPQRT-Y0-9]\d[AC-HJKMNPQRT-Y]{2}\d{2}$/.test(clean);
}

export function validPublicIp(raw: string): boolean {
  const parts = raw.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return false;
  if (a === 192 && b === 168) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 169 && b === 254) return false;
  if (a === 192 && b === 0 && parts[2] === 2) return false;
  if (a === 198 && b === 51 && parts[2] === 100) return false;
  if (a === 203 && b === 0 && parts[2] === 113) return false;
  return true;
}

// -- Preservation filters ----------------------------------------------------

const FINANCIAL_SAFE_RE =
  /^(?:[-+]?\$?\s*\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?|[-+]?\$\s*\d+(?:\.\d{1,4})?|\(\s*\$?\d{1,3}(?:,\d{3})*(?:\.\d{1,4})?\s*\)|\d+(?:\.\d+)?%|(?:19|20)\d{2})$/;

const LEGAL_CITATION_RE =
  /^(?:(?:Regla|Rule|Art[ií]culo|Art\.|Secci[oó]n|Sec\.|Ley|Law|Canon|C[aá]non|IRC)\s+[\dA-Za-z.\-§() ]+|\d+\s+L\.P\.R\.A\.?\s+§?\s*[\dA-Za-z.\-]+|\d+\s+(?:U\.S\.C\.|C\.F\.R\.|D\.P\.R\.|F\.\d+d|U\.S\.)\s+[\dA-Za-z.\-§ ]+|(?:ER|TSPR|KLCE|KLAN)-\d{4}-\d+)$/i;

const CLINICAL_CODE_RE = /^(?:[A-TV-Z]\d{2}(?:\.[0-9A-Z]{1,4})?|\d{5})$/;

const SAFE_NUMERIC_ACCOUNTING_COLS =
  /^(?:amount|monto|importe|total|subtotal|balance|saldo|debit|debito|credit|credito|gross|bruto|net|neto|salary|salario|wage|sueldo|bonus|bono|commission|comision|tax|impuesto|contribucion|withholding|retencion|deduction|deduccion|credit_?amount|income|ingreso|expense|gasto|revenue|venta|sales|cost|costo|profit|ganancia|loss|perdida|rate|tasa|percent|porcentaje|qty|quantity|cantidad|hours|horas|units|unidades|account_?code|codigo_?cuenta|gl_?code|gl_?account|coa|chart_?of_?account|category|categoria|fiscal_?year|tax_?year|ano_?fiscal|year|ano|quarter|trimestre|month|mes|period|periodo|depreciation|amortization|asset|activo|liability|pasivo|equity|capital|cash|efectivo|ivu|fica|medicare_?tax|ss_?tax|futa|suta|sinot|choferil)$/i;

const SAFE_LEGAL_COLS =
  /^(?:statute|ley|articulo|regla|rule|citation|cita|jurisdiction|jurisdiccion|court|tribunal|sala|status|estatus|tipo_?caso)$/i;

const SAFE_MEDICAL_COLS =
  /^(?:icd10|icd_?10|cpt|cpt_?code|hcpcs|drg|diagnosis_?code|procedure_?code|dosage|dosis|unit|unidad|lab_?value|resultado|vital|bp|pulse|temp|bmi|weight|peso|height|estatura)$/i;

// -- Column Rules ------------------------------------------------------------

const UNIVERSAL_COLUMNS: Array<[string, RegExp]> = [
  ["secret", /(?:password|passwd|contrasena|clave|secret|api_?key|token|pin_?code|access_?key)/i],
  ["ssn", /(?:^|_)(?:ssn|ss_?num|ss_?no|social_?security|seguro_?social|num_?seguro_?social|nss|ss)(?:$|_)/i],
  ["itin", /(?:^|_)(?:itin|individual_?tax_?id)(?:$|_)/i],
  ["id_number", /(?:passport|pasaporte|driver_?s?_?licen[cs]e|licencia_?conducir|num_?licencia|national_?id|cedula|identificacion|id_?gobierno|gov_?id|iban|sin_?number|tax_?id|tin)(?:$|_)/i],
  ["email", /(?:e_?mail|correo|correo_?electronico)/i],
  ["phone", /(?:phone|telefono|tel_?cel|celular|movil|mobile|fax|whatsapp|contacto_?tel)/i],
  ["first_name", /(?:^|_)(?:first|given|primer|segundo)_?(?:name|nombre)(?:$|_)/i],
  ["last_name", /(?:^|_)(?:last|family|sur|paterno|materno)_?(?:name|apellido)(?:$|_)|(?:^|_)apellidos?(?:$|_)/i],
  ["dependent", /(?:depend(?:ent|iente)s?|beneficiar(?:y|io|ia)s?|hijos?|menores?|spouse|conyuge|espos[oa]|emergency_?contact|contacto_?emergencia)/i],
  ["marital_status", /(?:marital_?status|estado_?civil|filing_?status|estatus_?contributivo|estatus_?civil|civil_?status)/i],
  ["name", /(?:^|_)(?:full_?name|nombre_?completo|nombre_?cliente|nombre_?empleado|nombre_?paciente|nombre_?contribuyente|nombre_?persona|taxpayer_?name|client_?name|employee_?name|customer_?name|person_?name|owner_?name|holder_?name|titular|contribuyente|empleado|cliente|solicitante|propietario|nombre|name)(?:$|_)/i],
  ["address", /^(?!.*(?:ip|mac|email|web|url)_?addr).*(?:address|direccion|domicilio|residencia|street|calle|urbanizacion|urb|barrio|apartamento|mailing_?addr|physical_?addr|dir_?postal|dir_?fisica)/i],
  ["bank_account", /(?:bank_?acc(?:ount|t)?|cuenta_?bancaria|num_?cuenta_?banc|checking_?acc|savings_?acc|account_?number|numero_?de_?cuenta|num_?cuenta|direct_?deposit_?acc|ach_?account)/i],
  ["routing", /(?:routing|aba_?num|numero_?ruta|ruta_bancaria|bank_?routing|transit_?num)/i],
  ["card", /(?:credit_?card|debit_?card|card_?num|tarjeta|num_?tarjeta)/i],
  ["dob", /(?:^|_)(?:dob|date_?of_?birth|birth_?date|birthday|fecha_?nacimiento|fecha_?nac|f_?nac|nacimiento)(?:$|_)/i],
];

const CPA_COLUMNS: Array<[string, RegExp]> = [
  ["ein", /(?:^|_)(?:ein|fein|employer_?id|patronal|seguro_?social_?patronal|num_?patronal|federal_?id)(?:$|_)/i],
  ["ptin", /(?:^|_)(?:ptin|preparer_?id|num_?especialista)(?:$|_)/i],
  ["merchant_reg", /(?:registro_?comerciante|merchant_?reg|ivu_?num|certificado_?comerciante)/i],
  ["brokerage_account", /(?:brokerage|corretaje|crd_?num|investment_?acc|ira_?acc|401k_?acc|retirement_?acc|portfolio_?id|custodian_?acc)/i],
  ["tax_form_id", /(?:control_?number|num_?control_?480|confirmacion_?suri|suri_?id|hacienda_?id)/i],
];

const LEGAL_COLUMNS: Array<[string, RegExp]> = [
  ["case_number", /(?:case_?num|case_?no|docket|expediente|num_?caso|numero_?caso|civil_?num|crim_?num|radicacion)/i],
  ["party", /(?:plaintiff|defendant|petitioner|respondent|claimant|witness|minor|ward|demandante|demandado|peticionario|querellante|querellado|testigo|compareciente|otorgante|comprador|vendedor|heredero|causante|imputado|acusado|representado)/i],
  ["deed_number", /(?:escritura|protocolo|deed_?num|notarial_?num|instrumento_?publico|affidavit_?num)/i],
  ["catastro", /(?:catastro|finca|num_?finca|crim_?num|parcel_?id|registro_?propiedad|folio_?tomo)/i],
];

const MEDICAL_COLUMNS: Array<[string, RegExp]> = [
  ["mrn", /(?:^|_)(?:mrn|medical_?record|record_?medico|num_?expediente_?medico|chart_?num|patient_?id|id_?paciente)(?:$|_)/i],
  ["policy_number", /(?:policy_?num|poliza|num_?poliza|insurance_?id|plan_?medico|member_?id|subscriber_?id|medicare_?id|mbi|medicaid_?id|group_?number|num_?contrato_?salud)/i],
  ["name", /(?:^|_)(?:patient|paciente|asegurado|suscriptor|medico_?tratante|attending)(?:$|_)/i],
  ["medical_date", /(?:admit_?date|admission_?date|discharge_?date|fecha_?admision|fecha_?alta|fecha_?servicio|service_?date|visit_?date|fecha_?cita|fecha_?procedimiento|date_?of_?death|fecha_?defuncion)/i],
  ["device_id", /(?:device_?serial|implant_?id|udi|num_?serie_?dispositivo)/i],
];

export const QUASI_COLUMNS_BILINGUAL: Array<[string, RegExp]> = [
  ["dob", /(?:^|_)(?:dob|birth_?date|date_?of_?birth|birthday|fecha_?nacimiento|fecha_?nac|nacimiento)(?:$|_)/i],
  ["postal_code", /(?:^|_)(?:zip|zip_?code|postal_?code|codigo_?postal|cp)(?:$|_)/i],
  ["city", /(?:^|_)(?:city|ciudad|municipio|pueblo|town|locality)(?:$|_)/i],
  ["company", /(?:^|_)(?:company|empresa|patrono|empleador|employer|organizacion|negocio|business_?name)(?:$|_)/i],
  ["job_title", /(?:^|_)(?:job_?title|puesto|cargo|ocupacion|occupation|position|profesion)(?:$|_)/i],
];

// -- Free-Text Regex Patterns ------------------------------------------------

const ALLOWED_EMAIL_DOMAINS = /@(?:[\w.-]+\.)?(?:example\.(?:com|org|net)|[\w-]+\.(?:test|invalid|example|localhost))$/i;

const UNIVERSAL_PATTERNS: PatternRule[] = [
  {
    kind: "email",
    rx: /(?<![\w.+-])[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}(?![\w-])/g,
    check: (v) => !ALLOWED_EMAIL_DOMAINS.test(v),
  },
  {
    kind: "ssn",
    rx: /(?<![\w-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-])/g,
  },
  {
    kind: "ssn",
    rx: /(?<![\w*])(?:\*{3}|X{3})-(?:\*{2}|X{2})-\d{4}(?![\w-])/gi,
  },
  {
    kind: "itin",
    rx: /(?<![\w-])9\d{2}-\d{2}-\d{4}(?![\w-])/g,
    check: validItin,
  },
  {
    kind: "address",
    rx: /\b(?:Urb\.?|Urbanizaci[oó]n|Cond\.?|Condominio|Bo\.?|Barrio|Sector|Res\.?|Residencial|Carr\.?|Carretera|Ave\.?|Avenida|Calle|C\/)\s+[A-ZÁÉÍÓÚÑ0-9][^\n,;|]{3,65}(?:,\s*(?:Apt\.?|Suite|Ste\.?|Unidad|Casa|Buz[oó]n|Km\.?|Hm\.?|Bloque|Calle|PR|Puerto Rico)[^\n;|]{1,40})?/gi,
  },
  {
    kind: "address",
    rx: /\b\d{1,6}\s+[A-Za-zÁÉÍÓÚÑáéíóúñ0-9.\- ]{2,40}\s+(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Boulevard|Blvd\.?|Drive|Dr\.?|Lane|Ln\.?|Court|Ct\.?|Way|Parkway|Pkwy\.?|Circle|Cir\.?)(?:\s*,?\s*(?:Apt\.?|Suite|Ste\.?|Unit|#)\s*[A-Za-z0-9\-]+)?\b/gi,
  },
  {
    kind: "address",
    rx: /\b(?:P\.?\s*O\.?\s*Box|Apartado(?:\s+Postal)?|HC\s*\d+\s*Box)\s+[A-Za-z0-9\-]{2,16}\b/gi,
  },
  {
    kind: "postal_code",
    rx: /(?<![\w-])\d{5}-\d{4}(?![\w-])/g,
  },
  {
    kind: "phone",
    rx: /(?<![\w+])(?:\+?1[ .-]?)?(?:\((?:787|939|\d{3})\)|(?:787|939|\d{3}))[ .-]\d{3}[ .-]\d{4}(?!\w)/g,
  },
  {
    kind: "id_number",
    rx: /(?<![\w])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?(?!\w)/g,
    check: validIban,
  },
  {
    kind: "card",
    rx: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g,
    check: validLuhn,
  },
  {
    kind: "ipv4",
    rx: /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)/g,
    check: validPublicIp,
  },
  {
    kind: "secret",
    rx: /\b(?:AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9_]{16,}|whsec_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})\b/g,
  },
];

const CPA_PATTERNS: PatternRule[] = [
  { kind: "ein", rx: /(?<![\w-])\d{2}-\d{7}(?![\w-])/g, check: validEin },
  { kind: "ptin", rx: /\bP\d{8}\b/g },
  { kind: "merchant_reg", rx: /(?<![\w-])\d{7}-\d{4}(?![\w-])/g },
  { kind: "tax_form_id", rx: /(?<![\w-])\d{9,12}-\d{2}(?![\w-])/g },
];

const LEGAL_PATTERNS: PatternRule[] = [
  {
    kind: "case_number",
    rx: /\b(?:SJ|BY|CA|PO|MA|AR|AG|FA|GU|HU|AI|UT)\d{4}(?:CV|CR|RF|EV|VP|JV|AL)\d{4,6}\b|\b[A-Z]{1,2}\s+(?:AC|CD|PE|DI|RF|CR|CI|AL|EX|JV)\d{4}-\d{3,6}\b|\b\d{1,2}:\d{2}-(?:cv|cr|bk|mc|mj)-\d{4,6}(?:-[A-Z]{2,4})?\b/g,
  },
  { kind: "catastro", rx: /\b\d{3}-\d{3}-\d{3}-\d{2}-\d{3}\b/g },
];

const MEDICAL_PATTERNS: PatternRule[] = [
  {
    kind: "policy_number",
    rx: /\b[1-9][AC-HJKMNPQRT-Y][AC-HJKMNPQRT-Y0-9]\d-?[AC-HJKMNPQRT-Y][AC-HJKMNPQRT-Y0-9]\d-?[AC-HJKMNPQRT-Y]{2}\d{2}\b/g,
    check: validMbi,
  },
  { kind: "mrn", rx: /\bMRN[-#: ]?[A-Z0-9]{5,14}\b/gi },
];

// -- Contextual Labeled-Field Extractors -------------------------------------

function lbl(labelRx: string, valRx = "[^\\n\\r;|]{2,90}"): RegExp {
  return new RegExp(`(?:^|(?<=[\\s,;|(]))(?:${labelRx})\\s*[:#=\\-]\\s*(${valRx})`, "gim");
}

const UNIVERSAL_LABELED: LabeledRule[] = [
  { kind: "ssn", rx: lbl("SSN|Social\\s+Security(?:\\s+(?:No|Number|Num\\.?))?|Seguro\\s+Social|N[uú]m\\.?\\s*(?:de\\s+)?Seguro\\s+Social|NSS", "(?:\\d{3}[-\\s]?\\d{2}[-\\s]?\\d{4}|(?:\\*{3}|X{3})-(?:\\*{2}|X{2})-\\d{4})") },
  { kind: "itin", rx: lbl("ITIN|Individual\\s+Tax(?:payer)?\\s+ID", "9\\d{2}[-\\s]?\\d{2}[-\\s]?\\d{4}") },
  { kind: "name", rx: lbl("Full\\s+Name|Nombre\\s+Completo|Nombre(?:\\s+del?\\s+(?:Cliente|Empleado|Contribuyente|Solicitante|Titular))?|Taxpayer(?:\\s+Name)?|Employee\\s+Name|Client\\s+Name|Contribuyente|Empleado|Titular", "[A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ'.\\-]+(?:\\s+[A-ZÁÉÍÓÚÑa-z][A-Za-zÁÉÍÓÚÑáéíóúñ'.\\-]+){1,4}") },
  { kind: "dependent", rx: lbl("Spouse(?:\\s+Name)?|C[oó]nyuge|Espos[oa]|Dependent(?:s|\\s+Name)?|Dependiente(?:s)?|Beneficiar(?:y|io|ia)|Emergency\\s+Contact|Contacto\\s+de\\s+Emergencia", "[A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ'.\\-]+(?:\\s+[A-Za-zÁÉÍÓÚÑáéíóúñ'.\\-]+){0,5}") },
  { kind: "marital_status", rx: lbl("Marital\\s+Status|Filing\\s+Status|Estado\\s+Civil|Estatus\\s+(?:Civil|Contributivo)", "(?:Married\\s+Filing\\s+(?:Jointly|Separately)|Head\\s+of\\s+Household|Qualifying\\s+(?:Widow(?:er)?|Surviving\\s+Spouse)|Single|Married|Divorced|Widowed|Separated|MFJ|MFS|HOH|QSS|Casad[oa](?:\\s+(?:rindiendo\\s+)?(?:en\\s+conjunto|por\\s+separado))?|Solter[oa]|Divorciad[oa]|Viud[oa]|Jefe\\s+de\\s+Familia|Separad[oa])") },
  { kind: "address", rx: lbl("(?:Residential|Mailing|Physical|Home)?\\s*Address|Direcci[oó]n(?:\\s+(?:Residencial|Postal|F[ií]sica))?|Domicilio", "[^\\n\\r;|]{6,110}") },
  { kind: "dob", rx: lbl("DOB|Date\\s+of\\s+Birth|Birth\\s*Date|Fecha\\s+de\\s+Nacimiento|F\\.?\\s*Nac\\.?", "(?:\\d{1,2}[/\\-.]\\d{1,2}[/\\-.]\\d{2,4}|\\d{4}[/\\-.]\\d{1,2}[/\\-.]\\d{1,2})") },
  { kind: "bank_account", rx: lbl("(?:Bank\\s+)?Account\\s*(?:No\\.?|Number|Num\\.?|#)|Cuenta\\s+Bancaria|N[uú]m\\.?\\s*(?:de\\s+)?Cuenta(?:\\s+Bancaria)?|Checking|Savings", "[A-Z0-9][A-Z0-9\\- ]{5,22}"), check: (v) => (v.match(/\d/g) || []).length >= 5 },
  { kind: "routing", rx: lbl("(?:Bank\\s+)?Routing\\s*(?:No\\.?|Number|Num\\.?|#)?|ABA(?:\\s+Number)?|N[uú]m\\.?\\s*(?:de\\s+)?Ruta(?:\\s+Bancaria)?|Ruta\\s+Bancaria", "\\d{9}"), check: validAbaRouting },
  { kind: "id_number", rx: lbl("Driver'?s?\\s+Licen[cs]e(?:\\s+(?:No\\.?|Number|#))?|Licencia\\s+de\\s+Conducir|Passport(?:\\s+(?:No\\.?|Number|#))?|Pasaporte", "[A-Z0-9\\-]{5,18}") },
];

const CPA_LABELED: LabeledRule[] = [
  { kind: "ein", rx: lbl("EIN|FEIN|Employer\\s+ID(?:\\s+Number)?|Seguro\\s+Social\\s+Patronal|N[uú]m\\.?\\s*Patronal", "\\d{2}-\\d{7}"), check: validEin },
  { kind: "merchant_reg", rx: lbl("Registro\\s+de\\s+Comerciante|Merchant\\s+Reg(?:istration)?(?:\\s+(?:No\\.?|#))?|N[uú]m\\.?\\s*Comerciante", "\\d{7}-\\d{4}") },
  { kind: "brokerage_account", rx: lbl("Brokerage\\s+Account|Cuenta\\s+de\\s+Corretaje|CRD\\s*(?:No\\.?|#)|Portfolio\\s+Account|IRA\\s+Account", "[A-Z0-9\\-]{5,20}") },
];

const LEGAL_LABELED: LabeledRule[] = [
  { kind: "case_number", rx: lbl("Case\\s*(?:No\\.?|Number|#)|Docket\\s*(?:No\\.?|#)|Civil\\s+N[uú]m\\.?|Crim\\.?\\s+N[uú]m\\.?|Caso\\s+N[uú]m\\.?|Expediente(?:\\s+N[uú]m\\.?)?", "[A-Z0-9][A-Z0-9\\-:/. ]{4,32}"), check: (v) => !LEGAL_CITATION_RE.test(v.trim()) },
  { kind: "party", rx: lbl("Plaintiff|Defendant|Petitioner|Respondent|Claimant|Witness|Minor|Demandante|Demandado|Peticionario|Querellante|Querellado|Testigo|Compareciente|Otorgante|Comprador|Vendedor|Causante|Imputado|Acusado|Parte\\s+(?:Demandante|Demandada|Peticionaria)", "[A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ'.\\-]+(?:\\s+[A-Za-zÁÉÍÓÚÑáéíóúñ'.\\-]+){1,5}") },
  { kind: "deed_number", rx: lbl("Escritura\\s+(?:P[uú]blica\\s+)?N[uú]m\\.?|Protocolo\\s+N[uú]m\\.?|Deed\\s*(?:No\\.?|Number|#)|Affidavit\\s*N[uú]m\\.?", "[A-Z0-9\\-]{1,16}(?:\\s+de\\s+\\d{4})?") },
  { kind: "catastro", rx: lbl("(?:N[uú]m\\.?\\s*(?:de\\s+)?)?Catastro|Finca\\s+N[uú]m\\.?|N[uú]mero\\s+de\\s+Finca|CRIM\\s*(?:No\\.?|N[uú]m\\.?|#)", "[0-9][0-9\\-]{3,24}") },
];

const MEDICAL_LABELED: LabeledRule[] = [
  { kind: "name", rx: lbl("Patient(?:\\s+Name)?|Nombre\\s+del?\\s+Paciente|Paciente|Asegurado|Suscriptor", "[A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ'.\\-]+(?:\\s+[A-Za-zÁÉÍÓÚÑáéíóúñ'.\\-]+){1,4}") },
  { kind: "mrn", rx: lbl("MRN|Medical\\s+Record(?:\\s+(?:No\\.?|Number|#))?|R[eé]cord\\s+M[eé]dico|Expediente\\s+M[eé]dico|Chart\\s*(?:No\\.?|#)|Patient\\s+ID", "[A-Z0-9\\-]{4,18}") },
  { kind: "policy_number", rx: lbl("Policy\\s*(?:No\\.?|Number|#)|P[oó]liza(?:\\s+N[uú]m\\.?)?|Insurance\\s+(?:ID|No\\.?|#)|Plan\\s+M[eé]dico(?:\\s+(?:ID|N[uú]m\\.?))?|Member\\s+ID|Subscriber\\s+ID|Medicare\\s+(?:ID|MBI)|Medicaid\\s+ID|Contrato\\s+M[eé]dico", "[A-Z0-9\\-]{5,22}") },
  { kind: "medical_date", rx: lbl("Admit\\s+Date|Admission\\s+Date|Discharge\\s+Date|Service\\s+Date|Date\\s+of\\s+Service|Fecha\\s+de\\s+(?:Admisi[oó]n|Alta|Servicio|Cita|Procedimiento)", "(?:\\d{1,2}[/\\-.]\\d{1,2}[/\\-.]\\d{2,4}|\\d{4}[/\\-.]\\d{1,2}[/\\-.]\\d{1,2})") },
];

export const CATEGORY_CATALOG: Record<string, { es: string; en: string; law: string }> = {
  name: { es: "Nombres y Personas", en: "Names & People", law: "Regla 1.6 PR · HIPAA · IRS 7216 · SOC 2" },
  first_name: { es: "Primer Nombre", en: "First Name", law: "Regla 1.6 PR · HIPAA · IRS 7216" },
  last_name: { es: "Apellidos", en: "Last Name", law: "Regla 1.6 PR · HIPAA · IRS 7216" },
  ssn: { es: "Seguro Social (SSN)", en: "Social Security (SSN)", law: "IRS Pub 4557 · IRC § 7216 · HIPAA · SOC 2" },
  itin: { es: "ITIN Contribuyente", en: "Taxpayer ITIN", law: "IRS Pub 4557 · IRC § 7216" },
  ein: { es: "EIN / Seguro Patronal", en: "EIN / Employer ID", law: "IRS Pub 4557 · Hacienda PR · GLBA" },
  ptin: { es: "PTIN / Especialista", en: "PTIN / Preparer ID", law: "IRS Pub 4557" },
  merchant_reg: { es: "Registro de Comerciante PR", en: "PR Merchant Reg.", law: "Hacienda PR · IRC § 7216" },
  tax_form_id: { es: "Número de Planilla / Confirmación SURI", en: "Tax Filing / SURI Confirmation ID", law: "Hacienda PR · IRS Pub 4557 · IRC § 7216" },
  address: { es: "Direcciones Residenciales", en: "Residential Addresses", law: "HIPAA Safe Harbor · Regla 1.6 PR · GLBA" },
  phone: { es: "Teléfonos / Celulares", en: "Phone Numbers", law: "HIPAA · Regla 1.6 PR · SOC 2" },
  email: { es: "Correos Electrónicos", en: "Email Addresses", law: "HIPAA · Regla 1.6 PR · SOC 2" },
  dob: { es: "Fecha de Nacimiento", en: "Date of Birth", law: "HIPAA Safe Harbor · IRS Pub 4557" },
  dependent: { es: "Dependientes / Cónyuge / Familia", en: "Dependents / Spouse", law: "IRC § 7216 · Regla 1.6 PR · HIPAA" },
  marital_status: { es: "Estado Civil / Filing Status", en: "Marital / Filing Status", law: "IRC § 7216 · Notaría PR" },
  bank_account: { es: "Cuentas Bancarias", en: "Bank Accounts", law: "FINRA · GLBA · FTC Safeguards · SOC 2" },
  routing: { es: "Ruta Bancaria (ABA)", en: "Bank Routing (ABA)", law: "FINRA · GLBA · FTC Safeguards" },
  brokerage_account: { es: "Cuentas de Corretaje", en: "Brokerage Accounts", law: "FINRA · SEC · GLBA" },
  card: { es: "Tarjetas de Crédito/Débito", en: "Payment Cards", law: "PCI-DSS · GLBA · SOC 2" },
  case_number: { es: "Número de Caso / Expediente", en: "Court Case / Docket", law: "Regla 1.6 y 1.19 PR · ABA 1.6" },
  party: { es: "Partes / Testigos / Comparecientes", en: "Legal Parties / Witnesses", law: "Regla 1.6 PR · Notaría PR" },
  deed_number: { es: "Escritura / Protocolo Notarial", en: "Notarial Deed / Protocol", law: "Regla 1.19 PR · Ley Notarial PR" },
  catastro: { es: "Catastro / Finca / CRIM", en: "Property Catastro / CRIM", law: "Regla 1.6 PR · Notaría PR" },
  mrn: { es: "Récord Médico (MRN)", en: "Medical Record (MRN)", law: "HIPAA Safe Harbor (45 CFR § 164.514)" },
  policy_number: { es: "Póliza / Plan Médico / MBI", en: "Insurance Policy / MBI", law: "HIPAA Safe Harbor · HITECH" },
  medical_date: { es: "Fechas Clínicas Exactas", en: "Exact Clinical Dates", law: "HIPAA Safe Harbor" },
  id_number: { es: "Identificación / Licencia / Pasaporte", en: "Gov ID / License / Passport", law: "ISO 27001 · SOC 2 · GLBA" },
  secret: { es: "Dato Confidencial / Manual", en: "Confidential / Custom Term", law: "Protección Manual del Usuario" },
  city: { es: "Ciudad / Municipio (Quasi-ID)", en: "City (Quasi-ID)", law: "Regla 1.6 Com. [4] PR · HIPAA" },
  postal_code: { es: "Código Postal / ZIP+4", en: "ZIP / Postal Code", law: "HIPAA Safe Harbor · Regla 1.6 PR" },
  company: { es: "Empresa / Patrono (Quasi-ID)", en: "Employer / Company", law: "Regla 1.6 PR · SOC 2" },
  job_title: { es: "Puesto / Cargo (Quasi-ID)", en: "Job Title", law: "Regla 1.6 Com. [4] PR" },
};

export const PROFILES: Record<string, Profile> = {
  max: {
    id: "max",
    name_en: "Maximum Protection (All Professions)",
    name_es: "Protección Máxima (Todas)",
    description_en: "Combines Universal PII, Legal/Notarial (PR & US), CPA/Financial (IRS/Hacienda/FINRA), and Medical (HIPAA) shields.",
    description_es: "Combina PII Universal, Legal/Notarial (PR y EE.UU.), CPA/Finanzas (IRS/Hacienda/FINRA) y Médico (HIPAA).",
    frameworks: [
      "Reglas de Conducta Profesional PR (ER-2025-02: 1.6, 1.19, 4.4)",
      "IRS Pub 4557 & IRC § 7216",
      "HIPAA Safe Harbor",
      "FINRA / GLBA",
      "SOC 2 / ISO 27001",
    ],
    columnRules: [...UNIVERSAL_COLUMNS, ...CPA_COLUMNS, ...LEGAL_COLUMNS, ...MEDICAL_COLUMNS],
    patterns: [...UNIVERSAL_PATTERNS, ...CPA_PATTERNS, ...LEGAL_PATTERNS, ...MEDICAL_PATTERNS],
    labeledRules: [...UNIVERSAL_LABELED, ...CPA_LABELED, ...LEGAL_LABELED, ...MEDICAL_LABELED],
    preserveFinancial: true,
    preserveLegalCitations: true,
    preserveClinicalCodes: true,
    redactQuasi: true,
    safeColPatterns: [SAFE_NUMERIC_ACCOUNTING_COLS, SAFE_LEGAL_COLS, SAFE_MEDICAL_COLS],
    disclaimer_es: "Todo contenido generado por IA debe ser revisado por un profesional cualificado antes de utilizarse ante clientes, agencias o tribunales (Regla 1.19 PR).",
    disclaimer_en: "All AI-generated output must be verified by a qualified professional before reliance or filing.",
    quick_prompts_es: [
      "Resume los hallazgos principales y detecta inconsistencias o datos faltantes.",
      "Identifica duplicados, anomalías o riesgos importantes en estos documentos.",
      "Prepara un resumen ejecutivo estructurado listo para revisión profesional.",
    ],
    quick_prompts_en: [
      "Summarize key findings and flag any inconsistencies or missing data.",
      "Identify duplicates, anomalies, or notable risks across these files.",
      "Draft a structured executive summary ready for professional review.",
    ],
  },
  legal: {
    id: "legal",
    name_en: "Legal & Notarial (PR & US)",
    name_es: "Abogados y Notarios (PR/US)",
    description_en: "Aligned with PR Rules of Professional Conduct (ER-2025-02: Rules 1.6, 1.19, 4.4, 5.3) & ABA. Preserves legal citations.",
    description_es: "Alineado con las Reglas de Conducta Profesional de PR (ER-2025-02: 1.6, 1.19, 4.4, 5.3) y ABA. Preserva citas legales.",
    frameworks: [
      "Reglas de Conducta Profesional PR (ER-2025-02: 1.6, 1.19, 4.4, 5.1, 5.3)",
      "ABA Model Rules 1.1, 1.6, 5.3",
      "Privilegio Abogado-Cliente & Notaría PR",
    ],
    columnRules: [...LEGAL_COLUMNS, ...UNIVERSAL_COLUMNS],
    patterns: [...LEGAL_PATTERNS, ...UNIVERSAL_PATTERNS],
    labeledRules: [...LEGAL_LABELED, ...UNIVERSAL_LABELED],
    preserveFinancial: true,
    preserveLegalCitations: true,
    preserveClinicalCodes: false,
    redactQuasi: true,
    safeColPatterns: [SAFE_LEGAL_COLS, SAFE_NUMERIC_ACCOUNTING_COLS],
    disclaimer_es: "Recordatorio ético (Regla 1.19 Com. [7] y Regla 3.3 PR): La IA no sustituye el criterio jurídico ni notarial. Valide toda cita y hecho antes de presentarlo.",
    disclaimer_en: "Ethical reminder (PR Rule 1.19 / ABA): AI assists analysis but never replaces independent legal judgment.",
    quick_prompts_es: [
      "Resume los hechos cronológicamente y señala contradicciones o lagunas probatorias.",
      "Revisa este contrato/escritura e identifica cláusulas de riesgo, obligaciones y plazos clave.",
      "Prepara un listado de controversias legales y preguntas para la entrevista o deposición.",
    ],
    quick_prompts_en: [
      "Build a chronological summary of facts and flag evidentiary gaps or contradictions.",
      "Review this contract/deed and highlight risk clauses, obligations, and deadlines.",
      "List key legal issues and follow-up questions for client review or deposition.",
    ],
  },
  cpa: {
    id: "cpa",
    name_en: "CPA, Tax & Financial (US & PR)",
    name_es: "CPA, Impuestos y Finanzas",
    description_en: "Masks SSN, ITIN, EIN, Hacienda SURI IDs, bank/ABA routing, dependents, and filing status while keeping dollar amounts intact.",
    description_es: "Protege SSN, ITIN, EIN, confirmación SURI Hacienda, cuentas/rutas bancarias y dependientes manteniendo montos en $ intactos.",
    frameworks: ["IRS Pub 4557", "IRC § 7216", "FTC Safeguards (GLBA)", "Hacienda PR (480 / W-2PR)", "FINRA & SOC 2"],
    columnRules: [...CPA_COLUMNS, ...UNIVERSAL_COLUMNS],
    patterns: [...CPA_PATTERNS, ...UNIVERSAL_PATTERNS],
    labeledRules: [...CPA_LABELED, ...UNIVERSAL_LABELED],
    preserveFinancial: true,
    preserveLegalCitations: true,
    preserveClinicalCodes: false,
    redactQuasi: true,
    safeColPatterns: [SAFE_NUMERIC_ACCOUNTING_COLS],
    disclaimer_es: "Verifique siempre los cálculos contributivos y reconciliaciones frente a los libros originales y normativas vigentes del IRS y Hacienda.",
    disclaimer_en: "Always verify tax calculations and reconciliations against source ledgers and current IRS/Hacienda guidance.",
    quick_prompts_es: [
      "Cuadra los totales por categoría/empleado y señala discrepancias o pagos duplicados.",
      "Resume ingresos, retenciones y deducciones por contribuyente y lista datos faltantes.",
      "Identifica transacciones inusuales o gastos que requieran documentación para auditoría.",
    ],
    quick_prompts_en: [
      "Reconcile totals by category/employee and flag discrepancies or duplicate payments.",
      "Summarize income, withholdings, and deductions per taxpayer and list missing fields.",
      "Flag unusual transactions or expenses requiring supporting documentation for audit.",
    ],
  },
  medical: {
    id: "medical",
    name_en: "Medical & Healthcare (HIPAA)",
    name_es: "Médicos y Salud (HIPAA)",
    description_en: "Masks HIPAA Safe Harbor identifiers (patients, MRN, insurance/MBI, exact clinical dates) while keeping ICD-10/CPT & labs intact.",
    description_es: "Protege identificadores HIPAA (pacientes, MRN, pólizas/MBI, fechas clínicas exactas) preservando códigos ICD-10/CPT y laboratorios.",
    frameworks: ["HIPAA Privacy Rule (45 CFR § 164.514 Safe Harbor)", "HIPAA Security Rule", "HITECH Act"],
    columnRules: [...MEDICAL_COLUMNS, ...UNIVERSAL_COLUMNS],
    patterns: [...MEDICAL_PATTERNS, ...UNIVERSAL_PATTERNS],
    labeledRules: [...MEDICAL_LABELED, ...UNIVERSAL_LABELED],
    preserveFinancial: true,
    preserveLegalCitations: false,
    preserveClinicalCodes: true,
    redactQuasi: true,
    safeColPatterns: [SAFE_MEDICAL_COLS, SAFE_NUMERIC_ACCOUNTING_COLS],
    disclaimer_es: "Apoyo administrativo y analítico. No sustituye el criterio clínico ni reemplaza acuerdos BAA aplicables.",
    disclaimer_en: "Analytical and administrative support only. Does not replace clinical judgment or applicable BAA obligations.",
    quick_prompts_es: [
      "Resume la evolución clínica, medicamentos y resultados de laboratorio clave por paciente.",
      "Identifica servicios con códigos de facturación inconsistentes o datos incompletos.",
      "Organiza un resumen clínico estructurado sin datos identificables para revisión.",
    ],
    quick_prompts_en: [
      "Summarize clinical progression, medications, and key lab results per patient.",
      "Flag billing/coding inconsistencies or missing fields across encounter records.",
      "Generate a structured de-identified clinical summary for review.",
    ],
  },
  universal: {
    id: "universal",
    name_en: "General / Personal Privacy",
    name_es: "Uso General / Personal",
    description_en: "Zero-setup privacy shield for anyone analyzing spreadsheets, contracts, HR lists, or personal files locally.",
    description_es: "Escudo universal sin configuración para analizar Excel, Word, PDFs o fotos manteniendo tus datos 100% privados.",
    frameworks: ["ISO 27001", "SOC 2", "Privacidad Local en el Navegador"],
    columnRules: [...UNIVERSAL_COLUMNS],
    patterns: [...UNIVERSAL_PATTERNS],
    labeledRules: [...UNIVERSAL_LABELED],
    preserveFinancial: true,
    preserveLegalCitations: false,
    preserveClinicalCodes: false,
    redactQuasi: true,
    safeColPatterns: [SAFE_NUMERIC_ACCOUNTING_COLS],
    disclaimer_es: "Los datos originales nunca salieron de tu computadora. Revisa las respuestas generadas por la IA antes de usarlas.",
    disclaimer_en: "Original data never left your computer. Review AI-generated answers before taking action.",
    quick_prompts_es: [
      "Resume este documento en puntos clave y extrae las métricas más importantes.",
      "Encuentra errores, filas duplicadas o datos incompletos en los archivos cargados.",
      "Organiza la información en una tabla comparativa clara.",
    ],
    quick_prompts_en: [
      "Summarize these files in bullet points and extract the most important metrics.",
      "Find errors, duplicate rows, or missing values across the uploaded files.",
      "Organize the key details into a clear comparison table.",
    ],
  },
};

export function getProfile(id?: string): Profile {
  const key = (id || "max").trim().toLowerCase();
  return PROFILES[key] || PROFILES.max;
}

export function isSafeColumn(profile: Profile, colName: string): boolean {
  const norm = normalizeCol(colName);
  return profile.safeColPatterns.some((rx) => rx.test(norm));
}

export function classifyColumn(profile: Profile, colName: string): string | null {
  const norm = normalizeCol(colName);
  if (!norm || isSafeColumn(profile, colName)) return null;
  for (const [kind, rx] of profile.columnRules) {
    if (rx.test(norm)) return kind;
  }
  return null;
}

export function classifyQuasiColumn(profile: Profile, colName: string): string | null {
  const norm = normalizeCol(colName);
  if (!norm || isSafeColumn(profile, colName)) return null;
  for (const [kind, rx] of QUASI_COLUMNS_BILINGUAL) {
    if (rx.test(norm)) return kind;
  }
  return null;
}

export function shouldPreserveValue(profile: Profile, kind: string, value: string): boolean {
  const v = value.trim();
  if (
    profile.preserveFinancial &&
    !["ssn", "itin", "ein", "routing", "bank_account", "card", "phone", "dob", "medical_date", "tax_form_id", "postal_code"].includes(kind)
  ) {
    if (FINANCIAL_SAFE_RE.test(v)) return true;
  }
  if (profile.preserveLegalCitations && !["ssn", "itin", "email", "phone"].includes(kind)) {
    if (LEGAL_CITATION_RE.test(v)) return true;
  }
  if (profile.preserveClinicalCodes && !["ssn", "itin", "mrn", "policy_number", "dob", "medical_date"].includes(kind)) {
    if (CLINICAL_CODE_RE.test(v)) return true;
  }
  return false;
}

export function scanProfileText(profile: Profile, text: string): Span[] {
  const spans: Span[] = [];
  for (const rule of profile.patterns) {
    const rx = new RegExp(rule.rx.source, rule.rx.flags);
    let m: RegExpExecArray | null;
    while ((m = rx.exec(text)) !== null) {
      const v = m[0].trim();
      if (!v || shouldPreserveValue(profile, rule.kind, v)) continue;
      if (rule.check && !rule.check(v)) continue;
      spans.push({ start: m.index, end: m.index + m[0].length, kind: rule.kind, value: v, priority: 7 });
      if (m[0].length === 0) rx.lastIndex++;
    }
  }
  for (const rule of profile.labeledRules) {
    const rx = new RegExp(rule.rx.source, rule.rx.flags);
    let m: RegExpExecArray | null;
    while ((m = rx.exec(text)) !== null) {
      const rawVal = m[1] || "";
      const v = rawVal.trim().replace(/[.,;:]+$/, "");
      if (!v || v.length < 2 || shouldPreserveValue(profile, rule.kind, v)) continue;
      if (rule.check && !rule.check(v)) continue;
      const offsetInMatch = m[0].indexOf(rawVal);
      const s = m.index + (offsetInMatch >= 0 ? offsetInMatch : 0) + (rawVal.length - rawVal.trimStart().length);
      spans.push({ start: s, end: s + v.length, kind: rule.kind, value: v, priority: 8 });
      if (m[0].length === 0) rx.lastIndex++;
    }
  }
  return spans;
}
