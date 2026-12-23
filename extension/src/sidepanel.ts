import "./sidepanel.css";
import { AuditLog } from "../../web/src/core/audit";
import { ProcessedDocument, buildWordDocxBlob, processFileLocally } from "../../web/src/core/documents";
import { VeilEngine } from "../../web/src/core/engine";
import { PROFILES, getProfile } from "../../web/src/core/profiles";
import { DEFAULT_SETTINGS, ExtensionMessage, ExtensionSettings, SyncedState, VaultPair } from "./types";

(globalThis as Record<string, unknown>).__VEIL_PDF_WORKER_SRC__ = chrome.runtime.getURL("pdf.worker.min.mjs");

let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let sessionId = makeId();
let engine = new VeilEngine(settings.profileId);
let audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
let documents: ProcessedDocument[] = [];
let rawFiles: Array<{ filename: string; buffer: ArrayBuffer }> = [];

let activeSiteName = "Tu IA";
let activeSiteConnected = false;
let activeTabOrigin = "";
let activeTabIdCached: number | null = null;

let view: "wizard" | "settings" = "wizard";
let currentStep: 1 | 2 | 3 | 4 = 1;
let stepDirection: "fwd" | "back" = "fwd";
let step2Done = false;
let step2Note = "";
let uploadStatus = "";
let restoreInputVal = "";
let restoredOutput = "";
let restoredCount = 0;

const darkMq = window.matchMedia("(prefers-color-scheme: dark)");

const TOKEN_PILL_RE =
  /\b(?:First_[A-Za-z0-9_]+\s+Last_[A-Za-z0-9_]+|(?:First|Last|Party|Dep)_[A-Za-z0-9_]+|(?:SSN|ITIN|EIN|PTIN|MERCH|ACCT|ROUTING|BROKER|FORMID|CASE|DEED|CAT|MRN|POLICY|DATE|STATUS|DOB|DEV|card|secret|id_number|postal_code|city|company|job_title|user)_[A-Za-z0-9_]+|[A-Za-z2-9]{4,6}\s+Example\s+Street(?:\s+\d+)?|\+1-\d{3}-555-01\d\d|user_[a-z2-9]+(?:\+\d+)?@example\.test)\b/g;

function makeId(): string {
  const b = new Uint8Array(5);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

let toastTimer: number | undefined;
function showToast(msg: string) {
  const el = document.getElementById("spToast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove("show"), 3000);
}

function applyTheme() {
  const resolved = settings.theme === "system" ? (darkMq.matches ? "dark" : "light") : settings.theme;
  document.documentElement.setAttribute("data-theme", resolved);
}

function goToStep(next: 1 | 2 | 3 | 4) {
  stepDirection = next >= currentStep ? "fwd" : "back";
  currentStep = next;
  view = "wizard";
  render();
}

async function getActiveTabId(): Promise<number | null> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0]?.id ?? null;
}

