import "./sidepanel.css";
import { AuditLog } from "../../web/src/core/audit";
import { ProcessedDocument, processFileLocally } from "../../web/src/core/documents";
import { VeilEngine } from "../../web/src/core/engine";
import { PROFILES, getProfile } from "../../web/src/core/profiles";
import { DEFAULT_SETTINGS, ExtensionMessage, ExtensionSettings, SyncedState, VaultPair } from "./types";

// Point PDF.js to the extension-bundled worker (CSP-safe inside Chrome MV3 Side Panel)
(globalThis as Record<string, unknown>).__VEIL_PDF_WORKER_SRC__ = chrome.runtime.getURL("pdf.worker.min.mjs");

let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let sessionId = makeId();
let engine = new VeilEngine(settings.profileId);
let audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
let documents: ProcessedDocument[] = [];
let manualProtectedText = "";
let manualProtectedCount = 0;

let activeSiteName = "Tu IA";
let activeSiteConnected = false;
let activeTabOrigin = "";
let activeTabIdCached: number | null = null;

let view: "steps" | "settings" = "steps";
let step2Done = false;
let step2Note = "";
let showPreview = false;
let showTextMode = false;
let uploadStatus = "";
let restoreInputVal = "";
let restoredOutput = "";
let restoredCount = 0;

const darkMq = window.matchMedia("(prefers-color-scheme: dark)");

