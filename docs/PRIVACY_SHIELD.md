# Veil Local Privacy Shield (Multi-Profesión — EE.UU. y Puerto Rico)

Extensión local sobre `veil` diseñada para **Abogados y Notarios, CPAs, Médicos y cualquier persona u organización** que desee analizar documentos con inteligencia artificial **sin que ningún archivo ni dato sensible real toque un servidor externo**.

---

## Inicio Rápido

### 1. Instalar con soporte de documentos y app local
```sh
cd prototype
uv sync --extra app --extra docs
```

### 2. Lanzar la App Local (Drag & Drop + Chat Protegido)
```sh
uv run veil app
```
Abre automáticamente `http://127.0.0.1:8790` (vinculado **únicamente** a `127.0.0.1`, nunca expuesto a la red).

### 3. Proteger un archivo desde terminal (CLI)
```sh
# CPA / Finanzas (Excel -> copia segura + certificado de auditoría HTML)
uv run veil shield nomina_2025.xlsx --profile cpa --out nomina_segura.xlsx --audit auditoria.html

# Abogados / Notarios PR (Word -> copia sin metadatos + certificado)
uv run veil shield demanda.docx --profile legal --out demanda_segura.docx --audit auditoria.html

# Médicos / HIPAA (PDF -> texto redactado + certificado JSON)
uv run veil shield expediente.pdf --profile medical --audit auditoria.json
```

---

## Perfiles de Cumplimiento Incluidos (`veil/profiles/`)

| Perfil | Marcos de Referencia | Qué Protege | Qué Preserva Intacto |
|---|---|---|---|
| `max` (Por defecto) | Todos combinados | PII Universal + Legal/Notarial + CPA/FINRA + Médico/HIPAA | Montos, balances, citas legales, códigos clínicos |
| `legal` | Reglas de Conducta Profesional de PR (Resolución ER-2025-02: Reglas 1.6, 1.19, 4.4, 5.1, 5.3, 3.3) y ABA | Partes, menores, testigos, comparecientes, números de caso (SUMAC/federal), escrituras, catastro/CRIM, direcciones PR/US, SSN, metadatos ocultos | Citas legales (`Regla 1.6`, `31 L.P.R.A. § ...`), leyes, jurisprudencia, cuantías |
| `cpa` | IRS Pub 4557, IRC § 7216, FTC Safeguards (GLBA), Hacienda PR (480/W-2PR), FINRA, SOC 2 | SSN, ITIN, EIN, PTIN, Registro de Comerciante PR, cuentas bancarias, ABA routing (checksum), corretaje, dependientes, estado civil | Montos monetarios, balances, códigos del Chart of Accounts, años fiscales, tasas |
| `medical` | HIPAA Safe Harbor (45 CFR § 164.514), HITECH | Pacientes, MRN, pólizas/planes médicos, Medicare MBI (validado), fechas clínicas exactas, contactos | Códigos ICD-10 / CPT, dosis, signos vitales, resultados de laboratorio |
| `universal` | ISO 27001, SOC 2, Privacidad Personal | Nombres, direcciones PR/US, teléfonos, emails, SSN/ITIN, cuentas bancarias, tarjetas, dependientes, estado civil, secretos | Cifras financieras y estructura de tablas |

---

## Formatos Soportados Localmente (`veil/sources/`)

- **Hojas de cálculo:** `.xlsx`, `.xlsm`, `.xls`, `.csv` (todas las hojas, valores calculados, comentarios de celdas, limpieza de metadatos de autor/empresa y exportación de copia `.xlsx`/`.csv` redactada).
- **Documentos Word:** `.docx` (párrafos, tablas, encabezados/pies, detección de comentarios y control de cambios, eliminación de metadatos ocultos conforme a la Regla 4.4 PR, y exportación de copia `.docx` redactada).
- **PDFs:** `.pdf` (extracción de texto y tablas; detección *fail-closed* de PDFs escaneados sin capa de texto para evitar enviar imágenes sin escanear al LLM).
- **Contabilidad y Bancos:** `.qbo`, `.ofx`, `.qfx`, `.iif` (exportes bancarios y de QuickBooks preservando fechas y montos exactos).
- **Otros:** `.json`, `.jsonl`, `.txt`, `.md` y todas las bases de datos ya soportadas por `veil` (`SQLite`, `Postgres`, `MySQL`, `SQL Server`, `MongoDB`, etc.).

---

## Proveedores de IA Soportados en la App Local
- **Anthropic (Claude)** — API key almacenada en el Keychain del sistema operativo
- **OpenAI (GPT)** — API key en el Keychain del OS
- **Google Gemini** — API key en el Keychain del OS
- **Ollama (100% Local / Offline)** — cero datos enviados fuera de la máquina
- **Endpoint Custom OpenAI-Compatible** (ej. AWS Bedrock proxy, Azure OpenAI, LiteLLM)
- **Modo Prueba Local (Demo Offline)** — permite verificar redacción + rehidratación sin API key ni internet