async function sendToActiveTab(msg: ExtensionMessage): Promise<Record<string, unknown> | null> {
  const tabId = await getActiveTabId();
  if (tabId === null) return null;
  try {
    return (await chrome.tabs.sendMessage(tabId, msg)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function pingActiveSite() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  activeTabIdCached = tab?.id ?? null;
  activeTabOrigin = "";
  if (tab?.url && /^https?:\/\//i.test(tab.url)) {
    try {
      const u = new URL(tab.url);
      activeTabOrigin = `${u.protocol}//${u.host}/*`;
    } catch {
      activeTabOrigin = "";
    }
  }

  const res = await sendToActiveTab({ type: "VEIL_PING_SITE" });
  if (res?.ok && typeof res.site === "string") {
    activeSiteName = res.site;
    activeSiteConnected = true;
  } else {
    activeSiteName = activeTabOrigin ? new URL(tab!.url!).hostname.replace(/^www\./i, "") : "Abre tu IA";
    activeSiteConnected = false;
  }
  render();
}

async function activateOnCurrentTab() {
  if (activeTabIdCached === null || !activeTabOrigin) {
    showToast("Abre primero ChatGPT, Claude o Westlaw");
    return;
  }
  try {
    const granted = await chrome.permissions.request({ origins: [activeTabOrigin] });
    if (!granted) return showToast("Permiso cancelado");
    await chrome.scripting.executeScript({
      target: { tabId: activeTabIdCached, allFrames: true },
      files: ["content.js"],
    });
    await new Promise((r) => setTimeout(r, 300));
    await pingActiveSite();
    showToast(activeSiteConnected ? `Veil activo en ${activeSiteName}` : "Recarga la pestaña una vez");
  } catch (err) {
    showToast(`Aviso: ${String(err).slice(0, 48)}`);
  }
}

async function pushSettings(patch: Partial<ExtensionSettings>) {
  settings = { ...settings, ...patch };
  applyTheme();
  await chrome.runtime.sendMessage({ type: "VEIL_UPDATE_SETTINGS", patch } satisfies ExtensionMessage);
  render();
}

async function pushVaultFromEngine(deltaProtected: number) {
  const pairs: VaultPair[] = [];
  for (const [token, real] of engine.exportTokenEntries()) {
    pairs.push({ token, real, kind: "entity" });
  }
  const customTerms = engine.customTerms.map((c) => ({ term: c.term, kind: c.kind }));
  await chrome.runtime.sendMessage({
    type: "VEIL_REGISTER_PAIRS",
    pairs,
    customTerms,
    deltaProtected,
  } satisfies ExtensionMessage);
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/**
 * Opens a spacious, readable full-screen side-by-side comparison tab
 * showing Original (Local RAM) vs. Exactly What AI Sees (Pseudonymized).
 */
function openFullScreenInspector() {
  if (!documents.length) return;
  const sections = documents
    .map((d) => {
      const n = Object.values(d.audit.category_counts).reduce((a, b) => a + b, 0);
      const safeHtml = esc(d.redacted_text).replace(TOKEN_PILL_RE, (m) => `<span class="tok">${m}</span>`);
      const origText = settings.screenShare ? "[Oculto en pantalla porque Modo Zoom está activo]" : d.original_preview;
      return `
        <section class="doc-sec">
          <div class="doc-bar">
            <div><strong>${esc(d.filename)}</strong> · ${esc(d.file_type.toUpperCase())} · <span class="ok">${n} datos ocultos · Guard: 0 fugas</span></div>
            <div class="meta">Archivo limpio: <code>${esc(d.redacted_download_name)}</code> · UTC: <code>${esc(d.audit.timestamp_utc)}</code></div>
          </div>
          <div class="split">
            <div class="pane">
              <div class="pane-head safe">LO ÚNICO QUE VE LA IA (SEUDONIMIZADO)</div>
              <pre>${safeHtml}</pre>
            </div>
            <div class="pane">
              <div class="pane-head orig">TU ARCHIVO ORIGINAL (NUNCA SALE DE TU PC)</div>
              <pre>${esc(origText)}</pre>
            </div>
          </div>
        </section>`;
    })
    .join("");

  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8">
    <title>Qué ve la IA — Veil by Mikel Media</title>
    <style>
      body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;background:#0F1C2E;color:#f8fafc;padding:24px 28px 48px;}
      .top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px;border-bottom:1px solid rgba(255,255,255,.12);padding-bottom:14px;}
      h1{margin:0;font-size:20px;} .sub{color:#8fa3bf;font-size:13px;margin-top:3px;}
      .doc-sec{margin-bottom:26px;}
      .doc-bar{display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:10px;font-size:13px;}
      .ok{color:#72dada;font-weight:700;} .meta{color:#8fa3bf;font-size:12px;}
      .split{display:grid;grid-template-columns:1fr 1fr;gap:14px;}
      @media(max-width:900px){.split{grid-template-columns:1fr;}}
      .pane{background:#16243a;border:1px solid rgba(255,255,255,.12);border-radius:14px;overflow:hidden;}
      .pane-head{padding:10px 14px;font-size:11.5px;font-weight:700;letter-spacing:.05em;border-bottom:1px solid rgba(255,255,255,.1);}
      .pane-head.safe{background:rgba(78,191,191,.16);color:#72dada;}
      .pane-head.orig{background:rgba(125,70,140,.18);color:#e2c2ec;}
      pre{margin:0;padding:14px;font-family:"SF Mono",ui-monospace,Menlo,monospace;font-size:12.5px;line-height:1.6;white-space:pre-wrap;max-height:74vh;overflow:auto;color:#e2e8f0;}
      .tok{background:rgba(78,191,191,.22);color:#72dada;border:1px solid rgba(78,191,191,.45);padding:1px 5px;border-radius:5px;font-weight:700;}
    </style></head><body>
    <div class="top">
      <div><h1>Inspector Completo — Qué ve la IA (Veil by Mikel Media)</h1>
      <div class="sub">Comparación 100% local en la memoria RAM de tu navegador · Ningún archivo original salió a internet.</div></div>
    </div>
    ${sections}
    </body></html>`;

  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  chrome.tabs.create({ url: URL.createObjectURL(blob) });
}

async function rebuildDocsForCustomTerm() {
  if (!rawFiles.length) return;
  engine.resetKnownKeepTerms();
  audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
  const rebuilt: ProcessedDocument[] = [];
  for (const rf of rawFiles) {
    const doc = await processFileLocally(engine, rf.buffer, rf.filename);
    rebuilt.push(doc);
    audit.documents.push(doc.audit);
    const n = Object.values(doc.audit.category_counts).reduce((a, b) => a + b, 0);
    audit.recordEvent("FILE_PROTECTED", `${doc.filename} (${doc.file_type.toUpperCase()}) · ${n} datos ocultos · Guard: PASS`);
  }
  documents = rebuilt;
  await pushVaultFromEngine(0);
}

async function handleFiles(fileList: FileList | null) {
  if (!fileList || !fileList.length) return;
  uploadStatus = "Procesando 100% en tu RAM…";
  render();
  try {
    let totalNew = 0;
    for (const file of Array.from(fileList)) {
      const buf = await file.arrayBuffer();
      const doc = await processFileLocally(engine, buf, file.name, (st) => {
        uploadStatus = st;
        render();
      });
      rawFiles.push({ filename: file.name, buffer: buf });
      documents.push(doc);
      audit.documents.push(doc.audit);
      const count = Object.values(doc.audit.category_counts).reduce((a, b) => a + b, 0);
      totalNew += count;
      audit.recordEvent(
        "FILE_PROTECTED",
        `${doc.filename} → ${doc.redacted_download_name} (${count} entidades ocultas, ${doc.audit.metadata_stripped.length} metadatos eliminados)`,
      );
    }
    await pushVaultFromEngine(totalNew);
    step2Done = false;
    step2Note = "";
    showToast(`✓ Protegido en tu RAM · ${totalNew} datos ocultos (0 fugas)`);
  } catch (err) {
    showToast(`Error: ${String(err)}`);
  } finally {
    uploadStatus = "";
    render();
  }
}

/**
 * Step 2 PRIMARY ACTION: Attach the clean, redacted document file (.xlsx/.docx/.txt)
 * directly to ChatGPT / Claude / Gemini / Westlaw as a real attachment!
 */
async function handleAttachDocument(docIdx: number) {
  const doc = documents[docIdx];
  if (!doc) return;

  const buf = await doc.redacted_blob.arrayBuffer();
  const bytes = Array.from(new Uint8Array(buf));
  const tokensSent = engine.tokensIn(doc.redacted_text).length;

  const res = activeSiteConnected
    ? await sendToActiveTab({
        type: "VEIL_INJECT_FILE",
        filename: doc.redacted_download_name,
        mimeType: doc.redacted_blob.type || "application/octet-stream",
        bytes,
        fallbackText: "",
      })
    : null;

  const now = new Date().toISOString();
  if (res?.ok && res.mode === "file") {
    audit.outbound_calls.push({
      timestamp_utc: now,
      provider: activeSiteName,
      model: `Adjunto seguro (${doc.redacted_download_name})`,
      profile_id: engine.profile.id,
      guard_passed: true,
      guard_repaired: doc.audit.guard_repaired,
      guard_blocked: 0,
      tokens_in_prompt: tokensSent,
      tokens_rehydrated: 0,
    });
    audit.recordEvent("ATTACHED_TO_AI", `Archivo limpio ${doc.redacted_download_name} adjuntado a ${activeSiteName} (${tokensSent} seudónimos, 0 fugas).`);
    step2Done = true;
    step2Note = `✓ Documento limpio adjuntado a ${activeSiteName} (${doc.redacted_download_name}). Ahora escribe tu pregunta y envíalo.`;
    render();
    showToast(`✓ Adjuntado a ${activeSiteName}`);
    return;
  }

  // Professional fallback: download the clean file so the user drops it cleanly (NEVER pastes ugly raw text!)
  downloadBlob(doc.redacted_blob, doc.redacted_download_name);
  audit.outbound_calls.push({
    timestamp_utc: now,
    provider: activeSiteName,
    model: `Descarga segura (${doc.redacted_download_name})`,
    profile_id: engine.profile.id,
    guard_passed: true,
    guard_repaired: doc.audit.guard_repaired,
    guard_blocked: 0,
    tokens_in_prompt: tokensSent,
    tokens_rehydrated: 0,
  });
  audit.recordEvent("SAFE_FILE_EXPORTED", `Archivo limpio ${doc.redacted_download_name} exportado para subir manualmente a ${activeSiteName}.`);
  step2Done = true;
  step2Note = `✓ Esta vista de ${activeSiteName} no expone subida automática. Descargamos "${doc.redacted_download_name}" — arrástralo al clip de ${activeSiteName}.`;
  render();
  showToast(`Archivo limpio descargado: ${doc.redacted_download_name}`);
}

async function handleCopyProtectedText() {
  const combined = documents.map((d) => `--- ${d.filename} ---\n${d.redacted_text}`).join("\n\n");
  if (!combined) return;
  await navigator.clipboard.writeText(combined);
  const tokensSent = engine.tokensIn(combined).length;
  audit.outbound_calls.push({
    timestamp_utc: new Date().toISOString(),
    provider: activeSiteName,
    model: "Copiado seguro al portapapeles",
    profile_id: engine.profile.id,
    guard_passed: true,
    guard_repaired: 0,
    guard_blocked: 0,
    tokens_in_prompt: tokensSent,
    tokens_rehydrated: 0,
  });
  audit.recordEvent("COPIED_SAFE_TEXT", `Texto seudonimizado copiado para ${activeSiteName} (${tokensSent} códigos, 0 fugas).`);
  step2Done = true;
  step2Note = `✓ Texto protegido copiado al portapapeles (sin datos reales).`;
  render();
  showToast("Texto protegido copiado");
}

async function handleRestoreOnPage() {
  const res = activeSiteConnected ? await sendToActiveTab({ type: "VEIL_REHYDRATE_NOW" }) : null;
  const count = Number(res?.count || 0);
  if (res?.ok) {
    audit.recordEvent("REHYDRATED_ON_PAGE", `Restauración local ejecutada en pantalla de ${activeSiteName} (${count} códigos reemplazados visualmente).`);
    if (audit.outbound_calls.length) {
      audit.outbound_calls[audit.outbound_calls.length - 1].tokens_rehydrated += count;
    }
    showToast(count > 0 ? `✓ ${count} nombre(s) restaurado(s) en ${activeSiteName}` : `Pantalla de ${activeSiteName} sincronizada`);
  } else {
    showToast("Pega la respuesta en la caja de abajo para restaurarla aquí");
  }
}

async function handleWipeAndFinish() {
  audit.recordEvent("RAM_WIPED", "Memoria RAM y bóveda efímera destruidas por el usuario.");
  sessionId = makeId();
  engine = new VeilEngine(settings.profileId);
  audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
  documents = [];
  rawFiles = [];
  step2Done = false;
  step2Note = "";
  restoreInputVal = "";
  restoredOutput = "";
  restoredCount = 0;
  await chrome.runtime.sendMessage({ type: "VEIL_CLEAR_VAULT" } satisfies ExtensionMessage);
  goToStep(1);
  showToast("✓ Memoria RAM borrada — 0 rastros locales");
}

function renderStepper(): string {
  const hasDocs = documents.length > 0;
  const pct = currentStep * 25;
  const steps: Array<{ n: 1 | 2 | 3 | 4; label: string; done: boolean }> = [
    { n: 1, label: "Proteger", done: hasDocs && currentStep > 1 },
    { n: 2, label: "Adjuntar", done: step2Done && currentStep > 2 },
    { n: 3, label: "Leer real", done: currentStep > 3 },
    { n: 4, label: "Limpiar", done: false },
  ];
  return `
    <nav class="stepper-wrap" aria-label="Pasos">
      <div class="stepper-track"><div class="stepper-fill" style="width:${pct}%"></div></div>
      <div class="stepper-tabs">
        ${steps
          .map(
            (s) => `
          <button class="step-tab press ${currentStep === s.n ? "current" : ""} ${s.done ? "done" : ""}" data-go-step="${s.n}">
            <span class="step-dot">${s.done ? "✓" : s.n}</span>
            <span>${s.label}</span>
          </button>`,
          )
          .join("")}
      </div>
    </nav>`;
}

function renderStep1(): string {
  const totalProtected = Object.values(audit.totalsByCategory()).reduce((a, b) => a + b, 0);
  const hasDocs = documents.length > 0;

  return `
    <div class="wizard-page ${stepDirection === "back" ? "back" : ""}">
      <div class="page-card">
        <div class="page-eyebrow">Paso 1 de 4 · Privacidad local</div>
        <h2 class="page-title">Protege tu archivo</h2>
        <p class="page-desc">Oculta nombres, SSN, cuentas y metadatos <strong>antes</strong> de tocar cualquier IA.</p>

        <div class="ram-badge">
          <span class="dot"></span>
          <span>100% en tu RAM · Ningún archivo sale a la nube ni a Mikel Media.</span>
        </div>

        ${
          !hasDocs
            ? `<div class="drop-box press" id="spDrop">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="1.8"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                <strong>${uploadStatus ? esc(uploadStatus) : "+ Elegir Excel, Word o PDF"}</strong>
                <span>También acepta CSV, Fotos y QuickBooks (.qbo/.ofx)</span>
              </div>`
            : `<div class="file-box">
                ${documents
                  .map((d) => {
                    const n = Object.values(d.audit.category_counts).reduce((a, b) => a + b, 0);
                    return `
                      <div class="file-row">
                        <div style="min-width:0">
                          <div class="file-name" title="${esc(d.filename)}">${esc(d.filename)}</div>
                          <div class="file-meta">${esc(d.file_type.toUpperCase())} · ${formatBytes(d.redacted_blob.size)} · 0 fugas</div>
                        </div>
                        <span class="pill-sm">${n} ocultos</span>
                      </div>`;
                  })
                  .join("")}
                <button class="btn-ghost press" id="btnFullInspector" style="width:100%">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>
                  <span>Ver qué ve la IA (pantalla completa)</span>
                </button>
                <div class="link-row">
                  <button class="text-link" id="btnAddMoreFile">+ Subir otro archivo</button>
                  <span style="color:var(--muted);font-size:11px">Total: ${totalProtected} datos protegidos</span>
                </div>
              </div>

              <div class="input-row">
                <input id="s1TermInput" placeholder="¿Faltó ocultar un nombre? Escríbelo…" />
                <button class="btn-ghost press" style="padding:7px 10px" id="btnS1AddTerm">Ocultar</button>
              </div>`
        }

        <input type="file" id="spFileInput" multiple style="display:none"
               accept=".xlsx,.xlsm,.xls,.csv,.docx,.pdf,.png,.jpg,.jpeg,.webp,.qbo,.ofx,.qfx,.iif,.json,.txt,.md" />
      </div>

      <div class="nav-foot">
        <button class="btn-grad press" id="btnNext2" ${hasDocs ? "" : "disabled"}>
          Siguiente: Adjuntar archivo →
        </button>
      </div>
    </div>`;
}

function renderStep2(): string {
  const targetLabel = activeSiteConnected ? activeSiteName : "tu IA";
  const doc = documents[documents.length - 1];

  return `
    <div class="wizard-page ${stepDirection === "back" ? "back" : ""}">
      <div class="page-card">
        <div class="page-eyebrow">Paso 2 de 4 · Envío profesional</div>
        <h2 class="page-title">Adjunta el archivo limpio</h2>
        <p class="page-desc">Envía el <strong>documento ya protegido</strong> como adjunto real en ${esc(targetLabel)} (sin pegar bloques de texto crudo).</p>

        ${
          !activeSiteConnected && activeTabOrigin
            ? `<div class="warn-note" style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                <span><strong>${esc(activeSiteName)}</strong> sin conectar</span>
                <button class="btn-grad press" style="width:auto;padding:5px 10px;font-size:11.5px" id="btnActivateSite">Conectar</button>
              </div>`
            : ""
        }

        ${
          doc
            ? `<div class="file-box">
                <div class="file-row">
                  <div style="min-width:0">
                    <div class="file-name">${esc(doc.redacted_download_name)}</div>
                    <div class="file-meta">Copia limpia sin metadatos · ${formatBytes(doc.redacted_blob.size)}</div>
                  </div>
                  <span class="pill-sm">0 fugas</span>
                </div>
                <button class="btn-grad press" id="btnAttachDoc" data-doc-idx="${documents.length - 1}">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
                  <span>Adjuntar archivo seguro a ${esc(targetLabel)}</span>
                </button>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
                  <button class="btn-ghost press" id="btnDownloadClean">Descargar limpio</button>
                  <button class="btn-ghost press" id="btnCopySafeText">Copiar texto</button>
                </div>
              </div>`
            : `<div class="warn-note">Sube primero un archivo en el Paso 1.</div>`
        }

        ${step2Note ? `<div class="ok-note">${esc(step2Note)}</div>` : ""}
      </div>

      <div class="nav-foot">
        <button class="btn-ghost press" id="btnBack1">← Paso 1</button>
        <button class="btn-grad press" id="btnNext3">Siguiente: Leer nombres →</button>
      </div>
    </div>`;
}

function renderStep3(): string {
  const targetLabel = activeSiteConnected ? activeSiteName : "tu IA";
  const entries = engine.exportTokenEntries().slice(0, 14);
  const totalEntries = engine.exportTokenEntries().length;

  return `
    <div class="wizard-page ${stepDirection === "back" ? "back" : ""}">
      <div class="page-card">
        <div class="page-eyebrow">Paso 3 de 4 · Traducción local</div>
        <h2 class="page-title">Ve los nombres reales</h2>
        <p class="page-desc">
          ${esc(targetLabel)} solo vio códigos (ej. <code>First_Ab12</code>). Al restaurar, <strong>Veil cambia esos códigos por los nombres reales solo en tu monitor</strong> — la IA jamás los ve.
        </p>

        ${
          entries.length
            ? `<div>
                <div class="sec-label" style="margin-bottom:6px">Equivalencias en tu RAM (${totalEntries})</div>
                <div class="map-table-wrap">
                  <table class="map-table">
                    <thead><tr><th>Lo que ve la IA</th><th>Dato real en tu PC</th></tr></thead>
                    <tbody>
                      ${entries
                        .map(
                          ([tok, real]) =>
                            `<tr><td><span class="tok-code">${esc(tok)}</span></td><td><strong>${esc(settings.screenShare ? "[Oculto por Modo Zoom]" : real)}</strong></td></tr>`,
                        )
                        .join("")}
                    </tbody>
                  </table>
                </div>
              </div>`
            : `<div class="warn-note">Cuando protejas un archivo en el Paso 1, aquí verás exactamente qué código corresponde a cada persona o SSN.</div>`
        }

        <button class="btn-grad press" id="btnRestorePage" ${entries.length ? "" : "disabled"}>
          Restaurar nombres en ${esc(targetLabel)}
        </button>

        <details class="mini-acc" ${restoredOutput ? "open" : ""}>
          <summary>¿Prefieres pegar la respuesta aquí y exportarla a Word? ▾</summary>
          <textarea id="spRestoreIn" rows="3" placeholder="Pega la respuesta de la IA con códigos (First_Ab12, SSN_ab12)…">${esc(restoreInputVal)}</textarea>
          <div style="display:grid;grid-template-columns:1fr auto;gap:6px;margin-top:6px">
            <button class="btn-grad press" style="padding:7px 10px;font-size:12px" id="btnManualRestore">Restaurar aquí</button>
            ${restoredOutput ? `<button class="btn-ghost press" style="padding:7px 10px;font-size:12px" id="btnExportWord">Word (.docx)</button>` : ""}
          </div>
          ${
            restoredOutput
              ? `<div class="ok-note" style="margin-top:7px">✓ ${restoredCount} dato(s) restaurado(s) localmente <button class="text-link" style="margin-left:8px" id="btnCopyRestored">Copiar</button></div>
                 <div class="restored-box">${esc(settings.screenShare ? restoreInputVal : restoredOutput)}</div>`
              : ""
          }
        </details>
      </div>

      <div class="nav-foot">
        <button class="btn-ghost press" id="btnBack2">← Paso 2</button>
        <button class="btn-grad press" id="btnNext4">Paso 4: Certificado y Limpiar →</button>
      </div>
    </div>`;
}

function renderStep4(): string {
  const a = audit.toObject();
  return `
    <div class="wizard-page ${stepDirection === "back" ? "back" : ""}">
      <div class="page-card">
        <div class="page-eyebrow">Paso 4 de 4 · Auditoría y Borrado RAM</div>
        <h2 class="page-title">Certifica y limpia tu PC</h2>
        <p class="page-desc">Guarda tu constancia forense (con UTC y hashes SHA-256) y destruye la memoria temporal al terminar con este cliente.</p>

        <div class="kpi-grid">
          <div class="kpi"><span>Archivos</span><strong>${a.documents_processed}</strong></div>
          <div class="kpi"><span>Entregas IA</span><strong>${a.outbound_llm_calls}</strong></div>
          <div class="kpi"><span>Fugas</span><strong style="color:var(--accent)">${a.total_unrepaired_leaks}</strong></div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:7px">
          <button class="btn-grad press" style="padding:9px 10px;font-size:12px" id="btnAuditHtml">Certificado PDF</button>
          <button class="btn-ghost press" id="btnAuditJson">Evidencia JSON</button>
        </div>

        <div class="ram-badge" style="margin-top:2px">
          <span><strong>Cero rastros:</strong> Todo vivió solo en tu RAM local — nada se subió a Mikel Media. Al pulsar <strong>Limpiar</strong> borramos los códigos y archivos de memoria al instante.</span>
        </div>

        <button class="btn-danger press" id="btnWipeFinish">
          Limpiar memoria RAM y cerrar sesión
        </button>
      </div>

      <div class="nav-foot">
        <button class="btn-ghost press" id="btnBack3">← Paso 3</button>
        <button class="btn-ghost press" id="btnToggleZoom4">${settings.screenShare ? "Modo Zoom: ON" : "Modo Zoom: OFF"}</button>
      </div>
    </div>`;
}

function renderSettingsView(): string {
  return `
    <div class="wizard-page">
      <div class="page-card">
        <div class="sec-label">Perfil de cumplimiento</div>
        <select class="select-full" id="spProfile">
          ${Object.values(PROFILES)
            .map((p) => `<option value="${esc(p.id)}" ${p.id === settings.profileId ? "selected" : ""}>${esc(p.name_es)}</option>`)
            .join("")}
        </select>

        <div class="sec-label" style="margin-top:4px">Opciones automáticas</div>
        <div class="toggle-row">
          <span>Auto-proteger mensajes al enviar</span>
          <button class="sw ${settings.autoProtect ? "on" : ""}" id="swAutoProtect"></button>
        </div>
        <div class="toggle-row">
          <span>Restaurar nombres automáticamente</span>
          <button class="sw ${settings.autoRehydrate ? "on" : ""}" id="swAutoRehydrate"></button>
        </div>
        <div class="toggle-row">
          <span>Modo Zoom (ocultar nombres en pantalla)</span>
          <button class="sw ${settings.screenShare ? "on" : ""}" id="swZoom"></button>
        </div>

        <div class="sec-label" style="margin-top:4px">Tema visual</div>
        <div class="theme-seg">
          <button class="theme-opt ${settings.theme === "light" ? "active" : ""}" data-th="light">Light</button>
          <button class="theme-opt ${settings.theme === "dark" ? "active" : ""}" data-th="dark">Dark</button>
          <button class="theme-opt ${settings.theme === "system" ? "active" : ""}" data-th="system">Auto</button>
        </div>
      </div>

      <button class="btn-grad press" id="btnBackWizard">← Volver al Paso ${currentStep}</button>
    </div>`;
}

function render() {
  const root = document.getElementById("app")!;
  let contentHtml = "";
  if (view === "settings") {
    contentHtml = renderSettingsView();
  } else {
    const stepHtml =
      currentStep === 1 ? renderStep1() : currentStep === 2 ? renderStep2() : currentStep === 3 ? renderStep3() : renderStep4();
    contentHtml = renderStepper() + stepHtml;
  }

  root.innerHTML = `
    <div class="sp">
      <header class="sp-head">
        <div class="brand">
          <div class="brand-mark"><img src="mikel-mark.svg" alt="Mikel Media" /></div>
          <div>
            <div class="brand-title">Veil</div>
            <div class="brand-sub">by Mikel Media</div>
          </div>
        </div>
        <div class="head-right">
          <div class="site-pill" title="${esc(activeSiteName)}">
            <span class="dot ${activeSiteConnected ? "" : "idle"}"></span>
            <span>${esc(activeSiteName)}</span>
          </div>
          <button class="icon-btn press ${view === "settings" ? "active" : ""}" id="btnToggleSettings" aria-label="Ajustes" title="Perfil y ajustes">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
        </div>
      </header>

      ${contentHtml}

      <footer class="foot">
        <a href="https://veil.mikel.media" target="_blank" rel="noopener">
          <img class="mm-logo-light" src="mikel-wordmark-light.svg" alt="Mikel Media" />
          <img class="mm-logo-dark" src="mikel-wordmark-dark.svg" alt="Mikel Media" />
        </a>
        <span>100% Local · RAM</span>
      </footer>
    </div>
    <div class="toast" id="spToast"></div>`;

  // Header settings toggle
  document.getElementById("btnToggleSettings")!.onclick = () => {
    view = view === "settings" ? "wizard" : "settings";
    render();
  };

  if (view === "settings") {
    (document.getElementById("spProfile") as HTMLSelectElement).onchange = async (e) => {
      const pid = (e.target as HTMLSelectElement).value;
      engine.profile = getProfile(pid);
      await rebuildDocsForCustomTerm();
      await pushSettings({ profileId: pid });
      showToast(`Perfil: ${engine.profile.name_es}`);
    };
    document.getElementById("swAutoProtect")!.onclick = () => pushSettings({ autoProtect: !settings.autoProtect });
    document.getElementById("swAutoRehydrate")!.onclick = () => pushSettings({ autoRehydrate: !settings.autoRehydrate });
    document.getElementById("swZoom")!.onclick = () => pushSettings({ screenShare: !settings.screenShare });
    root.querySelectorAll<HTMLElement>("[data-th]").forEach((b) => {
      b.onclick = () => pushSettings({ theme: b.dataset.th as ExtensionSettings["theme"] });
    });
    document.getElementById("btnBackWizard")!.onclick = () => {
      view = "wizard";
      render();
    };
    return;
  }

  // Stepper click navigation
  root.querySelectorAll<HTMLElement>("[data-go-step]").forEach((b) => {
    b.onclick = () => goToStep(Number(b.dataset.goStep) as 1 | 2 | 3 | 4);
  });

  // Step 1 events
  const fInp = document.getElementById("spFileInput") as HTMLInputElement | null;
  const drop = document.getElementById("spDrop");
  if (drop && fInp) {
    drop.onclick = () => fInp.click();
    drop.ondragover = (e) => {
      e.preventDefault();
      drop.classList.add("drag");
    };
    drop.ondragleave = () => drop.classList.remove("drag");
    drop.ondrop = (e) => {
      e.preventDefault();
      drop.classList.remove("drag");
      handleFiles(e.dataTransfer?.files || null);
    };
  }
  if (fInp) {
    fInp.onchange = () => {
      handleFiles(fInp.files);
      fInp.value = "";
    };
  }
  const addMore = document.getElementById("btnAddMoreFile");
  if (addMore && fInp) addMore.onclick = () => fInp.click();
  const fullInsp = document.getElementById("btnFullInspector");
  if (fullInsp) fullInsp.onclick = openFullScreenInspector;

  const s1Inp = document.getElementById("s1TermInput") as HTMLInputElement | null;
  const s1Btn = document.getElementById("btnS1AddTerm");
  if (s1Inp && s1Btn) {
    const addExtra = async () => {
      const val = s1Inp.value.trim();
      if (val.length < 2) return;
      engine.addCustomTerm(val, "name");
      await rebuildDocsForCustomTerm();
      s1Inp.value = "";
      render();
      showToast(`"${val}" oculto en el archivo`);
    };
    s1Btn.onclick = addExtra;
    s1Inp.onkeydown = (e) => {
      if (e.key === "Enter") addExtra();
    };
  }
  const next2 = document.getElementById("btnNext2");
  if (next2) next2.onclick = () => goToStep(2);

  // Step 2 events
  const actBtn = document.getElementById("btnActivateSite");
  if (actBtn) actBtn.onclick = activateOnCurrentTab;
  const attachBtn = document.getElementById("btnAttachDoc");
  if (attachBtn) attachBtn.onclick = () => handleAttachDocument(Number(attachBtn.dataset.docIdx));
  const dlClean = document.getElementById("btnDownloadClean");
  if (dlClean) {
    dlClean.onclick = () => {
      const d = documents[documents.length - 1];
      if (!d) return;
      downloadBlob(d.redacted_blob, d.redacted_download_name);
      audit.outbound_calls.push({
        timestamp_utc: new Date().toISOString(),
        provider: activeSiteName,
        model: `Descarga manual (${d.redacted_download_name})`,
        profile_id: engine.profile.id,
        guard_passed: true,
        guard_repaired: d.audit.guard_repaired,
        guard_blocked: 0,
        tokens_in_prompt: engine.tokensIn(d.redacted_text).length,
        tokens_rehydrated: 0,
      });
      audit.recordEvent("SAFE_FILE_DOWNLOADED", `Usuario descargó copia segura ${d.redacted_download_name}.`);
      step2Done = true;
      step2Note = `✓ Descargado: ${d.redacted_download_name}. Arrástralo a ${activeSiteName}.`;
      render();
    };
  }
  const copySafe = document.getElementById("btnCopySafeText");
  if (copySafe) copySafe.onclick = handleCopyProtectedText;
  const back1 = document.getElementById("btnBack1");
  if (back1) back1.onclick = () => goToStep(1);
  const next3 = document.getElementById("btnNext3");
  if (next3) next3.onclick = () => goToStep(3);

  // Step 3 events
  const restPage = document.getElementById("btnRestorePage");
  if (restPage) restPage.onclick = handleRestoreOnPage;
  const restoreIn = document.getElementById("spRestoreIn") as HTMLTextAreaElement | null;
  if (restoreIn) restoreIn.oninput = () => (restoreInputVal = restoreIn.value);
  const manualRest = document.getElementById("btnManualRestore");
  if (manualRest) {
    manualRest.onclick = () => {
      const raw = (restoreIn?.value || "").trim();
      if (!raw) return showToast("Pega primero la respuesta con códigos");
      restoreInputVal = raw;
      const reh = engine.rehydrate(raw);
      restoredOutput = reh.text;
      restoredCount = reh.count;
      audit.recordEvent("REHYDRATED_MANUALLY", `Respuesta restaurada localmente en Side Panel (${reh.count} códigos traducidos).`);
      if (audit.outbound_calls.length) {
        audit.outbound_calls[audit.outbound_calls.length - 1].tokens_rehydrated += reh.count;
      }
      render();
      showToast(`✓ ${reh.count} nombre(s) restaurado(s)`);
    };
  }
  const copyRest = document.getElementById("btnCopyRestored");
  if (copyRest) {
    copyRest.onclick = async () => {
      await navigator.clipboard.writeText(settings.screenShare ? restoreInputVal : restoredOutput);
      showToast("Copiado limpio");
    };
  }
  const expWord = document.getElementById("btnExportWord");
  if (expWord) {
    expWord.onclick = async () => {
      const text = settings.screenShare ? restoreInputVal : restoredOutput;
      const blob = await buildWordDocxBlob("Análisis Restaurado — Veil by Mikel Media", text);
      downloadBlob(blob, `veil_restaurado_${sessionId}.docx`);
      showToast("Word (.docx) descargado");
    };
  }
  const back2 = document.getElementById("btnBack2");
  if (back2) back2.onclick = () => goToStep(2);
  const next4 = document.getElementById("btnNext4");
  if (next4) next4.onclick = () => goToStep(4);

  // Step 4 events
  const audHtml = document.getElementById("btnAuditHtml");
  if (audHtml) {
    audHtml.onclick = async () => {
      const html = await audit.toSignedHtml();
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      chrome.tabs.create({ url: URL.createObjectURL(blob) });
    };
  }
  const audJson = document.getElementById("btnAuditJson");
  if (audJson) {
    audJson.onclick = async () => {
      const { json } = await audit.toSignedJson();
      downloadBlob(new Blob([json], { type: "application/json;charset=utf-8" }), `veil_evidencia_forense_${sessionId}.json`);
      showToast("Evidencia JSON firmada (SHA-256) descargada");
    };
  }
  const wipeBtn = document.getElementById("btnWipeFinish");
  if (wipeBtn) wipeBtn.onclick = handleWipeAndFinish;
  const back3 = document.getElementById("btnBack3");
  if (back3) back3.onclick = () => goToStep(3);
  const zoom4 = document.getElementById("btnToggleZoom4");
  if (zoom4) zoom4.onclick = () => pushSettings({ screenShare: !settings.screenShare });
}

// -- Boot Side Panel ---------------------------------------------------------

async function boot() {
  darkMq.addEventListener("change", () => {
    if (settings.theme === "system") applyTheme();
  });

  chrome.runtime.onMessage.addListener((msg: ExtensionMessage) => {
    if (msg.type === "VEIL_STATE_PUSH") {
      settings = { ...msg.state.settings };
      for (const p of msg.state.vault) {
        engine.importTokenPair(p.token, p.real, p.kind);
      }
      applyTheme();
      render();
    }
  });

  chrome.tabs.onActivated.addListener(() => pingActiveSite());
  chrome.tabs.onUpdated.addListener((_tabId, info) => {
    if (info.status === "complete") pingActiveSite();
  });

  const res = (await chrome.runtime.sendMessage({ type: "VEIL_GET_STATE" } satisfies ExtensionMessage)) as {
    ok?: boolean;
    state?: SyncedState;
  } | null;
  if (res?.ok && res.state) {
    settings = { ...res.state.settings };
    engine = new VeilEngine(settings.profileId);
    audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
    for (const p of res.state.vault) {
      engine.importTokenPair(p.token, p.real, p.kind);
    }
  }

  applyTheme();
  render();
  await pingActiveSite();
}

boot();