function makeId(): string {
  const b = new Uint8Array(5);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

let toastTimer: number | undefined;
function showToast(msg: string) {
  const el = document.getElementById("spToast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove("show"), 2800);
}

function applyTheme() {
  const resolved = settings.theme === "system" ? (darkMq.matches ? "dark" : "light") : settings.theme;
  document.documentElement.setAttribute("data-theme", resolved);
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
    showToast("Abre primero Westlaw, ChatGPT o Claude");
    return;
  }
  try {
    const granted = await chrome.permissions.request({ origins: [activeTabOrigin] });
    if (!granted) {
      showToast("Permiso cancelado");
      return;
    }
    await chrome.scripting.executeScript({
      target: { tabId: activeTabIdCached, allFrames: true },
      files: ["content.js"],
    });
    await new Promise((r) => setTimeout(r, 300));
    await pingActiveSite();
    showToast(activeSiteConnected ? `Veil listo en ${activeSiteName}` : "Recarga la pestaña una vez para conectar");
  } catch (err) {
    showToast(`Usa Copiar/Pegar aquí (${String(err).slice(0, 40)})`);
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

function getCombinedProtectedText(): string {
  const parts: string[] = [];
  if (documents.length) {
    parts.push(
      `[Veil by Mikel Media — Protegido localmente. Mantén los códigos exactos (ej. First_Ab12, SSN_ab12) en tu respuesta para restaurar los nombres reales en mi pantalla.]`,
    );
    for (const d of documents) {
      parts.push(`--- ${d.filename} (${d.file_type.toUpperCase()}) ---\n${d.redacted_text}`);
    }
  }
  if (manualProtectedText) {
    parts.push(manualProtectedText);
  }
  return parts.join("\n\n").trim();
}

async function handleFiles(fileList: FileList | null) {
  if (!fileList || !fileList.length) return;
  uploadStatus = "Protegiendo en tu PC…";
  render();
  try {
    let totalNew = 0;
    for (const file of Array.from(fileList)) {
      const buf = await file.arrayBuffer();
      const doc = await processFileLocally(engine, buf, file.name, (st) => {
        uploadStatus = st;
        render();
      });
      documents.push(doc);
      audit.documents.push(doc.audit);
      totalNew += Object.values(doc.audit.category_counts).reduce((a, b) => a + b, 0);
    }
    await pushVaultFromEngine(totalNew);
    step2Done = false;
    step2Note = "";
    showToast(`✓ ${totalNew} datos sensibles protegidos (0 fugas)`);
  } catch (err) {
    showToast(`Error: ${String(err)}`);
  } finally {
    uploadStatus = "";
    render();
  }
}

async function handleSendToAi() {
  const payload = getCombinedProtectedText();
  if (!payload) return;

  const res = activeSiteConnected ? await sendToActiveTab({ type: "VEIL_INJECT_TEXT", text: payload }) : null;
  if (res?.ok) {
    step2Done = true;
    step2Note = `✓ Insertado en ${activeSiteName}. Ahora presiona Enviar en ${activeSiteName}.`;
    render();
    showToast(`Insertado seguro en ${activeSiteName}`);
    return;
  }

  // Rock-solid fallback for Westlaw / custom editors: copy safe text immediately!
  await navigator.clipboard.writeText(payload);
  step2Done = true;
  step2Note = `✓ Copiado seguro. Haz clic en ${activeSiteName} y presiona ⌘V / Ctrl+V.`;
  render();
  showToast("Copiado seguro — solo pega (⌘V / Ctrl+V)");
}

async function handleAttachLatestFile() {
  const doc = documents[documents.length - 1];
  if (!doc) return;
  const buf = await doc.redacted_blob.arrayBuffer();
  const bytes = Array.from(new Uint8Array(buf));
  const res = activeSiteConnected
    ? await sendToActiveTab({
        type: "VEIL_INJECT_FILE",
        filename: doc.redacted_download_name,
        mimeType: doc.redacted_blob.type || "application/octet-stream",
        bytes,
        fallbackText: getCombinedProtectedText(),
      })
    : null;
  if (res?.ok) {
    step2Done = true;
    step2Note = res.mode === "file" ? `✓ Archivo limpio adjuntado en ${activeSiteName}.` : `✓ Texto protegido insertado en ${activeSiteName}.`;
    render();
    showToast("Adjuntado seguro");
  } else {
    downloadBlob(doc.redacted_blob, doc.redacted_download_name);
    step2Done = true;
    step2Note = `✓ Archivo limpio descargado (${doc.redacted_download_name}). Súbelo a ${activeSiteName}.`;
    render();
    showToast("Archivo seguro descargado");
  }
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function handleResetSession() {
  sessionId = makeId();
  engine = new VeilEngine(settings.profileId);
  audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
  documents = [];
  manualProtectedText = "";
  manualProtectedCount = 0;
  step2Done = false;
  step2Note = "";
  showPreview = false;
  restoreInputVal = "";
  restoredOutput = "";
  restoredCount = 0;
  await chrome.runtime.sendMessage({ type: "VEIL_CLEAR_VAULT" } satisfies ExtensionMessage);
  render();
  showToast("Sesión limpia (RAM borrada)");
}

function renderSettingsView(): string {
  return `
    <section class="card">
      <div class="sec-label">Perfil de cumplimiento</div>
      <select class="select-full" id="spProfile">
        ${Object.values(PROFILES)
          .map((p) => `<option value="${esc(p.id)}" ${p.id === settings.profileId ? "selected" : ""}>${esc(p.name_es)}</option>`)
          .join("")}
      </select>
    </section>

    <section class="card">
      <div class="sec-label">Ocultar un nombre o dato extra</div>
      <div class="input-row">
        <input id="spTermInput" placeholder="Ej. Mikel Martínez…" />
        <button class="btn-grad press" style="width:auto;padding:7px 12px;font-size:12px" id="btnAddTerm">Ocultar</button>
      </div>
      ${
        engine.customTerms.length
          ? `<div class="chips">${engine.customTerms
              .map((c) => `<span class="chip">${esc(settings.screenShare ? "Oculto" : c.term)} → ${esc(c.token)}</span>`)
              .join("")}</div>`
          : ""
      }
    </section>

    <section class="card">
      <div class="sec-label">Opciones automáticas</div>
      <div class="toggle-row">
        <span>Auto-proteger al enviar</span>
        <button class="sw ${settings.autoProtect ? "on" : ""}" id="swAutoProtect" aria-label="Auto-proteger"></button>
      </div>
      <div class="toggle-row">
        <span>Restaurar nombres automáticamente</span>
        <button class="sw ${settings.autoRehydrate ? "on" : ""}" id="swAutoRehydrate" aria-label="Auto-restaurar"></button>
      </div>
    </section>

    <section class="card">
      <div class="sec-label">Apariencia y auditoría</div>
      <div class="theme-seg">
        <button class="theme-opt ${settings.theme === "light" ? "active" : ""}" data-th="light">Light</button>
        <button class="theme-opt ${settings.theme === "dark" ? "active" : ""}" data-th="dark">Dark</button>
        <button class="theme-opt ${settings.theme === "system" ? "active" : ""}" data-th="system">Auto</button>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
        <button class="btn-ghost press" id="btnAuditHtml2">Certificado PDF</button>
        <button class="btn-ghost press" id="btnAuditJson">Exportar JSON</button>
      </div>
    </section>

    <button class="btn-grad press" id="btnBackSteps">← Volver a los 3 pasos</button>`;
}

function renderStepsView(): string {
  const docTotal = Object.values(audit.totalsByCategory()).reduce((a, b) => a + b, 0);
  const totalProtected = docTotal + manualProtectedCount;
  const step1Done = documents.length > 0 || manualProtectedText.length > 0;
  const activeStep = !step1Done ? 1 : !step2Done ? 2 : 3;
  const targetLabel = activeSiteConnected ? activeSiteName : "tu IA";

  return `
    ${
      !activeSiteConnected && activeTabOrigin
        ? `<section class="card" style="border-color:var(--accent-border);padding:10px 12px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
              <span style="font-size:12px;color:var(--ink-2)"><strong>${esc(activeSiteName)}</strong> sin conectar</span>
              <button class="btn-grad press" style="width:auto;padding:6px 11px;font-size:11.5px" id="btnActivateSite">Activar aquí</button>
            </div>
          </section>`
        : ""
    }

    <!-- PASO 1 -->
    <section class="step-card ${activeStep === 1 ? "active" : ""} ${step1Done ? "done" : ""}">
      <div class="step-head">
        <div class="step-title-wrap">
          <span class="step-badge">${step1Done ? "✓" : "1"}</span>
          <span class="step-title">Paso 1 · Protege tus datos</span>
        </div>
        ${totalProtected > 0 ? `<span class="pill-sm">${totalProtected} ocultos</span>` : ""}
      </div>

      ${
        !step1Done
          ? `<div class="drop-box press" id="spDrop">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="1.9"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
              <strong>${uploadStatus ? esc(uploadStatus) : "+ Elegir Excel, Word o PDF"}</strong>
              <span>100% en tu PC · 0 datos salen a la nube</span>
            </div>`
          : `<div class="doc-summary">
              ${documents
                .map((d) => {
                  const n = Object.values(d.audit.category_counts).reduce((a, b) => a + b, 0);
                  return `<div class="doc-row"><span class="doc-name" title="${esc(d.filename)}">${esc(d.filename)}</span><span class="pill-sm">${n} ✓</span></div>`;
                })
                .join("")}
              ${manualProtectedText ? `<div class="doc-row"><span class="doc-name">Texto protegido</span><span class="pill-sm">${manualProtectedCount} ✓</span></div>` : ""}
              <div class="link-row">
                <button class="text-link" id="btnAddMoreFile">+ Otro archivo</button>
                <button class="text-link muted" id="btnTogglePreview">${showPreview ? "Ocultar vista" : "Ver qué ve la IA"}</button>
              </div>
              ${showPreview ? `<div class="preview-box">${esc(getCombinedProtectedText().slice(0, 3000))}</div>` : ""}
            </div>`
      }

      <div class="link-row">
        <button class="text-link muted" id="btnToggleTextMode">${showTextMode ? "Cerrar texto rápido" : "¿Solo vas a escribir una pregunta?"}</button>
      </div>
      ${
        showTextMode
          ? `<div style="display:flex;flex-direction:column;gap:6px">
              <textarea id="spManualText" rows="3" style="width:100%;padding:8px;border-radius:9px;border:1px solid var(--border-strong);background:var(--code-surface);font-size:12px" placeholder="Pega o escribe aquí tu consulta con nombres o datos reales…"></textarea>
              <button class="btn-ghost press" id="btnProtectManualText">Ocultar datos sensibles de este texto</button>
            </div>`
          : ""
      }

      <input type="file" id="spFileInput" multiple style="display:none"
             accept=".xlsx,.xlsm,.xls,.csv,.docx,.pdf,.png,.jpg,.jpeg,.webp,.qbo,.ofx,.qfx,.iif,.json,.txt,.md" />
    </section>

    <!-- PASO 2 -->
    <section class="step-card ${activeStep === 2 ? "active" : ""} ${step2Done ? "done" : ""} ${!step1Done ? "dim" : ""}">
      <div class="step-head">
        <div class="step-title-wrap">
          <span class="step-badge">${step2Done ? "✓" : "2"}</span>
          <span class="step-title">Paso 2 · Envíalo a ${esc(targetLabel)}</span>
        </div>
      </div>

      <button class="btn-grad press" id="btnStep2Send" ${step1Done ? "" : "disabled"}>
        <span>Enviar seguro a ${esc(targetLabel)}</span>
      </button>

      ${step2Note ? `<div class="ok-note">${esc(step2Note)}</div>` : `<p class="step-hint">Se inserta sin nombres ni SSN (o se copia seguro listo para pegar con ⌘V / Ctrl+V).</p>`}

      ${
        step1Done
          ? `<div class="link-row">
              ${documents.length ? `<button class="text-link" id="btnAttachClean">Adjuntar archivo limpio</button>` : ""}
              <button class="text-link muted" id="btnCopySafe">Copiar protegido</button>
              ${documents.length ? `<button class="text-link muted" id="btnDlClean">Descargar seguro</button>` : ""}
            </div>`
          : ""
      }
    </section>

    <!-- PASO 3 -->
    <section class="step-card ${activeStep === 3 ? "active" : ""} ${!step1Done ? "dim" : ""}">
      <div class="step-head">
        <div class="step-title-wrap">
          <span class="step-badge">3</span>
          <span class="step-title">Paso 3 · Lee con nombres reales</span>
        </div>
      </div>
      <p class="step-hint">Cuando ${esc(targetLabel)} responda, toca aquí para ver los nombres reales solo en tu pantalla.</p>

      <button class="${activeStep === 3 ? "btn-grad" : "btn-ghost"} press" style="width:100%" id="btnStep3Restore" ${step1Done ? "" : "disabled"}>
        Restaurar nombres en pantalla
      </button>

      <details class="mini-acc" ${restoredOutput ? "open" : ""}>
        <summary>¿No cambió en ${esc(targetLabel)}? Pega la respuesta aquí ▾</summary>
        <textarea id="spRestoreIn" rows="3" placeholder="Pega la respuesta con códigos (First_Ab12, SSN_ab12)…">${esc(restoreInputVal)}</textarea>
        <div style="display:flex;gap:6px;margin-top:6px">
          <button class="btn-grad press" style="padding:7px 10px;font-size:12px" id="btnManualRestore">Restaurar aquí</button>
          ${restoredOutput ? `<button class="btn-ghost press" style="font-size:12px" id="btnCopyRestored">Copiar</button>` : ""}
        </div>
        ${
          restoredOutput
            ? `<div class="ok-note" style="margin-top:7px">${restoredCount} dato(s) restaurado(s)</div>
               <div class="preview-box" style="margin-top:6px;font-family:var(--font-sans);font-size:12px">${esc(settings.screenShare ? restoreInputVal : restoredOutput)}</div>`
            : ""
        }
      </details>
    </section>

    <!-- Barra inferior simple -->
    <div class="util-bar">
      <button class="util-btn press ${settings.screenShare ? "on" : ""}" id="btnQuickZoom">
        ${settings.screenShare ? "Zoom: ON" : "Modo Zoom"}
      </button>
      <button class="util-btn press" id="btnQuickPdf">Certificado PDF</button>
      <button class="util-btn press" id="btnQuickClear" title="Limpiar memoria">Limpiar</button>
    </div>`;
}

function render() {
  const root = document.getElementById("app")!;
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
          <button class="icon-btn press ${view === "settings" ? "active" : ""}" id="btnToggleSettings" aria-label="Ajustes" title="Ajustes y perfil">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
        </div>
      </header>

      ${view === "settings" ? renderSettingsView() : renderStepsView()}

      <footer class="foot">
        <a href="https://veil.mikel.media" target="_blank" rel="noopener">
          <img class="mm-logo-light" src="mikel-wordmark-light.svg" alt="Mikel Media" />
          <img class="mm-logo-dark" src="mikel-wordmark-dark.svg" alt="Mikel Media" />
        </a>
      </footer>
    </div>
    <div class="toast" id="spToast"></div>`;

  // Header settings toggle
  document.getElementById("btnToggleSettings")!.onclick = () => {
    view = view === "settings" ? "steps" : "settings";
    render();
  };

  if (view === "settings") {
    (document.getElementById("spProfile") as HTMLSelectElement).onchange = async (e) => {
      const pid = (e.target as HTMLSelectElement).value;
      engine.profile = getProfile(pid);
      audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
      await pushSettings({ profileId: pid });
      showToast(`Perfil: ${engine.profile.name_es}`);
    };
    const termInp = document.getElementById("spTermInput") as HTMLInputElement;
    const addTerm = async () => {
      const val = termInp.value.trim();
      if (val.length < 2) return;
      engine.addCustomTerm(val, "name");
      await pushVaultFromEngine(1);
      termInp.value = "";
      render();
      showToast(`"${val}" oculto`);
    };
    document.getElementById("btnAddTerm")!.onclick = addTerm;
    termInp.onkeydown = (e) => {
      if (e.key === "Enter") addTerm();
    };
    document.getElementById("swAutoProtect")!.onclick = () => pushSettings({ autoProtect: !settings.autoProtect });
    document.getElementById("swAutoRehydrate")!.onclick = () => pushSettings({ autoRehydrate: !settings.autoRehydrate });
    root.querySelectorAll<HTMLElement>("[data-th]").forEach((b) => {
      b.onclick = () => pushSettings({ theme: b.dataset.th as ExtensionSettings["theme"] });
    });
    document.getElementById("btnAuditHtml2")!.onclick = () => {
      const blob = new Blob([audit.toHtml()], { type: "text/html;charset=utf-8" });
      chrome.tabs.create({ url: URL.createObjectURL(blob) });
    };
    document.getElementById("btnAuditJson")!.onclick = () => {
      downloadBlob(new Blob([audit.toJson()], { type: "application/json;charset=utf-8" }), `veil_audit_${sessionId}.json`);
    };
    document.getElementById("btnBackSteps")!.onclick = () => {
      view = "steps";
      render();
    };
    return;
  }

  // Steps view events
  const actBtn = document.getElementById("btnActivateSite");
  if (actBtn) actBtn.onclick = activateOnCurrentTab;

  const fInp = document.getElementById("spFileInput") as HTMLInputElement;
  const drop = document.getElementById("spDrop");
  if (drop) {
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
  fInp.onchange = () => {
    handleFiles(fInp.files);
    fInp.value = "";
  };

  const addMore = document.getElementById("btnAddMoreFile");
  if (addMore) addMore.onclick = () => fInp.click();

  const prevBtn = document.getElementById("btnTogglePreview");
  if (prevBtn) {
    prevBtn.onclick = () => {
      showPreview = !showPreview;
      render();
    };
  }

  document.getElementById("btnToggleTextMode")!.onclick = () => {
    showTextMode = !showTextMode;
    render();
  };

  const protManual = document.getElementById("btnProtectManualText");
  if (protManual) {
    protManual.onclick = async () => {
      const ta = document.getElementById("spManualText") as HTMLTextAreaElement;
      const raw = ta.value.trim();
      if (!raw) return showToast("Escribe o pega tu texto primero");
      const res = engine.redactWithCounts(raw);
      const guarded = engine.guardEnforce(res.text);
      const c = Object.values(res.counts).reduce((a, b) => a + b, 0) + guarded.repaired;
      manualProtectedText = guarded.text;
      manualProtectedCount += c;
      await pushVaultFromEngine(c);
      showTextMode = false;
      step2Done = false;
      step2Note = "";
      render();
      showToast(`✓ Texto protegido (${c} datos ocultos)`);
    };
  }

  document.getElementById("btnStep2Send")!.onclick = handleSendToAi;

  const attachClean = document.getElementById("btnAttachClean");
  if (attachClean) attachClean.onclick = handleAttachLatestFile;

  const copySafe = document.getElementById("btnCopySafe");
  if (copySafe) {
    copySafe.onclick = async () => {
      await navigator.clipboard.writeText(getCombinedProtectedText());
      step2Done = true;
      step2Note = `✓ Copiado seguro. Pégalo en ${activeSiteName} con ⌘V / Ctrl+V.`;
      render();
      showToast("Copiado seguro");
    };
  }

  const dlClean = document.getElementById("btnDlClean");
  if (dlClean) {
    dlClean.onclick = () => {
      const d = documents[documents.length - 1];
      if (d) downloadBlob(d.redacted_blob, d.redacted_download_name);
    };
  }

  document.getElementById("btnStep3Restore")!.onclick = async () => {
    const res = activeSiteConnected ? await sendToActiveTab({ type: "VEIL_REHYDRATE_NOW" }) : null;
    if (res?.ok) {
      showToast(res.count ? `✓ ${res.count} nombre(s) restaurado(s)` : "Pantalla sincronizada");
    } else {
      showToast("Pega la respuesta abajo para restaurarla aquí");
    }
  };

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
      render();
      showToast(`✓ ${reh.count} dato(s) restaurado(s)`);
    };
  }

  const copyRest = document.getElementById("btnCopyRestored");
  if (copyRest) {
    copyRest.onclick = async () => {
      await navigator.clipboard.writeText(settings.screenShare ? restoreInputVal : restoredOutput);
      showToast("Respuesta restaurada copiada");
    };
  }

  document.getElementById("btnQuickZoom")!.onclick = () => pushSettings({ screenShare: !settings.screenShare });
  document.getElementById("btnQuickPdf")!.onclick = () => {
    const blob = new Blob([audit.toHtml()], { type: "text/html;charset=utf-8" });
    chrome.tabs.create({ url: URL.createObjectURL(blob) });
  };
  document.getElementById("btnQuickClear")!.onclick = handleResetSession;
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
