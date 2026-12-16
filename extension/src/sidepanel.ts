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
let activeSiteName = "Abre tu IA o portal";
let activeSiteConnected = false;
let activeTabOrigin = "";
let activeTabIdCached: number | null = null;
let expandedDocIdx: number | null = null;
let uploadStatus = "";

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
  toastTimer = window.setTimeout(() => el.classList.remove("show"), 2600);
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
    activeSiteName = activeTabOrigin ? new URL(tab!.url!).hostname.replace(/^www\./i, "") : "Sin pestaña activa";
    activeSiteConnected = false;
  }
  render();
}

async function activateOnCurrentTab() {
  if (activeTabIdCached === null || !activeTabOrigin) {
    showToast("Abre primero una página web (https://...)");
    return;
  }
  try {
    const granted = await chrome.permissions.request({ origins: [activeTabOrigin] });
    if (!granted) {
      showToast("Permiso cancelado");
      return;
    }
    await chrome.scripting.executeScript({
      target: { tabId: activeTabIdCached },
      files: ["content.js"],
    });
    await new Promise((r) => setTimeout(r, 250));
    await pingActiveSite();
    if (activeSiteConnected) {
      showToast(`Veil activado en ${activeSiteName}`);
    } else {
      showToast("Recarga la pestaña una vez para completar la conexión");
    }
  } catch (err) {
    showToast(`No se pudo activar aquí: ${String(err)}`);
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

function buildInjectedPrompt(doc: ProcessedDocument): string {
  return (
    `[Veil by Mikel Media — Archivo protegido localmente. Mantén los códigos exactos como First_Ab12, SSN_ab12 en tu respuesta para restaurar los nombres en mi pantalla.]\n\n` +
    `--- ARCHIVO: ${doc.filename} (${doc.file_type.toUpperCase()}) ---\n${doc.redacted_text}`
  );
}

async function handleFiles(fileList: FileList | null) {
  if (!fileList || !fileList.length) return;
  uploadStatus = "Protegiendo en tu dispositivo…";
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
    showToast(`${fileList.length} archivo(s) protegido(s) · ${totalNew} datos ocultos`);
  } catch (err) {
    showToast(`Error: ${String(err)}`);
  } finally {
    uploadStatus = "";
    render();
  }
}

async function handleInjectFile(doc: ProcessedDocument) {
  const buf = await doc.redacted_blob.arrayBuffer();
  const bytes = Array.from(new Uint8Array(buf));
  const res = await sendToActiveTab({
    type: "VEIL_INJECT_FILE",
    filename: doc.redacted_download_name,
    mimeType: doc.redacted_blob.type || "application/octet-stream",
    bytes,
    fallbackText: buildInjectedPrompt(doc),
  });
  if (res?.ok) {
    showToast(res.mode === "file" ? `Adjuntado seguro a ${activeSiteName}` : `Insertado en ${activeSiteName}`);
  } else {
    await navigator.clipboard.writeText(buildInjectedPrompt(doc));
    showToast("Copiado al portapapeles (abre ChatGPT o Claude y pega)");
  }
}

async function handleInjectText(doc: ProcessedDocument) {
  const text = buildInjectedPrompt(doc);
  const res = await sendToActiveTab({ type: "VEIL_INJECT_TEXT", text });
  if (res?.ok) {
    showToast(`Insertado en ${activeSiteName}`);
  } else {
    await navigator.clipboard.writeText(text);
    showToast("Copiado al portapapeles — pega en tu chat");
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

function render() {
  const root = document.getElementById("app")!;
  const totalProtected = Object.values(audit.totalsByCategory()).reduce((a, b) => a + b, 0);

  root.innerHTML = `
    <div class="sp">
      <header class="sp-head">
        <div class="brand">
          <div class="brand-mark"><img src="mikel-mark.svg" alt="Mikel Media" /></div>
          <div>
            <div class="brand-title">Veil Shield</div>
            <div class="brand-sub">by Mikel Media</div>
          </div>
        </div>
        <div class="site-pill" title="Pestaña de IA detectada">
          <span class="dot ${activeSiteConnected ? "" : "idle"}"></span>
          <span>${esc(activeSiteName)}</span>
        </div>
      </header>

      ${
        !activeSiteConnected && activeTabOrigin
          ? `<section class="card" style="border-color:var(--accent-border)">
              <div style="font-size:12px;color:var(--ink-2)">
                <strong>${esc(activeSiteName)}</strong> aún no está conectado. Actívalo en 1 clic:
              </div>
              <button class="btn-grad press" id="btnActivateSite">Activar Veil en esta página</button>
            </section>`
          : ""
      }

      <section class="card">
        <div class="sec-label">
          <span>Perfil de cumplimiento</span>
          <span style="color:var(--accent)">${totalProtected} ocultos · 0 fugas</span>
        </div>
        <select class="select-full" id="spProfile">
          ${Object.values(PROFILES)
            .map((p) => `<option value="${esc(p.id)}" ${p.id === settings.profileId ? "selected" : ""}>${esc(p.name_es)}</option>`)
            .join("")}
        </select>
        <div class="btn-row">
          <button class="btn-grad press" id="btnProtectInput">Proteger mensaje</button>
          <button class="btn-ghost press" id="btnRehydrateNow">Restaurar chat</button>
        </div>
      </section>

      <section class="card">
        <div class="sec-label"><span>Subir archivo seguro</span></div>
        <div class="drop-box press" id="spDrop">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="1.9"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
          <strong>${uploadStatus ? esc(uploadStatus) : "Suelta o elige un archivo"}</strong>
          <span>Excel · Word · PDF · Fotos · QuickBooks</span>
        </div>
        <input type="file" id="spFileInput" multiple style="display:none"
               accept=".xlsx,.xlsm,.xls,.csv,.docx,.pdf,.png,.jpg,.jpeg,.webp,.qbo,.ofx,.qfx,.iif,.json,.txt,.md" />
        ${
          documents.length
            ? documents
                .map((d, i) => {
                  const n = Object.values(d.audit.category_counts).reduce((a, b) => a + b, 0);
                  const open = expandedDocIdx === i;
                  return `
                    <div class="doc-item">
                      <div class="doc-head">
                        <span class="doc-name" title="${esc(d.filename)}">${esc(d.filename)}</span>
                        <span class="pill-sm">${n} ocultos</span>
                      </div>
                      <div class="btn-row">
                        <button class="btn-grad press" data-inj-file="${i}">Adjuntar seguro</button>
                        <button class="btn-ghost press" data-inj-text="${i}">Insertar texto</button>
                      </div>
                      <div style="display:flex;justify-content:space-between;align-items:center">
                        <button class="btn-ghost press" style="padding:4px 8px;font-size:11px" data-toggle-prev="${i}">${open ? "Ocultar vista" : "Qué ve la IA"}</button>
                        <button class="btn-ghost press" style="padding:4px 8px;font-size:11px" data-dl-doc="${i}">Descargar</button>
                      </div>
                      ${open ? `<div class="preview-box">${esc(d.redacted_text.slice(0, 3500))}</div>` : ""}
                    </div>`;
                })
                .join("")
            : ""
        }
      </section>

      <section class="card">
        <div class="sec-label"><span>Ocultar nombre o dato</span></div>
        <div class="input-row">
          <input id="spTermInput" placeholder="Ej. Mikel Martínez…" />
          <button class="btn-grad press" id="btnAddTerm">Ocultar</button>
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
        <div class="sec-label"><span>Automatización</span></div>
        <div class="toggle-row">
          <span>Auto-proteger al enviar</span>
          <button class="sw ${settings.autoProtect ? "on" : ""}" id="swAutoProtect" aria-label="Auto-proteger"></button>
        </div>
        <div class="toggle-row">
          <span>Restaurar nombres en chat</span>
          <button class="sw ${settings.autoRehydrate ? "on" : ""}" id="swAutoRehydrate" aria-label="Restaurar nombres"></button>
        </div>
        <div class="toggle-row">
          <span>Modo Zoom (ocultar en pantalla)</span>
          <button class="sw ${settings.screenShare ? "on" : ""}" id="swZoom" aria-label="Modo Zoom"></button>
        </div>
      </section>

      <section class="card">
        <div class="sec-label"><span>Auditoría y sesión</span></div>
        <div class="btn-row">
          <button class="btn-ghost press" id="btnAuditHtml">Certificado PDF</button>
          <button class="btn-ghost press" id="btnAuditJson">Exportar JSON</button>
        </div>
        <button class="btn-ghost press" style="color:var(--danger)" id="btnClearSession">Nueva sesión (limpiar RAM)</button>
        <div class="theme-seg">
          <button class="theme-opt ${settings.theme === "light" ? "active" : ""}" data-th="light">Light</button>
          <button class="theme-opt ${settings.theme === "dark" ? "active" : ""}" data-th="dark">Dark</button>
          <button class="theme-opt ${settings.theme === "system" ? "active" : ""}" data-th="system">Auto</button>
        </div>
      </section>

      <footer class="foot">
        <a href="https://mikel.media" target="_blank" rel="noopener">
          <img class="mm-logo-light" src="mikel-wordmark-light.svg" alt="Mikel Media" />
          <img class="mm-logo-dark" src="mikel-wordmark-dark.svg" alt="Mikel Media" />
        </a>
        <div class="foot-links">
          <a href="https://veil.mikel.media" target="_blank" rel="noopener">veil.mikel.media</a>
          <span>·</span>
          <span>100% Local · 0 Fugas</span>
        </div>
      </footer>
    </div>
    <div class="toast" id="spToast"></div>
  `;

  // Wire events
  const actBtn = document.getElementById("btnActivateSite");
  if (actBtn) actBtn.onclick = activateOnCurrentTab;

  (document.getElementById("spProfile") as HTMLSelectElement).onchange = async (e) => {
    const pid = (e.target as HTMLSelectElement).value;
    engine.profile = getProfile(pid);
    audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
    await pushSettings({ profileId: pid });
    showToast(`Perfil: ${engine.profile.name_es}`);
  };

  document.getElementById("btnProtectInput")!.onclick = async () => {
    const res = await sendToActiveTab({ type: "VEIL_PROTECT_CURRENT_INPUT" });
    if (!res) return showToast("Abre una pestaña de ChatGPT, Claude, Gemini o CoCounsel");
    showToast(res.changed ? `Protegidos ${res.count} dato(s)` : "Sin datos sensibles en el mensaje");
  };

  document.getElementById("btnRehydrateNow")!.onclick = async () => {
    const res = await sendToActiveTab({ type: "VEIL_REHYDRATE_NOW" });
    if (!res) return showToast("Abre una pestaña de IA para restaurar");
    showToast(res.count ? `${res.count} dato(s) restaurado(s)` : "Chat sincronizado");
  };

  const drop = document.getElementById("spDrop")!;
  const fInp = document.getElementById("spFileInput") as HTMLInputElement;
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
  fInp.onchange = () => {
    handleFiles(fInp.files);
    fInp.value = "";
  };

  root.querySelectorAll<HTMLElement>("[data-inj-file]").forEach((b) => {
    b.onclick = () => handleInjectFile(documents[Number(b.dataset.injFile)]);
  });
  root.querySelectorAll<HTMLElement>("[data-inj-text]").forEach((b) => {
    b.onclick = () => handleInjectText(documents[Number(b.dataset.injText)]);
  });
  root.querySelectorAll<HTMLElement>("[data-toggle-prev]").forEach((b) => {
    b.onclick = () => {
      const idx = Number(b.dataset.togglePrev);
      expandedDocIdx = expandedDocIdx === idx ? null : idx;
      render();
    };
  });
  root.querySelectorAll<HTMLElement>("[data-dl-doc]").forEach((b) => {
    b.onclick = () => {
      const d = documents[Number(b.dataset.dlDoc)];
      if (d) downloadBlob(d.redacted_blob, d.redacted_download_name);
    };
  });

  const termInp = document.getElementById("spTermInput") as HTMLInputElement;
  const addTerm = async () => {
    const val = termInp.value.trim();
    if (val.length < 2) return;
    engine.addCustomTerm(val, "name");
    await pushVaultFromEngine(1);
    termInp.value = "";
    render();
    showToast(`"${val}" oculto en toda la sesión`);
  };
  document.getElementById("btnAddTerm")!.onclick = addTerm;
  termInp.onkeydown = (e) => {
    if (e.key === "Enter") addTerm();
  };

  document.getElementById("swAutoProtect")!.onclick = () => pushSettings({ autoProtect: !settings.autoProtect });
  document.getElementById("swAutoRehydrate")!.onclick = () => pushSettings({ autoRehydrate: !settings.autoRehydrate });
  document.getElementById("swZoom")!.onclick = () => pushSettings({ screenShare: !settings.screenShare });

  document.getElementById("btnAuditHtml")!.onclick = () => {
    const blob = new Blob([audit.toHtml()], { type: "text/html;charset=utf-8" });
    chrome.tabs.create({ url: URL.createObjectURL(blob) });
  };
  document.getElementById("btnAuditJson")!.onclick = () => {
    downloadBlob(new Blob([audit.toJson()], { type: "application/json;charset=utf-8" }), `veil_audit_${sessionId}.json`);
  };
  document.getElementById("btnClearSession")!.onclick = async () => {
    sessionId = makeId();
    engine = new VeilEngine(settings.profileId);
    audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
    documents = [];
    expandedDocIdx = null;
    await chrome.runtime.sendMessage({ type: "VEIL_CLEAR_VAULT" } satisfies ExtensionMessage);
    render();
    showToast("Memoria RAM limpiada");
  };

  root.querySelectorAll<HTMLElement>("[data-th]").forEach((b) => {
    b.onclick = () => pushSettings({ theme: b.dataset.th as ExtensionSettings["theme"] });
  });
}

// -- Boot Side Panel ---------------------------------------------------------

async function boot() {
  darkMq.addEventListener("change", () => {
    if (settings.theme === "system") applyTheme();
  });

  chrome.runtime.onMessage.addListener((msg: ExtensionMessage) => {
    if (msg.type === "VEIL_STATE_PUSH") {
      settings = { ...msg.state.settings };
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
