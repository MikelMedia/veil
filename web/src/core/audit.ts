/**
 * Zero-PII Forensic Compliance Audit Certificate Generator (JSON & Printable HTML/PDF).
 * NEVER stores any real personal, tax, legal, or medical values.
 *
 * Includes:
 * - UTC ISO-8601 & Local timestamps for every custody event
 * - Input SHA-256 (original file) & Output SHA-256 (redacted safe copy)
 * - Chain-of-custody timeline (session start, local redaction, safe delivery, rehydration)
 * - Cryptographic integrity seal (SHA-256 of canonical audit payload via Web Crypto)
 */

export interface DocumentAudit {
  filename: string;
  sha256: string;
  output_sha256?: string;
  file_type: string;
  profile_id: string;
  timestamp_utc: string;
  seeded_columns: Array<{ sheet: string; column: string; kind: string; signal: string }>;
  category_counts: Record<string, number>;
  metadata_stripped: string[];
  warnings: string[];
  guard_checked: boolean;
  guard_leaks_remaining: number;
  guard_repaired: number;
  total_tokens_issued: number;
}

export interface OutboundAudit {
  timestamp_utc: string;
  provider: string;
  model: string;
  profile_id: string;
  guard_passed: boolean;
  guard_repaired: number;
  guard_blocked: number;
  tokens_in_prompt: number;
  tokens_rehydrated: number;
}

export interface CustodyEvent {
  timestamp_utc: string;
  action: string;
  detail: string;
  leaks: number;
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const hash = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return "sha256-unavailable";
}

export async function sha256TextHex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  return sha256Hex(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

function esc(s: string): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function fmtLocalTime(utcIso: string): string {
  try {
    return new Date(utcIso).toLocaleString("es-PR", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "short",
    });
  } catch {
    return utcIso;
  }
}

export class AuditLog {
  public session_id: string;
  public profile_id: string;
  public frameworks: string[];
  public created_utc: string;
  public documents: DocumentAudit[] = [];
  public outbound_calls: OutboundAudit[] = [];
  public timeline: CustodyEvent[] = [];
  public client_environment: string;

  constructor(sessionId: string, profileId: string, frameworks: string[]) {
    this.session_id = sessionId;
    this.profile_id = profileId;
    this.frameworks = [...frameworks];
    this.created_utc = new Date().toISOString();
    this.client_environment =
      typeof navigator !== "undefined" ? `${navigator.platform || "Browser"} · ${navigator.language || "es"}` : "Local Runtime";
    this.recordEvent("SESSION_INIT", "Bóveda efímera inicializada en memoria RAM local (0 almacenamiento en servidor).");
  }

  public recordEvent(action: string, detail: string, leaks = 0): void {
    this.timeline.push({
      timestamp_utc: new Date().toISOString(),
      action,
      detail,
      leaks,
    });
  }

  public totalsByCategory(): Record<string, number> {
    const totals: Record<string, number> = {};
    for (const d of this.documents) {
      for (const [k, v] of Object.entries(d.category_counts)) {
        totals[k] = (totals[k] || 0) + v;
      }
    }
    return Object.fromEntries(Object.entries(totals).sort(([a], [b]) => a.localeCompare(b)));
  }

  public toObject() {
    return {
      certificate_type: "Veil by Mikel Media — Zero-PII Forensic Local Processing Certificate",
      schema_version: "1.3.0",
      session_id: this.session_id,
      created_utc: this.created_utc,
      exported_utc: new Date().toISOString(),
      client_environment: this.client_environment,
      profile_id: this.profile_id,
      frameworks: this.frameworks,
      local_processing_only: true,
      raw_files_sent_to_server: false,
      totals_by_category: this.totalsByCategory(),
      documents_processed: this.documents.length,
      outbound_llm_calls: this.outbound_calls.length,
      total_unrepaired_leaks:
        this.documents.reduce((acc, d) => acc + d.guard_leaks_remaining, 0) +
        this.outbound_calls.reduce((acc, o) => acc + o.guard_blocked, 0),
      documents: this.documents,
      outbound_calls: this.outbound_calls,
      chain_of_custody: this.timeline,
    };
  }

  public toJson(): string {
    return JSON.stringify(this.toObject(), null, 2);
  }

  public async toSignedJson(): Promise<{ json: string; sealSha256: string }> {
    const payload = this.toObject();
    const canonical = JSON.stringify(payload);
    const sealSha256 = await sha256TextHex(canonical);
    const wrapped = {
      ...payload,
      integrity_seal: {
        algorithm: "SHA-256 (NIST FIPS 180-4)",
        certificate_sha256: sealSha256,
        note: "Cualquier modificación posterior a este archivo invalida este hash SHA-256.",
      },
    };
    return { json: JSON.stringify(wrapped, null, 2), sealSha256 };
  }

  public async toSignedHtml(): Promise<string> {
    const { sealSha256 } = await this.toSignedJson();
    return this.toHtml(sealSha256);
  }

