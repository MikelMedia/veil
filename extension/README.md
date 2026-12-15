# Veil by Mikel Media — Extensión de Chrome / Edge / Brave (Manifest V3)

Usa tu suscripción actual de **ChatGPT (`chatgpt.com`)**, **Claude (`claude.ai`)**, **Gemini (`gemini.google.com`)**, **Thomson Reuters CoCounsel**, **Microsoft Copilot** o **Perplexity** con privacidad **100% local en tu navegador** y **0 API keys**.

## Qué hace automáticamente

1. **Auto-protege tus mensajes antes de enviar:** Si escribes un nombre, SSN, EIN, número de Hacienda/SURI, cuenta bancaria, expediente o récord médico (MRN), Veil lo seudonimiza en tu navegador **antes** de que salga hacia ChatGPT o Claude.
2. **Sube archivos seguros desde el Side Panel:** Arrastra **Excel (`.xlsx/.xls`), Word (`.docx`), PDFs, fotos o QuickBooks (`.qbo/.ofx`)** al panel lateral de Veil → elimina metadatos ocultos (Regla 4.4 PR) → adjunta la copia limpia o inserta el texto protegido en 1 clic.
3. **Restaura nombres reales solo en tu pantalla:** Cuando ChatGPT o Claude responden con seudónimos (`First_Ab12`, `SSN_ab12`), Veil restaura automáticamente los nombres reales inline en tu pantalla (y con **Modo Zoom** los oculta al instante).
4. **Certificado Zero-PII (HTML/PDF & JSON):** Exporta evidencia auditable con hashes SHA-256 y `Guard: 0 fugas` para expedientes (Reglas PR 1.6 / 1.19 / 4.4, IRS Pub 4557, IRC § 7216, HIPAA, FINRA, SOC 2).

---

## Instalación inmediata (en 30 segundos)

1. Abre **`chrome://extensions`** (o `brave://extensions` / `edge://extensions`).
2. Activa **Modo desarrollador** (esquina superior derecha).
3. Haz clic en **Cargar descomprimida** (*Load unpacked*) y selecciona la carpeta:
   ```
   extension/dist
   ```
4. Abre **https://chatgpt.com** o **https://claude.ai** — verás el escudo flotante de **Veil by Mikel Media** abajo a la derecha y el botón **Veil** en tu barra de extensiones para abrir el Side Panel.

---

## Desarrollo y empaquetado para Chrome Web Store / Edge Add-ons

```bash
cd extension
npm install
npm test
npm run zip   # Genera extension/dist/ y extension/veil-mikel-media-extension.zip
```

Sube `veil-mikel-media-extension.zip` directamente al **Chrome Web Store Developer Dashboard** (\$5 pago único) o **Microsoft Edge Add-ons** (\$0).

---

© 2026 **Mikel Media** · [veil.mikel.media](https://veil.mikel.media) · [mikel.media](https://mikel.media)
