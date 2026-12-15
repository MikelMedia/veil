/**
 * Zero-PII Compliance Audit Certificate Generator (JSON & Printable HTML/PDF).
 * NEVER stores any real personal, tax, legal, or medical values.
 */

export interface DocumentAudit {
  filename: string;
  sha256: string;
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

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const hash = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return "sha256-unavailable";
}

function esc(s: string): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

export class AuditLog {
  public session_id: string;
  public profile_id: string;
  public frameworks: string[];
  public created_utc: string;
  public documents: DocumentAudit[] = [];
  public outbound_calls: OutboundAudit[] = [];

  constructor(sessionId: string, profileId: string, frameworks: string[]) {
    this.session_id = sessionId;
    this.profile_id = profileId;
    this.frameworks = [...frameworks];
    this.created_utc = new Date().toISOString();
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
      certificate_type: "Veil Local Privacy Shield — Zero-PII Browser Compliance Audit",
      session_id: this.session_id,
      created_utc: this.created_utc,
      exported_utc: new Date().toISOString(),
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
    };
  }

  public toJson(): string {
    return JSON.stringify(this.toObject(), null, 2);
  }

  public toHtml(): string {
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
            <td><strong>${esc(d.filename)}</strong><br><code style="font-size:11px">${esc(d.sha256.slice(0, 16))}…</code></td>
            <td>${esc(d.file_type)}</td>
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
            <td>${esc(o.timestamp_utc)}</td>
            <td>${esc(o.provider)} / ${esc(o.model)}</td>
            <td>${o.tokens_in_prompt}</td>
            <td>${o.tokens_rehydrated}</td>
            <td><span class="pass">${o.guard_passed ? "PASS (0 leaks)" : `BLOCKED (${o.guard_blocked})`}</span></td>
          </tr>`,
        )
        .join("") || `<tr><td colspan="5">Sin consultas salientes a IA</td></tr>`;

    return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><title>Certificado de Auditoría — Veil (${esc(data.session_id)})</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0F1C2E; max-width: 940px; margin: 32px auto; padding: 0 24px; line-height: 1.5; }
  .head-brand { display: flex; align-items: center; gap: 12px; margin-bottom: 6px; }
  .head-mark { width: 34px; height: 34px; border-radius: 8px; background: #0F1C2E; display: grid; place-items: center; padding: 5px; }
  h1 { margin: 0; font-size: 21px; color: #0F1C2E; }
  h2 { margin: 26px 0 10px; font-size: 15px; border-bottom: 2px solid #4EBFBF; padding-bottom: 5px; color: #0F1C2E; }
  .sub { color: #475569; font-size: 13px; margin-bottom: 16px; }
  .banner { background: #f0fafa; border: 1px solid #4EBFBF; border-left: 4px solid #7D468C; border-radius: 10px; padding: 14px 18px; margin: 14px 0; color: #0F1C2E; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin: 16px 0; }
  .card { background: #f6f7fb; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; }
  .k { font-size: 11px; text-transform: uppercase; color: #64748b; }
  .v { font-size: 16px; font-weight: 700; margin-top: 2px; color: #0F1C2E; }
  .tag { display: inline-block; background: #f5eef7; color: #6B3A79; border: 1px solid #d9b4e5; border-radius: 999px; padding: 3px 10px; font-size: 12px; margin: 3px 6px 3px 0; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
  th, td { border: 1px solid #e2e8f0; padding: 8px 10px; text-align: left; vertical-align: top; }
  th { background: #f6f7fb; font-weight: 600; color: #0F1C2E; }
  .pass { color: #176969; font-weight: 700; }
  .foot { margin-top: 28px; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 12px; }
</style></head><body>
  <div class="head-brand">
    <div class="head-mark"><svg xmlns="http://www.w3.org/2000/svg" viewBox="310 310 1012 1098" width="24" height="24"><polygon fill="#7D468C" points="1027.58 634.95 739.71 916.12 409.89 555.77 409.89 1398.22 318.3 1398.22 318.3 319.22 743.4 784.26 897.07 634.95 1027.58 634.95"/><polygon fill="#F2785C" points="1312.78 1398.22 1184.94 1398.22 900.76 1085.89 965.51 1020.8 1312.78 1398.22"/><polygon fill="#4EBFBF" points="1135.96 634.95 740.71 1015.77 575.64 840.96 508.87 904.04 737.36 1146.28 1267.48 634.95 1135.96 634.95"/></svg></div>
    <h1>Certificado de Auditoría de Privacidad Local — Veil by Mikel Media</h1>
  </div>
  <div class="sub">Session ID: <code>${esc(data.session_id)}</code> · Exportado: ${esc(data.exported_utc)} · veil.mikel.media</div>
  <div class="banner"><strong>Procesamiento 100% Local en el Navegador Verificado (Zero-PII Audit):</strong> Ningún archivo original fue subido a servidores de Mikel Media ni a terceros. Este certificado registra únicamente hashes SHA-256 y conteos de categorías protegidas — jamás almacena datos personales reales.</div>
  <div class="grid">
    <div class="card"><div class="k">Perfil Activo</div><div class="v">${esc(data.profile_id.toUpperCase())}</div></div>
    <div class="card"><div class="k">Documentos Protegidos</div><div class="v">${data.documents_processed}</div></div>
    <div class="card"><div class="k">Fugas / Leaks</div><div class="v">${data.total_unrepaired_leaks}</div></div>
  </div>
  <div><strong>Marcos de Cumplimiento Aplicados:</strong><br>${fwHtml}</div>
  <h2>Categorías Protegidas</h2>
  <table><thead><tr><th>Categoría</th><th style="text-align:right">Instancias</th></tr></thead><tbody>${catRows}</tbody></table>
  <h2>Documentos Procesados Localmente</h2>
  <table><thead><tr><th>Archivo & SHA-256</th><th>Tipo</th><th>Categorías</th><th>Metadatos Eliminados</th><th>Guard</th></tr></thead><tbody>${docRows}</tbody></table>
  <h2>Consultas Salientes a IA</h2>
  <table><thead><tr><th>UTC</th><th>Proveedor / Modelo</th><th>Seudónimos Enviados</th><th>Rehidratados</th><th>Guard</th></tr></thead><tbody>${callRows}</tbody></table>
  <div class="foot">© 2026 Mikel Media — Generado 100% localmente por Veil by Mikel Media (veil.mikel.media). Evidencia técnica de diligencia (Reglas de Conducta Profesional PR ER-2025-02 Reglas 1.6/1.19/4.4, IRS Pub 4557, IRC § 7216, HIPAA Safe Harbor, SOC 2 / ISO 27001).</div>
</body></html>`;
  }
}