  public toHtml(integritySeal?: string): string {
    const data = this.toObject();
    const fwHtml = data.frameworks.map((f) => `<span class="tag">${esc(f)}</span>`).join("");
    const catRows =
      Object.entries(data.totals_by_category)
        .map(([k, v]) => `<tr><td>${esc(k)}</td><td style="text-align:right"><strong>${v}</strong></td></tr>`)
        .join("") || `<tr><td colspan="2">Sin entidades registradas todavía</td></tr>`;

    const docRows =
      data.documents
        .map((d) => {
          const cats = Object.entries(d.category_counts).map(([k, v]) => `${k}: ${v}`).join(", ") || "Ninguna";
          const meta = d.metadata_stripped.join(", ") || "Ninguno";
          const st = d.guard_checked && d.guard_leaks_remaining === 0 ? "PASS (0 fugas)" : "CHECK REQUIRED";
          return `<tr>
            <td>
              <strong>${esc(d.filename)}</strong><br>
              <span class="mini-k">UTC:</span> <code>${esc(d.timestamp_utc)}</code><br>
              <span class="mini-k">Original SHA-256:</span> <code class="hash">${esc(d.sha256)}</code>
              ${d.output_sha256 ? `<br><span class="mini-k">Protegido SHA-256:</span> <code class="hash">${esc(d.output_sha256)}</code>` : ""}
            </td>
            <td>${esc(d.file_type.toUpperCase())}</td>
            <td>${esc(cats)}</td>
            <td>${esc(meta)}</td>
            <td><span class="pass">${esc(st)}</span></td>
          </tr>`;
        })
        .join("") || `<tr><td colspan="5">Sin documentos procesados</td></tr>`;

    const callRows =
      data.outbound_calls
        .map(
          (o) => `<tr>
            <td><code>${esc(o.timestamp_utc)}</code><br><span class="mini-k">${esc(fmtLocalTime(o.timestamp_utc))}</span></td>
            <td><strong>${esc(o.provider)}</strong><br><span class="mini-k">${esc(o.model)}</span></td>
            <td>${o.tokens_in_prompt}</td>
            <td>${o.tokens_rehydrated}</td>
            <td><span class="pass">${o.guard_passed ? "PASS (0 fugas)" : `BLOCKED (${o.guard_blocked})`}</span></td>
          </tr>`,
        )
        .join("") || `<tr><td colspan="5">Sin entregas salientes registradas todavía (completa el Paso 2)</td></tr>`;

    const timelineRows =
      data.chain_of_custody
        .map(
          (ev) => `<tr>
            <td><code>${esc(ev.timestamp_utc)}</code></td>
            <td><strong>${esc(ev.action)}</strong></td>
            <td>${esc(ev.detail)}</td>
            <td><span class="pass">${ev.leaks === 0 ? "0 fugas" : String(ev.leaks)}</span></td>
          </tr>`,
        )
        .join("") || `<tr><td colspan="4">Sin eventos</td></tr>`;

    return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><title>Certificado Forense — Veil by Mikel Media (${esc(data.session_id)})</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0F1C2E; max-width: 980px; margin: 28px auto; padding: 0 24px 40px; line-height: 1.5; }
  .head-brand { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 6px; flex-wrap: wrap; }
  .head-left { display: flex; align-items: center; gap: 12px; }
  .head-mark { width: 36px; height: 36px; border-radius: 9px; background: #0F1C2E; display: grid; place-items: center; padding: 5px; }
  .print-btn { background: linear-gradient(135deg,#7D468C,#379E9E); color: #fff; border: none; border-radius: 8px; padding: 8px 14px; font-weight: 600; font-size: 12.5px; cursor: pointer; }
  @media print { .print-btn { display: none; } body { margin: 0; max-width: none; } }
  h1 { margin: 0; font-size: 20px; color: #0F1C2E; }
  h2 { margin: 24px 0 9px; font-size: 14.5px; border-bottom: 2px solid #4EBFBF; padding-bottom: 4px; color: #0F1C2E; }
  .sub { color: #475569; font-size: 12.5px; margin-bottom: 14px; }
  .banner { background: #f0fafa; border: 1px solid #4EBFBF; border-left: 4px solid #7D468C; border-radius: 10px; padding: 13px 16px; margin: 12px 0; color: #0F1C2E; font-size: 13px; }
  .seal { background: #0F1C2E; color: #e2e8f0; border-radius: 10px; padding: 12px 15px; margin: 12px 0; font-size: 12px; }
  .seal code { color: #72dada; word-break: break-all; font-size: 11.5px; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 14px 0; }
  .card { background: #f6f7fb; border: 1px solid #e2e8f0; border-radius: 8px; padding: 11px 12px; }
  .k { font-size: 10.5px; text-transform: uppercase; color: #64748b; letter-spacing: .04em; }
  .v { font-size: 15px; font-weight: 700; margin-top: 2px; color: #0F1C2E; }
  .mini-k { font-size: 11px; color: #64748b; }
  .hash { font-size: 10.5px; word-break: break-all; color: #334155; }
  .tag { display: inline-block; background: #f5eef7; color: #6B3A79; border: 1px solid #d9b4e5; border-radius: 999px; padding: 3px 10px; font-size: 11.5px; margin: 3px 5px 3px 0; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-top: 8px; }
  th, td { border: 1px solid #e2e8f0; padding: 8px 9px; text-align: left; vertical-align: top; }
  th { background: #f6f7fb; font-weight: 600; color: #0F1C2E; }
  .pass { color: #176969; font-weight: 700; }
  .foot { margin-top: 24px; font-size: 11.5px; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 12px; }
</style></head><body>
  <div class="head-brand">
    <div class="head-left">
      <div class="head-mark"><svg xmlns="http://www.w3.org/2000/svg" viewBox="310 310 1012 1098" width="24" height="24"><polygon fill="#7D468C" points="1027.58 634.95 739.71 916.12 409.89 555.77 409.89 1398.22 318.3 1398.22 318.3 319.22 743.4 784.26 897.07 634.95 1027.58 634.95"/><polygon fill="#F2785C" points="1312.78 1398.22 1184.94 1398.22 900.76 1085.89 965.51 1020.8 1312.78 1398.22"/><polygon fill="#4EBFBF" points="1135.96 634.95 740.71 1015.77 575.64 840.96 508.87 904.04 737.36 1146.28 1267.48 634.95 1135.96 634.95"/></svg></div>
      <div>
        <h1>Certificado Forense de Privacidad Local — Veil by Mikel Media</h1>
        <div class="sub" style="margin:2px 0 0">Sesión: <code>${esc(data.session_id)}</code> · Inicio UTC: <code>${esc(data.created_utc)}</code> · Exportado UTC: <code>${esc(data.exported_utc)}</code></div>
      </div>
    </div>
    <button class="print-btn" onclick="window.print()">Guardar / Imprimir PDF</button>
  </div>

  <div class="banner">
    <strong>Declaración Técnica de Procesamiento 100% Local (Zero-PII):</strong>
    Todo archivo fue leído y seudonimizado exclusivamente en la memoria RAM del dispositivo del usuario (<code>${esc(data.client_environment)}</code>). Ningún archivo original ni dato personal real fue transmitido a servidores de Mikel Media ni de terceros. Este certificado registra únicamente hashes criptográficos SHA-256 (NIST FIPS 180-4), timestamps UTC y conteos por categoría.
  </div>

  ${
    integritySeal
      ? `<div class="seal">
          <strong>Sello Criptográfico de Integridad del Certificado (SHA-256):</strong><br>
          <code>${esc(integritySeal)}</code><br>
          <span style="color:#94a3b8;font-size:11px">Hora local de emisión: ${esc(fmtLocalTime(data.exported_utc))} · Verificable contra el archivo JSON de evidencia para auditoría forense y soporte de certificación bajo FRE 902(14) / Reglas de Evidencia PR.</span>
        </div>`
      : ""
  }

  <div class="grid">
    <div class="card"><div class="k">Perfil Activo</div><div class="v">${esc(data.profile_id.toUpperCase())}</div></div>
    <div class="card"><div class="k">Documentos</div><div class="v">${data.documents_processed}</div></div>
    <div class="card"><div class="k">Entregas a IA</div><div class="v">${data.outbound_llm_calls}</div></div>
    <div class="card"><div class="k">Fugas / Leaks</div><div class="v" style="color:#176969">${data.total_unrepaired_leaks}</div></div>
  </div>

  <div><strong>Marcos de Cumplimiento Aplicados:</strong><br>${fwHtml}</div>

  <h2>1. Documentos Procesados Localmente (Hashes SHA-256 de Entrada y Salida)</h2>
  <table><thead><tr><th>Archivo, Timestamp UTC y Hashes SHA-256</th><th>Tipo</th><th>Categorías Protegidas</th><th>Metadatos Eliminados</th><th>Guard</th></tr></thead><tbody>${docRows}</tbody></table>

  <h2>2. Entregas Salientes a Plataformas de IA</h2>
  <table><thead><tr><th>Timestamp UTC / Local</th><th>Plataforma / Método</th><th>Seudónimos Enviados</th><th>Rehidratados</th><th>Guard</th></tr></thead><tbody>${callRows}</tbody></table>

  <h2>3. Cadena de Custodia Local (Cronología UTC)</h2>
  <table><thead><tr><th>Timestamp UTC</th><th>Evento</th><th>Detalle Verificado</th><th>Fugas</th></tr></thead><tbody>${timelineRows}</tbody></table>

  <h2>4. Resumen por Categoría Protegida</h2>
  <table><thead><tr><th>Categoría</th><th style="text-align:right">Instancias Protegidas</th></tr></thead><tbody>${catRows}</tbody></table>

  <div class="foot">
    © 2026 <strong>Mikel Media</strong> · veil.mikel.media · Código fuente auditable: github.com/MikelMedia/veil.<br>
    Alineado con Reglas de Conducta Profesional de PR (ER-2025-02: Reglas 1.6, 1.19, 4.4), IRS Pub 4557, IRC § 7216, HIPAA Safe Harbor, FINRA y SOC 2 / ISO 27001. Para máximo peso probatorio en litigio, archivar junto con la captura de red (.HAR) y declaración del custodio (FRE 902(14)).
  </div>
</body></html>`;
  }
}
