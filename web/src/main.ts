import "./styles.css";
import { AuditLog } from "./core/audit";
import { ProcessedDocument, buildWordDocxBlob, processFileLocally } from "./core/documents";
import { VeilEngine, accentInsensitiveRegex } from "./core/engine";
import {
  ProviderStatus,
  callLlmFromBrowser,
  getProvidersSnapshot,
  probeProvider,
  saveProviderConfig,
} from "./core/llm";
import { CATEGORY_CATALOG, PROFILES, Profile, getProfile } from "./core/profiles";

interface ChatTurn {
  role: "user" | "assistant";
  content_real: string;
  content_tokens: string;
  provider: string;
  model: string;
  tokens_in_prompt: number;
  tokens_rehydrated: number;
  timestamp_utc: string;
}

type SettingsTab = "cloud" | "local" | "company" | "bridge";

let lang: "es" | "en" = "es";
let screenShare = false;
let themePref = localStorage.getItem("veil_theme") || "system";
const darkMq = window.matchMedia("(prefers-color-scheme: dark)");

let sessionId = makeSessionId();
let engine = new VeilEngine("max");
let audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
let rawFiles: Array<{ filename: string; buffer: ArrayBuffer }> = [];
let documents: ProcessedDocument[] = [];
let chat: ChatTurn[] = [];
let providers: ProviderStatus[] = getProvidersSnapshot();
let selectedProviderId = "demo";
let selectedDocIdx = 0;
let activeDrawer: string | null = null;
let settingsTab: SettingsTab = "cloud";
let onboardingStep = 0;
let bridgeInputVal = "";
let bridgeResult: { text_real: string; text_tokens: string; tokens_rehydrated: number } | null = null;

const TOKEN_PILL_RE =
  /\b(?:First_[A-Za-z0-9_]+\s+Last_[A-Za-z0-9_]+|(?:First|Last|Party|Dep)_[A-Za-z0-9_]+|(?:SSN|ITIN|EIN|PTIN|MERCH|ACCT|ROUTING|BROKER|FORMID|CASE|DEED|CAT|MRN|POLICY|DATE|STATUS|DOB|DEV|card|secret|id_number|postal_code|city|company|job_title|user)_[A-Za-z0-9_]+|[A-Za-z2-9]{4,6}\s+Example\s+Street(?:\s+\d+)?|\+1-\d{3}-555-01\d\d|user_[a-z2-9]+(?:\+\d+)?@example\.test)\b/g;

const PROFILE_TAGS: Record<string, { es: string; en: string }> = {
  max: { es: "Legal · CPA · Médico · Todo", en: "Legal · CPA · Medical · All" },
  legal: { es: "Reglas PR 1.6 / 1.19 / 4.4 · Notaría", en: "PR Rules 1.6 / 1.19 / 4.4 · Legal" },
  cpa: { es: "IRS Pub 4557 · Hacienda PR · FINRA", en: "IRS Pub 4557 · PR Tax · FINRA" },
  medical: { es: "HIPAA Safe Harbor · ICD-10 / CPT", en: "HIPAA Safe Harbor · ICD-10 / CPT" },
  universal: { es: "Uso personal · SOC 2 · ISO", en: "Personal · SOC 2 · ISO" },
};

const I18N = {
  es: {
    newChat: "Nuevo chat",
    sideTools: "Control",
    navShield: "Escudo",
    navInspect: "Qué ve la IA",
    navBridge: "Puente CoCounsel",
    navAudit: "Auditoría",
    navHow: "Cómo funciona",
    navExt: "Extensión Chrome",
    navSettings: "Conectar IA",
    navLegal: "Privacidad y Términos",
    sideFiles: "Archivos",
    btnWhatAiSees: "Qué ve la IA",
    attachBtn: "Archivo",
    maskNameBtn: "Ocultar",
    welcomeTitle: "Analiza en privado.",
    welcomeSub: "100% local en tu dispositivo · 0 archivos al servidor",
    uploadPill: "Subir archivo",
    formatHint: "Excel · Word · PDF (OCR) · Fotos · QuickBooks",
    placeholder: "Pregunta o suelta un archivo…",
  },
  en: {
    newChat: "New chat",
    sideTools: "Controls",
    navShield: "Shield",
    navInspect: "What AI sees",
    navBridge: "CoCounsel Bridge",
    navAudit: "Audit",
    navHow: "How it works",
    navExt: "Chrome Extension",
    navSettings: "Connect AI",
    navLegal: "Privacy & Terms",
    sideFiles: "Files",
    btnWhatAiSees: "What AI sees",
    attachBtn: "File",
    maskNameBtn: "Mask",
    welcomeTitle: "Analyze in private.",
    welcomeSub: "100% local on your device · 0 files uploaded",
    uploadPill: "Upload file",
    formatHint: "Excel · Word · PDF (OCR) · Photos · QuickBooks",
    placeholder: "Ask or drop a file…",
  },
};

function t(k: keyof (typeof I18N)["es"]): string {
  return I18N[lang][k] || k;
}

function makeSessionId(): string {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function highlightTokens(escaped: string): string {
  return escaped.replace(TOKEN_PILL_RE, (m) => `<span class="tok-pill" title="Protegido localmente">${m}</span>`);
}

function renderMarkdown(rawText: string): string {
  const lines = String(rawText ?? "").split(/\r?\n/);
  let html = "";
  let inList = false;
  let tableBuf: string[] = [];
  const flushList = () => {
    if (inList) {
      html += "</ul>";
      inList = false;
    }
  };
  const fmtInline = (s: string) => {
    let out = esc(s);
    out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/_([^_]+)_/g, "<em>$1</em>");
    return highlightTokens(out);
  };
  const flushTable = () => {
    if (!tableBuf.length) return;
    const rows = tableBuf.filter((r) => !/^\|[\s:\-|]+\|$/.test(r.trim()));
    if (rows.length) {
      html += "<table>";
      rows.forEach((r, idx) => {
        const cells = r.trim().replace(/^\||\|$/g, "").split("|").map((c) => fmtInline(c.trim()));
        const tag = idx === 0 ? "th" : "td";
        html += "<tr>" + cells.map((c) => `<${tag}>${c}</${tag}>`).join("") + "</tr>";
      });
      html += "</table>";
    }
    tableBuf = [];
  };
  for (const rawLine of lines) {
    const ln = rawLine.trim();
    if (ln.startsWith("|") && ln.endsWith("|")) {
      flushList();
      tableBuf.push(ln);
      continue;
    }
    flushTable();
    if (!ln) {
      flushList();
      continue;
    }
    if (ln === "---") {
      flushList();
      html += "<hr>";
      continue;
    }
    if (ln.startsWith("### ")) {
      flushList();
      html += `<h3>${fmtInline(ln.slice(4))}</h3>`;
      continue;
    }
    if (ln.startsWith("## ")) {
      flushList();
      html += `<h2>${fmtInline(ln.slice(3))}</h2>`;
      continue;
    }
    if (ln.startsWith("# ")) {
      flushList();
      html += `<h1>${fmtInline(ln.slice(2))}</h1>`;
      continue;
    }
    if (ln.startsWith("- ") || ln.startsWith("* ")) {
      if (!inList) {
        html += "<ul>";
        inList = true;
      }
      html += `<li>${fmtInline(ln.slice(2))}</li>`;
      continue;
    }
    flushList();
    html += `<p>${fmtInline(ln)}</p>`;
  }
  flushList();
  flushTable();
  return `<div class="md-body">${html}</div>`;
}

let toastTimer: number | undefined;
function showToast(msg: string) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove("show"), 3000);
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function openBlobNewTab(html: string) {
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  window.open(url, "_blank");
}

function applyTheme() {
  const resolved = themePref === "system" ? (darkMq.matches ? "dark" : "light") : themePref;
  document.documentElement.setAttribute("data-theme", resolved);
  document.querySelectorAll<HTMLElement>("[data-theme-choice]").forEach((b) => {
    b.classList.toggle("active", b.dataset.themeChoice === themePref);
  });
}

function setTheme(pref: string) {
  themePref = pref;
  localStorage.setItem("veil_theme", pref);
  applyTheme();
}

const CLOSE_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;

function buildShellHtml(): string {
  return `
<div class="side-backdrop" id="sideBackdrop"></div>
<div class="shell" id="shell">
  <aside class="sidebar" id="sidebar">
    <div class="brand-row">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <img src="/mikel-mark.svg" alt="Mikel Media" />
        </div>
        <div>
          <span>Veil</span>
          <span class="brand-sub">by Mikel Media</span>
        </div>
      </div>
      <button class="icon-btn press" aria-label="Contraer menú" id="btnCollapseSide">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/></svg>
      </button>
      <button class="icon-btn press mobile-menu-btn" aria-label="Cerrar menú" id="btnCloseMobileSide">${CLOSE_SVG}</button>
    </div>

    <button class="new-chat-btn press" id="btnNewChat">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
      <span data-i18n="newChat">Nuevo chat</span>
    </button>

    <div>
      <div class="side-label" style="margin-bottom:5px"><span data-i18n="sideTools">Control</span></div>
      <nav class="side-nav">
        <button class="side-btn press" data-open-drawer="shield">
          <span class="side-btn-left">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
            <span data-i18n="navShield">Escudo</span>
          </span>
          <span class="side-pill ok" id="sideProtectedCount">0</span>
        </button>
        <button class="side-btn press" data-open-drawer="inspector">
          <span class="side-btn-left">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>
            <span data-i18n="navInspect">Qué ve la IA</span>
          </span>
          <span class="side-pill" id="sideDocCount">0</span>
        </button>
        <button class="side-btn press" data-open-drawer="bridge">
          <span class="side-btn-left">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
            <span data-i18n="navBridge">Puente CoCounsel</span>
          </span>
        </button>
        <button class="side-btn press" data-open-drawer="audit">
          <span class="side-btn-left">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="m9 15 2 2 4-4"/></svg>
            <span data-i18n="navAudit">Auditoría</span>
          </span>
        </button>
        <button class="side-btn press" data-open-drawer="how">
          <span class="side-btn-left">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="8.5" y="14" width="7" height="7" rx="1.5"/><path d="M6.5 10v2a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2v-2"/><line x1="12" y1="12" x2="12" y2="14"/></svg>
            <span data-i18n="navHow">Cómo funciona</span>
          </span>
        </button>
        <button class="side-btn press" data-open-drawer="extension">
          <span class="side-btn-left">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            <span data-i18n="navExt">Extensión Chrome</span>
          </span>
          <span class="side-pill ok">ZIP</span>
        </button>
        <button class="side-btn press" data-open-drawer="settings">
          <span class="side-btn-left">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
            <span data-i18n="navSettings">Conectar IA</span>
          </span>
        </button>
      </nav>
    </div>

    <div style="min-height:0;display:flex;flex-direction:column;gap:6px">
      <div class="side-label"><span data-i18n="sideFiles">Archivos</span></div>
      <div class="file-mini-list" id="sideFileList"></div>
    </div>

    <div class="side-footer">
      <button class="zoom-toggle press" id="zoomBtn" title="Oculta datos reales en pantalla para llamadas o presentaciones">
        <span id="zoomLbl">Modo Zoom</span>
        <span class="zoom-switch"></span>
      </button>
      <div class="theme-seg" role="group" aria-label="Tema">
        <button class="theme-opt press" data-theme-choice="light">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
          <span>Light</span>
        </button>
        <button class="theme-opt press" data-theme-choice="dark">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
          <span>Dark</span>
        </button>
        <button class="theme-opt press" data-theme-choice="system">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
          <span>Auto</span>
        </button>
      </div>
      <div class="foot-row">
        <button class="foot-mini press" id="btnTutorial">Guía</button>
        <button class="foot-mini press" id="btnLang">ES / EN</button>
      </div>
      <button class="foot-mini press" style="width:100%" data-open-drawer="legal">
        <span data-i18n="navLegal">Privacidad y Términos</span>
      </button>
      <div class="mm-wordmark-wrap">
        <a href="https://mikel.media" target="_blank" rel="noopener" aria-label="Mikel Media">
          <img class="mm-logo-light" src="/mikel-wordmark-light.svg" alt="Mikel Media" />
          <img class="mm-logo-dark" src="/mikel-wordmark-dark.svg" alt="Mikel Media" />
        </a>
      </div>
    </div>
  </aside>

  <main class="stage">
    <header class="stage-header">
      <div class="head-left">
        <button class="icon-btn press mobile-menu-btn" id="mobileMenuBtn" aria-label="Menú">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="17" x2="20" y2="17"/></svg>
        </button>
        <div class="mobile-brand-center">
          <div class="brand-mark" style="width:25px;height:25px;border-radius:7px;padding:3px" aria-hidden="true">
            <img src="/mikel-mark.svg" alt="Mikel Media" />
          </div>
          <span>Veil <span style="font-weight:500;color:var(--muted);font-size:11.5px">by Mikel Media</span></span>
        </div>
        <button class="icon-btn press" id="openSideBtn" style="display:none" aria-label="Abrir menú">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/></svg>
        </button>
        <div class="pill-select head-selects-desktop">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
          <select id="headerProfileSelect" aria-label="Perfil"></select>
        </div>
        <div class="pill-select head-selects-desktop">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M4.93 4.93l2.12 2.12m9.9 9.9 2.12 2.12M2 12h3m14 0h3M4.93 19.07l2.12-2.12m9.9-9.9 2.12-2.12"/></svg>
          <select id="providerSelect" aria-label="IA"></select>
        </div>
      </div>

      <div class="head-right">
        <button class="shield-status-pill press" data-open-drawer="shield">
          <span class="pulse-dot"></span>
          <span id="headerShieldText">0 fugas</span>
        </button>
        <button class="btn-ghost press desktop-only" style="padding:5px 11px;font-size:12px;border-radius:999px" data-open-drawer="inspector" data-i18n="btnWhatAiSees">Qué ve la IA</button>
      </div>
    </header>

    <div class="mobile-subbar">
      <div class="pill-select">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        <select id="mobileProfileSelect" aria-label="Perfil"></select>
      </div>
      <div class="pill-select">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>
        <select id="mobileProviderSelect" aria-label="IA"></select>
      </div>
    </div>

    <div class="chat-scroll" id="chatScroll">
      <div class="chat-inner" id="chatInner"></div>
    </div>

    <div class="composer-dock">
      <div class="composer-box">
        <div class="attached-strip" id="attachedStrip" style="display:none"></div>
        <div class="quick-mask-bar" id="quickMaskBar">
          <input id="quickTermInput" placeholder="Nombre o dato a ocultar…" />
          <select id="quickTermKind" aria-label="Tipo">
            <option value="name">Persona</option>
            <option value="company">Empresa</option>
            <option value="case_number">Caso</option>
            <option value="address">Dirección</option>
            <option value="secret">Otro</option>
          </select>
          <button class="btn-accent press" style="padding:6px 12px;font-size:12px" id="btnQuickMaskAdd">Ocultar</button>
        </div>

        <textarea id="chatInput" class="composer-textarea" rows="1" placeholder="Pregunta o suelta un archivo…"></textarea>

        <div class="composer-row">
          <div class="composer-tools">
            <button class="tool-btn press" id="btnAttach" aria-label="Subir archivo">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
              <span data-i18n="attachBtn">Archivo</span>
            </button>
            <button class="tool-btn press" id="btnToggleMask" aria-label="Ocultar nombre">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="14"/><line x1="9" y1="11" x2="15" y2="11"/></svg>
              <span data-i18n="maskNameBtn">Ocultar</span>
            </button>
            <span id="uploadProgressInline" style="font-size:11.5px;color:var(--accent);font-weight:600;margin-left:2px"></span>
          </div>

          <div style="display:flex;align-items:center;gap:6px">
            <button class="model-chip-btn press" id="composerModelBtn" data-open-drawer="settings"></button>
            <button class="send-circle press" id="sendBtn" aria-label="Enviar">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
            </button>
          </div>
        </div>
      </div>

      <div class="composer-foot">
        <span><strong>Mikel Media</strong></span>
        <span>·</span>
        <button class="footer-link" data-open-drawer="extension">Extensión Chrome/Edge</button>
        <span>·</span>
        <button class="footer-link" data-open-drawer="how">Cómo funciona</button>
        <span>·</span>
        <button class="footer-link" data-open-drawer="legal">Privacidad y Términos</button>
      </div>
    </div>

    <input type="file" id="fileInput" multiple style="display:none"
           accept=".xlsx,.xlsm,.xls,.csv,.docx,.pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff,.qbo,.ofx,.qfx,.iif,.json,.jsonl,.txt,.md" />
  </main>
</div>

<div class="drop-overlay" id="dropOverlay">
  <div class="drop-target">
    <svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="1.6"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
    <h2>Suelta para proteger</h2>
    <p>100% local en tu navegador · 0 bytes al servidor</p>
  </div>
</div>

<div class="backdrop" id="backdrop"></div>

<section class="drawer" id="drawer-shield" aria-label="Escudo">
  <div class="drawer-head"><h2>Escudo</h2><button class="icon-btn press" data-close-drawer aria-label="Cerrar">${CLOSE_SVG}</button></div>
  <div class="drawer-body" id="drawerShieldBody"></div>
</section>

<section class="drawer wide" id="drawer-inspector" aria-label="Qué ve la IA">
  <div class="drawer-head"><h2>Qué ve la IA</h2><button class="icon-btn press" data-close-drawer aria-label="Cerrar">${CLOSE_SVG}</button></div>
  <div class="drawer-body" id="drawerInspectorBody"></div>
</section>

<section class="drawer" id="drawer-bridge" aria-label="Puente CoCounsel">
  <div class="drawer-head"><h2>Puente CoCounsel / Web</h2><button class="icon-btn press" data-close-drawer aria-label="Cerrar">${CLOSE_SVG}</button></div>
  <div class="drawer-body" id="drawerBridgeBody"></div>
</section>

<section class="drawer" id="drawer-audit" aria-label="Auditoría">
  <div class="drawer-head"><h2>Certificado Zero-PII</h2><button class="icon-btn press" data-close-drawer aria-label="Cerrar">${CLOSE_SVG}</button></div>
  <div class="drawer-body" id="drawerAuditBody"></div>
</section>

<section class="drawer" id="drawer-settings" aria-label="Conectar IA">
  <div class="drawer-head"><h2>Conectar IA</h2><button class="icon-btn press" data-close-drawer aria-label="Cerrar">${CLOSE_SVG}</button></div>
  <div class="drawer-body" id="drawerSettingsBody"></div>
</section>

<section class="drawer wide" id="drawer-how" aria-label="Cómo funciona">
  <div class="drawer-head"><h2>Cómo funciona Veil</h2><button class="icon-btn press" data-close-drawer aria-label="Cerrar">${CLOSE_SVG}</button></div>
  <div class="drawer-body" id="drawerHowBody"></div>
</section>

<section class="drawer" id="drawer-extension" aria-label="Extensión Chrome y Edge">
  <div class="drawer-head"><h2>Extensión Chrome / Edge / Brave</h2><button class="icon-btn press" data-close-drawer aria-label="Cerrar">${CLOSE_SVG}</button></div>
  <div class="drawer-body" id="drawerExtensionBody"></div>
</section>

<section class="drawer" id="drawer-legal" aria-label="Privacidad y Términos">
  <div class="drawer-head"><h2>Privacidad y Términos</h2><button class="icon-btn press" data-close-drawer aria-label="Cerrar">${CLOSE_SVG}</button></div>
  <div class="drawer-body" id="drawerLegalBody"></div>
</section>

<div class="modal-wrap" id="onboardingModal" role="dialog" aria-modal="true" aria-label="Guía Veil">
  <div class="modal-card" id="onboardingCard"></div>
</div>

<div class="toast" id="toast"></div>`;
}

// -- Core Session Operations -------------------------------------------------

async function rebuildAllDocuments() {
  engine.resetKnownKeepTerms();
  audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
  const newDocs: ProcessedDocument[] = [];
  for (const rf of rawFiles) {
    const doc = await processFileLocally(engine, rf.buffer, rf.filename);
    newDocs.push(doc);
    audit.documents.push(doc.audit);
  }
  documents = newDocs;
  const allOrig = documents.map((d) => d.original_preview).join("\n");
  for (const ct of engine.customTerms) {
    ct.matches = (allOrig.match(accentInsensitiveRegex(ct.term)) || []).length;
  }
  for (const turn of chat) {
    turn.content_tokens = engine.redact(turn.content_real);
  }
}

async function selectProfile(profileId: string) {
  const next = getProfile(profileId);
  if (engine.profile.id === next.id) return;
  engine.profile = next;
  await rebuildAllDocuments();
  renderAll();
  showToast(`Perfil: ${lang === "es" ? next.name_es : next.name_en}`);
}

function resetSession() {
  const pid = engine.profile.id;
  sessionId = makeSessionId();
  engine = new VeilEngine(pid);
  audit = new AuditLog(sessionId, engine.profile.id, engine.profile.frameworks);
  rawFiles = [];
  documents = [];
  chat = [];
  selectedDocIdx = 0;
  bridgeInputVal = "";
  bridgeResult = null;
  renderAll();
  showToast(lang === "es" ? "Nuevo chat · memoria limpia" : "New chat · memory cleared");
}

async function handleUploadFiles(fileList: FileList | null) {
  if (!fileList || !fileList.length) return;
  const prog = document.getElementById("uploadProgressInline")!;
  prog.textContent = lang === "es" ? "Protegiendo…" : "Protecting…";
  try {
    let added = 0;
    for (const file of Array.from(fileList)) {
      const buf = await file.arrayBuffer();
      const doc = await processFileLocally(engine, buf, file.name, (st) => {
        prog.textContent = st;
      });
      rawFiles.push({ filename: file.name, buffer: buf });
      documents.push(doc);
      audit.documents.push(doc.audit);
      added++;
    }
    if (engine.customTerms.length) {
      const allOrig = documents.map((d) => d.original_preview).join("\n");
      for (const ct of engine.customTerms) {
        ct.matches = (allOrig.match(accentInsensitiveRegex(ct.term)) || []).length;
      }
    }
    selectedDocIdx = Math.max(0, documents.length - 1);
    renderAll();
    const total = Object.values(audit.totalsByCategory()).reduce((a, b) => a + b, 0);
    showToast(`${added} archivo(s) · ${total} datos ocultos (0 fugas)`);
  } catch (err) {
    alert(String(err));
  } finally {
    prog.textContent = "";
    (document.getElementById("fileInput") as HTMLInputElement).value = "";
  }
}

async function handleAddCustomTerm(term: string, kind: string) {
  const clean = term.trim();
  if (clean.length < 2) return;
  engine.addCustomTerm(clean, kind);
  if (rawFiles.length) {
    await rebuildAllDocuments();
  } else {
    for (const turn of chat) turn.content_tokens = engine.redact(turn.content_real);
  }
  renderAll();
  const entry = engine.customTerms.find((c) => c.term.toLowerCase() === clean.toLowerCase());
  showToast(`"${clean}" oculto${entry ? ` (${entry.matches})` : ""}`);
}

async function handleRemoveCustomTerm(idx: number) {
  engine.removeCustomTerm(idx);
  await rebuildAllDocuments();
  renderAll();
}

function buildSystemPrompt(): string {
  const langHint =
    lang === "es"
      ? "Responde en español claro, preciso y estructurado."
      : "Respond in clear, precise, structured English.";
  const sections: string[] = [];
  let used = 0;
  for (const d of documents) {
    let body = d.redacted_text;
    if (used + body.length > 140000) {
      body = body.slice(0, Math.max(0, 140000 - used)) + "\n[... truncated ...]";
    }
    sections.push(`\n--- FILE: ${d.filename} (${d.file_type}) ---\n${body}`);
    used += body.length;
  }
  const blob = sections.length ? sections.join("\n") : "(No documents uploaded yet.)";
  return (
    "You are an expert analytical assistant helping a professional (attorney, notary, CPA, physician, or business user).\n" +
    "IMPORTANT PRIVACY NOTE: All sensitive identifiers (names, SSNs, EINs, bank accounts, case numbers, MRNs, addresses, etc.) " +
    "have been replaced with consistent deterministic pseudonyms. Always preserve these exact pseudonym tokens verbatim in your analysis " +
    "so the user's browser can restore real values locally. Monetary amounts, balances, legal citations, and clinical codes are real.\n" +
    `${langHint}\n\n=== UPLOADED DOCUMENTS (PSEUDONYMIZED) ===\n${blob}`
  );
}

async function handleSendChat(prefill?: string) {
  const inp = document.getElementById("chatInput") as HTMLTextAreaElement;
  const msgRaw = (prefill ?? inp.value).trim();
  if (!msgRaw) return;
  inp.value = "";
  inp.style.height = "auto";

  const sendBtn = document.getElementById("sendBtn") as HTMLButtonElement;
  sendBtn.disabled = true;

  try {
    const msgRedacted = engine.redact(msgRaw);
    const sysGuarded = engine.guardEnforce(buildSystemPrompt());
    const msgGuarded = engine.guardEnforce(msgRedacted);
    if (sysGuarded.leaksRemaining > 0 || msgGuarded.leaksRemaining > 0) {
      throw new Error("Veil Guard: envío bloqueado por dato sensible sin redactar.");
    }

    const history = chat.slice(-12).map((t) => ({ role: t.role, content: t.content_tokens }));
    history.push({ role: "user", content: msgGuarded.text });

    const tokensSent = engine.tokensIn(sysGuarded.text + "\n" + msgGuarded.text).length;
    const pStatus = providers.find((p) => p.id === selectedProviderId);
    const resp = await callLlmFromBrowser({
      provider: selectedProviderId,
      model: pStatus?.defaultModel,
      systemPrompt: sysGuarded.text,
      messages: history,
    });

    const reh = engine.rehydrate(resp.text);
    const now = new Date().toISOString();
    chat.push(
      {
        role: "user",
        content_real: msgRaw,
        content_tokens: msgGuarded.text,
        provider: "",
        model: "",
        tokens_in_prompt: tokensSent,
        tokens_rehydrated: 0,
        timestamp_utc: now,
      },
      {
        role: "assistant",
        content_real: reh.text,
        content_tokens: resp.text,
        provider: resp.provider,
        model: resp.model,
        tokens_in_prompt: tokensSent,
        tokens_rehydrated: reh.count,
        timestamp_utc: now,
      },
    );
    audit.outbound_calls.push({
      timestamp_utc: now,
      provider: resp.provider,
      model: resp.model,
      profile_id: engine.profile.id,
      guard_passed: true,
      guard_repaired: sysGuarded.repaired + msgGuarded.repaired,
      guard_blocked: 0,
      tokens_in_prompt: tokensSent,
      tokens_rehydrated: reh.count,
    });
    renderAll();
  } catch (err) {
    alert(String(err));
  } finally {
    sendBtn.disabled = false;
  }
}

// -- Drawers & Onboarding ----------------------------------------------------

function closeMobileSidebar() {
  document.getElementById("sidebar")?.classList.remove("mobile-open");
  document.getElementById("sideBackdrop")?.classList.remove("open");
}

function openMobileSidebar() {
  document.getElementById("sidebar")?.classList.add("mobile-open");
  document.getElementById("sideBackdrop")?.classList.add("open");
}

function openDrawer(name: string) {
  closeMobileSidebar();
  closeDrawers();
  activeDrawer = name;
  document.getElementById("backdrop")!.classList.add("open");
  document.getElementById("drawer-" + name)!.classList.add("open");
  renderActiveDrawer();
}

function closeDrawers() {
  activeDrawer = null;
  document.getElementById("backdrop")!.classList.remove("open");
  document.querySelectorAll(".drawer").forEach((d) => d.classList.remove("open"));
}

function openOnboarding() {
  onboardingStep = 0;
  document.getElementById("onboardingModal")!.classList.add("open");
  renderOnboarding();
}

function closeOnboarding() {
  localStorage.setItem("veil_web_onboarded_v1", "1");
  document.getElementById("onboardingModal")!.classList.remove("open");
}

function renderOnboarding() {
  const card = document.getElementById("onboardingCard")!;
  const dots = [0, 1, 2].map((i) => `<div class="step-dot ${i <= onboardingStep ? "active" : ""}"></div>`).join("");

  if (onboardingStep === 0) {
    card.innerHTML = `
      <div class="step-dots">${dots}</div>
      <h2>Privacidad real en tu navegador.</h2>
      <p class="sub">Veil by Mikel Media oculta datos sensibles antes de tocar cualquier IA.</p>
      <div class="demo-transform">
        <div class="dt-row"><span class="dt-lbl">1 · Tu archivo local</span><div>María González · 584-22-9183 · <strong>$65,400</strong></div></div>
        <div class="dt-row"><span class="dt-lbl">2 · Lo único que ve la IA</span><div><span class="tok-pill">First_Ab12 Last_Ab12</span> · <span class="tok-pill">SSN_ab12</span> · <strong>$65,400</strong></div></div>
        <div class="dt-row"><span class="dt-lbl">3 · En tu pantalla</span><div>Restaura <strong>María González</strong> al instante.</div></div>
      </div>
      <div class="modal-foot">
        <button class="btn-ghost press" id="obSkip">Saltar</button>
        <button class="btn-accent press" id="obNext1">Siguiente →</button>
      </div>`;
    document.getElementById("obSkip")!.onclick = closeOnboarding;
    document.getElementById("obNext1")!.onclick = () => {
      onboardingStep = 1;
      renderOnboarding();
    };
  } else if (onboardingStep === 1) {
    const allProfs = Object.values(PROFILES);
    card.innerHTML = `
      <div class="step-dots">${dots}</div>
      <h2>Elige tu perfil.</h2>
      <p class="sub">Activa reglas de cumplimiento automáticas.</p>
      <div class="prof-grid">
        ${allProfs
          .map(
            (p: Profile) => `
          <button class="prof-card press ${p.id === engine.profile.id ? "selected" : ""}" data-ob-prof="${esc(p.id)}">
            <strong>${esc(lang === "es" ? p.name_es : p.name_en)}</strong>
            <span>${esc(PROFILE_TAGS[p.id]?.[lang] || "")}</span>
          </button>`,
          )
          .join("")}
      </div>
      <div class="modal-foot">
        <button class="btn-ghost press" id="obBack0">← Atrás</button>
        <button class="btn-accent press" id="obNext2">Siguiente →</button>
      </div>`;
    card.querySelectorAll<HTMLElement>("[data-ob-prof]").forEach((btn) => {
      btn.onclick = async () => {
        await selectProfile(btn.dataset.obProf!);
        renderOnboarding();
      };
    });
    document.getElementById("obBack0")!.onclick = () => {
      onboardingStep = 0;
      renderOnboarding();
    };
    document.getElementById("obNext2")!.onclick = () => {
      onboardingStep = 2;
      renderOnboarding();
    };
  } else {
    card.innerHTML = `
      <div class="step-dots">${dots}</div>
      <h2>Todo listo.</h2>
      <p class="sub">Prueba offline ahora mismo o conecta tu IA preferida.</p>
      <div class="prof-grid" style="margin-bottom:4px">
        <button class="prof-card press" id="obConnect">
          <strong>Conectar IA</strong>
          <span>Claude · OpenAI · Gemini · Ollama · OmniRoute</span>
        </button>
        <button class="prof-card press" id="obBridge">
          <strong>Puente CoCounsel / Web</strong>
          <span>Usa tu suscripción actual sin API key</span>
        </button>
      </div>
      <div class="modal-foot">
        <button class="btn-ghost press" id="obBack1">← Atrás</button>
        <button class="btn-accent press" id="obDone">Empezar →</button>
      </div>`;
    document.getElementById("obBack1")!.onclick = () => {
      onboardingStep = 1;
      renderOnboarding();
    };
    document.getElementById("obConnect")!.onclick = () => {
      closeOnboarding();
      openDrawer("settings");
    };
    document.getElementById("obBridge")!.onclick = () => {
      closeOnboarding();
      openDrawer("bridge");
    };
    document.getElementById("obDone")!.onclick = closeOnboarding;
  }
}

function renderProvidersSelect() {
  if (!providers.some((p) => p.id === selectedProviderId)) selectedProviderId = "demo";
  const optsHtml = providers
    .map((p) => `<option value="${esc(p.id)}" ${p.id === selectedProviderId ? "selected" : ""}>${p.configured || p.running ? "● " : "○ "}${esc(p.name)}</option>`)
    .join("");
  (document.getElementById("providerSelect") as HTMLSelectElement).innerHTML = optsHtml;
  const mobProv = document.getElementById("mobileProviderSelect") as HTMLSelectElement | null;
  if (mobProv) mobProv.innerHTML = optsHtml;

  const p = providers.find((x) => x.id === selectedProviderId);
  const btn = document.getElementById("composerModelBtn")!;
  if (selectedProviderId === "demo") {
    btn.textContent = lang === "es" ? "Modo Prueba" : "Demo Mode";
  } else if (p && !p.configured && !p.running && p.requiresKey) {
    btn.textContent = `Conectar ${p.id}`;
  } else {
    btn.textContent = p?.defaultModel || p?.id || "IA";
  }
}

function renderAll() {
  const totals = audit.totalsByCategory();
  const totalProtected = Object.values(totals).reduce((a, b) => a + b, 0);

  const profHtml = Object.values(PROFILES)
    .map((p) => `<option value="${esc(p.id)}" ${p.id === engine.profile.id ? "selected" : ""}>${esc(lang === "es" ? p.name_es : p.name_en)}</option>`)
    .join("");
  (document.getElementById("headerProfileSelect") as HTMLSelectElement).innerHTML = profHtml;
  const mobProf = document.getElementById("mobileProfileSelect") as HTMLSelectElement | null;
  if (mobProf) mobProf.innerHTML = profHtml;

  renderProvidersSelect();
  document.getElementById("sideProtectedCount")!.textContent = String(totalProtected);
  document.getElementById("sideDocCount")!.textContent = String(documents.length);
  document.getElementById("headerShieldText")!.textContent = totalProtected ? `${totalProtected} ocultos` : "0 fugas";

  // Sidebar file list
  const sfl = document.getElementById("sideFileList")!;
  if (!documents.length) {
    sfl.innerHTML = `<div style="font-size:12px;color:var(--muted);padding:3px 8px">${lang === "es" ? "Sin archivos" : "No files"}</div>`;
  } else {
    sfl.innerHTML = documents
      .map((d, i) => {
        const n = Object.values(d.audit.category_counts).reduce((a, b) => a + b, 0);
        return `
          <div class="file-mini press" data-inspect-idx="${i}">
            <div style="min-width:0">
              <div class="file-mini-name" title="${esc(d.filename)}">${esc(d.filename)}</div>
              <div class="file-mini-meta">${esc(d.file_type.toUpperCase())} · ${n}</div>
            </div>
            <button class="icon-btn" style="width:26px;height:26px" title="Descargar copia segura" data-dl-idx="${i}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            </button>
          </div>`;
      })
      .join("");
    sfl.querySelectorAll<HTMLElement>("[data-inspect-idx]").forEach((row) => {
      row.onclick = () => {
        selectedDocIdx = Number(row.dataset.inspectIdx);
        openDrawer("inspector");
      };
    });
    sfl.querySelectorAll<HTMLElement>("[data-dl-idx]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const d = documents[Number(btn.dataset.dlIdx)];
        if (d) downloadBlob(d.redacted_blob, d.redacted_download_name);
      };
    });
  }

  // Composer attached chips
  const strip = document.getElementById("attachedStrip")!;
  const chips: string[] = [];
  documents.forEach((d, i) => {
    const n = Object.values(d.audit.category_counts).reduce((a, b) => a + b, 0);
    chips.push(
      `<button class="att-chip press" data-chip-doc="${i}"><span>${esc(d.filename)}</span><span style="opacity:.75">· ${n}</span></button>`,
    );
  });
  engine.customTerms.forEach((c) => {
    const label = screenShare ? "Oculto" : c.term;
    chips.push(
      `<button class="att-chip press" style="background:var(--blue-soft);border-color:var(--blue-border);color:var(--blue-ink)" data-chip-shield="1"><span>${esc(label)} → ${esc(c.token)}</span></button>`,
    );
  });
  if (chips.length) {
    strip.style.display = "flex";
    strip.innerHTML = chips.join("");
    strip.querySelectorAll<HTMLElement>("[data-chip-doc]").forEach((b) => {
      b.onclick = () => {
        selectedDocIdx = Number(b.dataset.chipDoc);
        openDrawer("inspector");
      };
    });
    strip.querySelectorAll<HTMLElement>("[data-chip-shield]").forEach((b) => {
      b.onclick = () => openDrawer("shield");
    });
  } else {
    strip.style.display = "none";
  }

  renderChatStage();
  if (activeDrawer) renderActiveDrawer();
}

function renderChatStage() {
  const inner = document.getElementById("chatInner")!;
  const prompts = lang === "es" ? engine.profile.quick_prompts_es : engine.profile.quick_prompts_en;
  const labels =
    lang === "es"
      ? ["Resumir hallazgos", "Detectar errores", "Informe ejecutivo"]
      : ["Summarize", "Spot risks", "Executive memo"];

  if (!chat.length) {
    inner.innerHTML = `
      <div class="welcome">
        <div class="hero-emblem" aria-hidden="true">
          <img src="/mikel-mark.svg" alt="Mikel Media" />
        </div>
        <div class="hero-brand-pill"><span class="mm-diamond"></span><span>Veil · Mikel Media</span></div>
        <h1>${esc(t("welcomeTitle"))}</h1>
        <p class="welcome-sub"><span class="pulse-dot"></span><span>${esc(t("welcomeSub"))}</span></p>
        <div class="quick-pill-row">
          <button class="quick-pill primary-pill press" id="welcomeUploadBtn">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            <span>${esc(t("uploadPill"))}</span>
          </button>
          ${prompts
            .map(
              (_p, idx) => `
            <button class="quick-pill press" data-quick-idx="${idx}">
              <span>${esc(labels[idx] || "Analizar")}</span>
            </button>`,
            )
            .join("")}
        </div>
        <div class="format-hint">${esc(t("formatHint"))}</div>
      </div>`;
    document.getElementById("welcomeUploadBtn")!.onclick = () => document.getElementById("fileInput")!.click();
    inner.querySelectorAll<HTMLElement>("[data-quick-idx]").forEach((b) => {
      b.onclick = () => handleSendChat(prompts[Number(b.dataset.quickIdx)]);
    });
    return;
  }

  inner.innerHTML = chat
    .map((m, idx) => {
      const text = screenShare ? m.content_tokens : m.content_real;
      if (m.role === "user") {
        return `
          <div class="msg-row user">
            <div class="msg-bubble-user">${esc(text)}</div>
            <div class="msg-sent-sub">IA vio: <code>${esc(m.content_tokens.slice(0, 96))}${m.content_tokens.length > 96 ? "…" : ""}</code></div>
          </div>`;
      }
      return `
        <div class="msg-row">
          <div class="msg-ai-wrap">
            <div class="ai-avatar">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
            </div>
            <div class="msg-ai-card">
              ${renderMarkdown(text)}
              <div class="msg-actions">
                <span>0 fugas · ${esc(m.model)} · ${m.tokens_in_prompt} ocultos</span>
                <div class="msg-action-btns">
                  <button class="chip-action press" data-copy-msg="${idx}">Copiar</button>
                  <button class="chip-action press" data-docx-msg="${idx}">Word</button>
                  <button class="chip-action press" data-proof-msg="${idx}">Ver códigos</button>
                </div>
              </div>
              <div id="pf-${idx}" class="proof-box" style="display:none">${highlightTokens(esc(m.content_tokens))}</div>
            </div>
          </div>
        </div>`;
    })
    .join("");

  inner.querySelectorAll<HTMLElement>("[data-copy-msg]").forEach((b) => {
    b.onclick = () => {
      const m = chat[Number(b.dataset.copyMsg)];
      const txt = screenShare ? m.content_tokens : m.content_real;
      navigator.clipboard.writeText(txt).then(() => showToast("Copiado"));
    };
  });
  inner.querySelectorAll<HTMLElement>("[data-docx-msg]").forEach((b) => {
    b.onclick = async () => {
      const idx = Number(b.dataset.docxMsg);
      const m = chat[idx];
      const txt = screenShare ? m.content_tokens : m.content_real;
      const blob = await buildWordDocxBlob(`Veil by Mikel Media (${engine.profile.name_es})`, txt);
      downloadBlob(blob, `veil_${sessionId}_${idx}.docx`);
    };
  });
  inner.querySelectorAll<HTMLElement>("[data-proof-msg]").forEach((b) => {
    b.onclick = () => {
      const el = document.getElementById("pf-" + b.dataset.proofMsg)!;
      el.style.display = el.style.display === "none" ? "block" : "none";
    };
  });

  const sc = document.getElementById("chatScroll")!;
  sc.scrollTop = sc.scrollHeight;
}

function renderActiveDrawer() {
  if (activeDrawer === "shield") renderShieldDrawer();
  else if (activeDrawer === "inspector") renderInspectorDrawer();
  else if (activeDrawer === "bridge") renderBridgeDrawer();
  else if (activeDrawer === "audit") renderAuditDrawer();
  else if (activeDrawer === "settings") renderSettingsDrawer();
  else if (activeDrawer === "how") renderHowDrawer();
  else if (activeDrawer === "extension") renderExtensionDrawer();
  else if (activeDrawer === "legal") renderLegalDrawer();
}

function renderExtensionDrawer() {
  const el = document.getElementById("drawerExtensionBody")!;
  const sites = ["ChatGPT", "Claude", "Gemini", "Westlaw", "CoCounsel", "Lexis+ AI", "Harvey", "Microjuris", "Copilot", "Perplexity", "Cualquier sitio (1 clic)"];
  el.innerHTML = `
    <div class="banner-ok">
      <strong>Usa tu suscripción actual sin API keys.</strong> Auto-protege tus mensajes y archivos en el navegador y restaura los nombres reales solo en tu pantalla.
    </div>

    <div class="prof-card" style="gap:10px;border-color:var(--accent-border)">
      <strong>Veil by Mikel Media — Extensión v1.3 (Wizard 4 Pasos)</strong>
      <span>Incluye la extensión lista para cargar y la guía visual de instalación para Mac, Windows y Linux.</span>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <a class="btn-accent press" href="/downloads/Veil-by-Mikel-Media-Extension.zip" download="Veil-by-Mikel-Media-Extension.zip">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          <span>Descargar Extensión (.zip · 1.1 MB)</span>
        </a>
      </div>
    </div>

    <div>
      <div class="side-label" style="padding:0;margin-bottom:7px">Compatible con</div>
      <div style="display:flex;flex-wrap:wrap;gap:6px">
        ${sites.map((s) => `<span class="side-pill ok">${esc(s)}</span>`).join("")}
      </div>
    </div>

    <div class="prof-card" style="gap:7px">
      <strong>Instalación en 30 segundos</strong>
      <span><strong>1.</strong> Descomprime el ZIP en una carpeta fija (ej. <em>Documentos</em>).</span>
      <span><strong>2.</strong> Abre <code>chrome://extensions</code> (o <code>edge://extensions</code> / <code>brave://extensions</code>) y activa <strong>Modo desarrollador</strong>.</span>
      <span><strong>3.</strong> Clic en <strong>Cargar descomprimida</strong> y selecciona la carpeta <code>Veil-Extension</code>.</span>
    </div>

    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn-ghost press" id="btnExtHow">Ver cómo funciona (0 fugas)</button>
      <a class="btn-ghost press" href="https://github.com/MikelMedia/veil" target="_blank" rel="noopener">Código fuente en GitHub</a>
    </div>`;

  document.getElementById("btnExtHow")!.onclick = () => openDrawer("how");
}

function renderHowDrawer() {
  const el = document.getElementById("drawerHowBody")!;
  el.innerHTML = `
    <div class="flow-zone">
      <div class="flow-zone-title"><span class="pulse-dot"></span><span>100% EN TU DISPOSITIVO</span></div>
      <div class="flow-steps-grid">
        <div class="flow-node"><span class="fn-step">1</span><strong>Archivo</strong><span>Excel, Word, PDF, Fotos</span></div>
        <div class="flow-node"><span class="fn-step">2</span><strong>OCR Local</strong><span>Limpia metadatos</span></div>
        <div class="flow-node"><span class="fn-step">3</span><strong>Seudónimos</strong><span>Oculta PII / PHI</span></div>
        <div class="flow-node" style="border-color:var(--accent)"><span class="fn-step">4</span><strong>Guard ✓</strong><span>Verifica 0 fugas</span></div>
      </div>
      <div class="flow-example">
        María González · <code>584-22-9183</code> · <strong>$65,400</strong> &nbsp;→&nbsp;
        <span class="tok-pill">First_Ab12 Last_Ab12</span> · <span class="tok-pill">SSN_ab12</span> · <strong>$65,400</strong>
      </div>
    </div>

    <div class="flow-boundary"><span>FRONTERA DE PRIVACIDAD</span></div>

    <div class="flow-arrow-down">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>
      <span>Solo seudónimos + montos intactos</span>
    </div>

    <div class="flow-zone-blue">
      <div class="flow-zone-title">5 · TU IA (NUNCA VE DATOS REALES)</div>
      <strong style="font-size:13px">Claude · OpenAI · Gemini · OmniRoute · Ollama · CoCounsel</strong>
    </div>

    <div class="flow-arrow-down">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>
      <span>Regresa a tu navegador</span>
    </div>

    <div class="flow-zone">
      <div class="flow-zone-title">6 · RESTAURADO LOCALMENTE</div>
      <div class="flow-return-grid">
        <div class="flow-node"><strong>Nombres reales</strong><span>Solo en tu pantalla · Exporta Word</span></div>
        <div class="flow-node"><strong>Certificado Zero-PII</strong><span>PDF / JSON con SHA-256</span></div>
      </div>
    </div>

    <details class="acc-item">
      <summary>Qué nunca sale de tu dispositivo</summary>
      <div class="acc-body">
        <ul>
          <li>Archivos originales (Excel, Word, PDF, fotos).</li>
          <li>Nombres, SSN/ITIN/EIN, cuentas, casos, direcciones y MRN.</li>
          <li>Metadatos ocultos de autor/empresa (Regla 4.4 PR).</li>
          <li>Bóveda de códigos (solo RAM; se borra al cerrar).</li>
        </ul>
      </div>
    </details>

    <details class="acc-item">
      <summary>Qué sí ve la IA para analizar</summary>
      <div class="acc-body">
        <ul>
          <li>Seudónimos consistentes (<code>First_Ab12</code>, <code>SSN_ab12</code>).</li>
          <li>Montos monetarios (<code>$65,400</code>) y fechas fiscales intactas.</li>
          <li>Citas legales y códigos médicos (ICD-10 / CPT).</li>
        </ul>
      </div>
    </details>

    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn-accent press" id="btnHowToTutorial">Ver guía rápida</button>
      <button class="btn-ghost press" id="btnHowToLegal">Privacidad y Términos</button>
    </div>`;

  document.getElementById("btnHowToTutorial")!.onclick = () => {
    closeDrawers();
    openOnboarding();
  };
  document.getElementById("btnHowToLegal")!.onclick = () => openDrawer("legal");
}

function renderLegalDrawer() {
  const el = document.getElementById("drawerLegalBody")!;
  el.innerHTML = `
    <div class="banner-ok">
      <strong>Veil by Mikel Media</strong> · Arquitectura Zero-Knowledge (2026)
    </div>

    <details class="acc-item" open>
      <summary>1. Política de Privacidad</summary>
      <div class="acc-body">
        <ul>
          <li><strong>100% local:</strong> Archivos, OCR y seudonimización corren en la RAM de tu dispositivo. Mikel Media jamás recibe ni almacena tus archivos.</li>
          <li><strong>Llaves locales:</strong> API keys y preferencias viven únicamente en tu navegador (<code>localStorage</code>).</li>
          <li><strong>Relay CORS sin estado (<code>/api/llm</code>):</strong> Solo reenvía texto ya seudonimizado y verificado por Guard cuando el proveedor requiere proxy; zero-logging.</li>
          <li><strong>Certificados Zero-PII:</strong> Solo hashes SHA-256 y conteos agregados.</li>
        </ul>
      </div>
    </details>

    <details class="acc-item">
      <summary>2. Términos y Responsabilidad Profesional</summary>
      <div class="acc-body">
        <ul>
          <li><strong>Apoyo técnico (As-Is):</strong> Capa de defensa en profundidad. Verifica siempre en <em>Qué ve la IA</em> antes de enviar.</li>
          <li><strong>Revisión indelegable:</strong> No constituye asesoría legal, contable ni médica. Todo profesional debe validar salidas de IA (Regla 1.19 y 3.3 PR, IRS Pub 4557, IRC § 7216, FINRA).</li>
          <li><strong>HIPAA:</strong> Para PHI usa un modelo local (Ollama) o un proveedor con BAA / Zero Data Retention.</li>
          <li><strong>Licencia:</strong> Marca e interfaz © Mikel Media. Motor base bajo licencia Apache-2.0.</li>
        </ul>
      </div>
    </details>

    <details class="acc-item">
      <summary>3. Borrar datos locales</summary>
      <div class="acc-body">
        <p style="margin:0 0 10px">Elimina todas las API keys y preferencias guardadas en este navegador.</p>
        <button class="btn-ghost press" style="color:var(--danger);border-color:rgba(220,38,38,0.35)" id="btnWipeLocalData">Borrar llaves y datos locales</button>
      </div>
    </details>`;

  document.getElementById("btnWipeLocalData")!.onclick = () => {
    localStorage.clear();
    providers = getProvidersSnapshot();
    selectedProviderId = "demo";
    resetSession();
    closeDrawers();
    showToast("Datos locales y llaves borrados");
  };
}

function renderShieldDrawer() {
  const el = document.getElementById("drawerShieldBody")!;
  const totals = audit.totalsByCategory();
  const rows = Object.entries(totals).map(([kind, count]) => ({
    kind,
    count,
    label: (lang === "es" ? CATEGORY_CATALOG[kind]?.es : CATEGORY_CATALOG[kind]?.en) || kind,
    law: CATEGORY_CATALOG[kind]?.law || engine.profile.frameworks[0] || "",
  }));

  el.innerHTML = `
    <div>
      <div class="side-label" style="padding:0;margin-bottom:8px">Perfil activo</div>
      <div class="prof-grid">
        ${Object.values(PROFILES)
          .map(
            (p) => `
          <button class="prof-card press ${p.id === engine.profile.id ? "selected" : ""}" data-sh-prof="${esc(p.id)}">
            <strong>${esc(lang === "es" ? p.name_es : p.name_en)}</strong>
            <span>${esc(PROFILE_TAGS[p.id]?.[lang] || "")}</span>
          </button>`,
          )
          .join("")}
      </div>
    </div>

    <div>
      <div class="side-label" style="padding:0;margin-bottom:8px">Ocultar dato específico</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <input id="drawerTermInput" style="flex:1;min-width:160px;padding:8px 10px;border:1px solid var(--border);border-radius:9px;background:var(--code-surface)" placeholder="Ej. Mikel Martínez…" />
        <select id="drawerTermKind" style="padding:8px;border:1px solid var(--border);border-radius:9px;background:var(--surface-solid)">
          <option value="name">Persona</option>
          <option value="company">Empresa</option>
          <option value="case_number">Caso</option>
          <option value="address">Dirección</option>
          <option value="secret">Otro</option>
        </select>
        <button class="btn-accent press" id="btnDrawerAddTerm">Ocultar</button>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">
        ${engine.customTerms
          .map(
            (c, idx) =>
              `<span class="term-chip">${esc(screenShare ? "Oculto" : c.term)} → <code>${esc(c.token)}</code> (${c.matches}) <button data-rm-term="${idx}">×</button></span>`,
          )
          .join("")}
      </div>
    </div>

    <div>
      <div class="side-label" style="padding:0;margin-bottom:8px">Entidades protegidas</div>
      ${
        rows.length
          ? `<div class="table-wrap"><table class="clean-table"><thead><tr><th>Categoría</th><th>Cant.</th><th>Normativa</th></tr></thead><tbody>${rows
              .map(
                (r) =>
                  `<tr><td><strong>${esc(r.label)}</strong></td><td><span class="side-pill ok">${r.count}</span></td><td style="font-size:11.5px;color:var(--muted)">${esc(r.law)}</td></tr>`,
              )
              .join("")}</tbody></table></div>`
          : '<div style="font-size:12.5px;color:var(--muted)">Sube un archivo para ver el desglose.</div>'
      }
    </div>`;

  el.querySelectorAll<HTMLElement>("[data-sh-prof]").forEach((b) => {
    b.onclick = () => selectProfile(b.dataset.shProf!);
  });
  const inp = document.getElementById("drawerTermInput") as HTMLInputElement;
  const kindSel = document.getElementById("drawerTermKind") as HTMLSelectElement;
  document.getElementById("btnDrawerAddTerm")!.onclick = () => handleAddCustomTerm(inp.value, kindSel.value);
  inp.onkeydown = (e) => {
    if (e.key === "Enter") handleAddCustomTerm(inp.value, kindSel.value);
  };
  el.querySelectorAll<HTMLElement>("[data-rm-term]").forEach((b) => {
    b.onclick = () => handleRemoveCustomTerm(Number(b.dataset.rmTerm));
  });
}

function renderInspectorDrawer() {
  const el = document.getElementById("drawerInspectorBody")!;
  if (!documents.length) {
    el.innerHTML = `<div class="banner-info">Sube un archivo en el chat para comparar original vs. protegido.</div>`;
    return;
  }
  const doc = documents[selectedDocIdx] || documents[0];
  const pills = documents
    .map(
      (d, i) =>
        `<button class="${i === selectedDocIdx ? "btn-primary" : "btn-ghost"} press" style="padding:6px 11px;font-size:12px" data-insp-tab="${i}">${esc(d.filename)}</button>`,
    )
    .join("");
  const warns = doc.audit.warnings.map((w) => `<div class="banner-warn">${esc(w)}</div>`).join("");
  const meta = doc.audit.metadata_stripped.length
    ? `<div class="banner-ok"><strong>Metadatos limpiados:</strong> ${esc(doc.audit.metadata_stripped.join(", "))}</div>`
    : "";
  const orig = screenShare ? "[Modo Zoom activo]" : doc.original_preview;

  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <div style="display:flex;gap:6px;flex-wrap:wrap">${pills}</div>
      <button class="btn-accent press" style="padding:7px 12px;font-size:12px" id="btnInspDl">Descargar copia segura</button>
    </div>
    ${warns}${meta}
    <div class="split-grid">
      <div class="code-card">
        <div class="code-card-head" style="background:var(--accent-soft);color:var(--accent-ink)">
          <span>Lo que ve la IA</span><span>0 fugas</span>
        </div>
        <pre>${highlightTokens(esc(doc.redacted_text || "(Vacío)"))}</pre>
      </div>
      <div class="code-card">
        <div class="code-card-head" style="background:var(--code-surface)">
          <span>Original local</span>
          <button class="chip-action press" id="btnMaskSel">Ocultar selección</button>
        </div>
        <pre>${esc(orig || "(Vacío)")}</pre>
      </div>
    </div>`;

  el.querySelectorAll<HTMLElement>("[data-insp-tab]").forEach((b) => {
    b.onclick = () => {
      selectedDocIdx = Number(b.dataset.inspTab);
      renderInspectorDrawer();
    };
  });
  document.getElementById("btnInspDl")!.onclick = () => downloadBlob(doc.redacted_blob, doc.redacted_download_name);
  document.getElementById("btnMaskSel")!.onclick = () => {
    const sel = (window.getSelection?.()?.toString() || "").trim();
    if (sel.length < 2) return showToast("Sombrea primero el texto a ocultar");
    handleAddCustomTerm(sel, "name");
  };
}

function renderBridgeDrawer() {
  const el = document.getElementById("drawerBridgeBody")!;
  const allRedacted = documents.map((d) => `--- ${d.filename} ---\n${d.redacted_text}`).join("\n\n");
  const dlBtns = documents
    .map((d, i) => `<button class="chip-action press" data-br-dl="${i}">${esc(d.filename)}</button>`)
    .join("");
  const restoredText = bridgeResult ? (screenShare ? bridgeResult.text_tokens : bridgeResult.text_real) : "";

  el.innerHTML = `
    <div class="banner-info">
      Para <strong>Thomson Reuters CoCounsel</strong>, Westlaw, Lexis+, ChatGPT o Claude web sin API key.
    </div>
    <div class="prof-card" style="gap:8px">
      <strong>1 · Lleva la copia protegida</strong>
      <span>Copia o descarga tus archivos ya seudonimizados.</span>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn-accent press" style="padding:7px 12px;font-size:12px" id="btnBrCopyAll" ${allRedacted ? "" : "disabled"}>Copiar protegido</button>
        ${dlBtns}
      </div>
    </div>
    <div class="prof-card" style="gap:8px">
      <strong>2 · Pega la respuesta externa</strong>
      <textarea id="bridgeInput" rows="4" style="width:100%;padding:9px;border:1px solid var(--border);border-radius:9px;background:var(--code-surface);font-size:13px" placeholder="Pega aquí la respuesta con seudónimos…">${esc(bridgeInputVal)}</textarea>
      <div style="display:flex;gap:8px">
        <button class="btn-primary press" id="btnBrRestore">Restaurar nombres</button>
        <button class="btn-ghost press" id="btnBrClear">Limpiar</button>
      </div>
    </div>
    ${
      bridgeResult
        ? `<div class="prof-card" style="border-color:var(--accent);gap:8px">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>3 · Restaurado (${bridgeResult.tokens_rehydrated})</strong>
              <div style="display:flex;gap:6px">
                <button class="chip-action press" id="btnBrCopyOut">Copiar</button>
                <button class="chip-action press" id="btnBrDocx">Word</button>
              </div>
            </div>
            <div style="padding:10px;border-radius:9px;background:var(--code-surface);border:1px solid var(--border);max-height:240px;overflow:auto">${renderMarkdown(restoredText)}</div>
          </div>`
        : ""
    }`;

  document.getElementById("btnBrCopyAll")!.onclick = () => {
    navigator.clipboard.writeText(allRedacted).then(() => showToast("Copiado — listo para CoCounsel / Web"));
  };
  el.querySelectorAll<HTMLElement>("[data-br-dl]").forEach((b) => {
    b.onclick = () => {
      const d = documents[Number(b.dataset.brDl)];
      if (d) downloadBlob(d.redacted_blob, d.redacted_download_name);
    };
  });
  const inp = document.getElementById("bridgeInput") as HTMLTextAreaElement;
  inp.oninput = () => (bridgeInputVal = inp.value);
  document.getElementById("btnBrRestore")!.onclick = () => {
    const raw = inp.value.trim();
    if (!raw) return showToast("Pega primero la respuesta externa");
    bridgeInputVal = raw;
    const reh = engine.rehydrate(raw);
    bridgeResult = { text_real: reh.text, text_tokens: raw, tokens_rehydrated: reh.count };
    renderBridgeDrawer();
    showToast(`${reh.count} dato(s) restaurado(s)`);
  };
  document.getElementById("btnBrClear")!.onclick = () => {
    bridgeInputVal = "";
    bridgeResult = null;
    renderBridgeDrawer();
  };
  const copyOut = document.getElementById("btnBrCopyOut");
  if (copyOut) copyOut.onclick = () => navigator.clipboard.writeText(restoredText).then(() => showToast("Copiado"));
  const docxOut = document.getElementById("btnBrDocx");
  if (docxOut) {
    docxOut.onclick = async () => {
      const blob = await buildWordDocxBlob("Veil by Mikel Media — Restaurado", restoredText);
      downloadBlob(blob, `veil_restaurado_${sessionId}.docx`);
    };
  }
}

function renderAuditDrawer() {
  const a = audit.toObject();
  const el = document.getElementById("drawerAuditBody")!;
  el.innerHTML = `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
      <div class="prof-card"><span>Documentos</span><strong style="font-size:22px">${a.documents_processed}</strong></div>
      <div class="prof-card"><span>Fugas</span><strong style="font-size:22px;color:var(--accent)">${a.total_unrepaired_leaks}</strong></div>
    </div>
    <div class="prof-card" style="gap:8px">
      <strong>Certificado HTML / PDF</strong>
      <span>Hashes SHA-256 y evidencia Zero-PII para expedientes.</span>
      <div><button class="btn-accent press" id="btnAudHtml">Abrir Certificado</button></div>
    </div>
    <div class="prof-card" style="gap:8px">
      <strong>Reporte JSON</strong>
      <span>Para auditoría técnica IT / SOC 2 / ISO 27001.</span>
      <div><button class="btn-primary press" id="btnAudJson">Descargar JSON</button></div>
    </div>`;
  document.getElementById("btnAudHtml")!.onclick = async () => openBlobNewTab(await audit.toSignedHtml());
  document.getElementById("btnAudJson")!.onclick = async () => {
    const { json } = await audit.toSignedJson();
    downloadBlob(new Blob([json], { type: "application/json;charset=utf-8" }), `veil_audit_${sessionId}.json`);
  };
}

function renderSettingsDrawer() {
  const el = document.getElementById("drawerSettingsBody")!;
  const byId = Object.fromEntries(providers.map((p) => [p.id, p]));
  const localIds = ["omniroute", "ollama", "lmstudio"];
  const cloudIds = ["anthropic", "openai", "gemini"];
  const tips: Record<string, string> = {
    omniroute: "Puerto 20128 · OpenAI-compatible",
    ollama: "Puerto 11434 · 100% offline",
    lmstudio: "Puerto 1234 · LM Studio / vLLM",
    anthropic: "console.anthropic.com",
    openai: "platform.openai.com",
    gemini: "aistudio.google.com",
  };

  let bodyHtml = "";
  if (settingsTab === "cloud") {
    bodyHtml = `
      <div class="banner-info">Tus llaves viven solo en tu navegador. La IA solo recibe seudónimos.</div>
      ${cloudIds
        .map((pid) => {
          const p = byId[pid];
          return `
            <div class="prof-card" style="gap:6px">
              <div style="display:flex;justify-content:space-between;align-items:center">
                <strong>${esc(p.name)}</strong>
                <span class="side-pill ${p.hasKey ? "ok" : ""}">${p.hasKey ? "Activa" : "Sin llave"}</span>
              </div>
              <span>${esc(tips[pid])}</span>
              <div class="key-input-row">
                <input type="password" id="key-${pid}" placeholder="API Key…" />
                <button class="btn-primary press" style="padding:7px 12px;font-size:12px" data-save-key="${pid}">Guardar</button>
              </div>
            </div>`;
        })
        .join("")}`;
  } else if (settingsTab === "local") {
    bodyHtml = localIds
      .map((pid) => {
        const p = byId[pid];
        return `
          <div class="prof-card" style="gap:7px">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong>${esc(p.name)}</strong>
              <span class="side-pill ${p.running ? "ok" : ""}">${p.running ? `${p.models.length} modelos` : "Local"}</span>
            </div>
            <span>${esc(tips[pid])}</span>
            <div class="key-input-row">
              <input id="url-${pid}" value="${esc(p.baseUrl)}" placeholder="http://127.0.0.1:…" />
              <input id="mdl-${pid}" value="${esc(p.defaultModel)}" placeholder="modelo" style="max-width:130px" />
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              ${pid !== "ollama" ? `<input type="password" id="key-${pid}" placeholder="Key (opcional)" style="flex:1;min-width:120px;padding:6px 9px;border:1px solid var(--border);border-radius:8px;font-size:12px;background:var(--code-surface)" />` : ""}
              <button class="btn-ghost press" style="padding:6px 10px;font-size:12px" data-test-p="${pid}">Probar</button>
              <button class="btn-primary press" style="padding:6px 11px;font-size:12px" data-save-p="${pid}">Guardar</button>
            </div>
          </div>`;
      })
      .join("");
  } else if (settingsTab === "company") {
    const comp = byId.company;
    bodyHtml = `
      <div class="prof-card" style="gap:8px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>${esc(comp.name)}</strong>
          <span class="side-pill ${comp.configured ? "ok" : ""}">${comp.configured ? "Activo" : "Sin configurar"}</span>
        </div>
        <span>VPC, Azure OpenAI, AWS Bedrock o LiteLLM corporativo.</span>
        <div class="key-input-row">
          <input id="url-company" value="${esc(comp.baseUrl)}" placeholder="https://ai.tu-firma.com/v1" />
          <input id="mdl-company" value="${esc(comp.defaultModel)}" placeholder="modelo" style="max-width:130px" />
        </div>
        <div class="key-input-row">
          <input type="password" id="key-company" placeholder="Token corporativo" />
          <input id="hdr-company" value="${esc(comp.authHeader)}" placeholder="Authorization" style="max-width:130px" />
        </div>
        <div><button class="btn-accent press" style="padding:7px 14px;font-size:12px" data-save-p="company">Guardar</button></div>
      </div>`;
  } else {
    bodyHtml = `
      <div class="prof-card" style="gap:8px">
        <strong>Extensión Chrome / Edge / Brave (Automática)</strong>
        <span>Usa tu suscripción de ChatGPT, Claude, Gemini o CoCounsel directamente en tu pestaña sin API key.</span>
        <div><button class="btn-accent press" id="btnGoExtension">Descargar Extensión (.zip)</button></div>
      </div>
      <div class="prof-card" style="gap:8px">
        <strong>Puente Manual (Sin instalar nada)</strong>
        <span>Copia datos protegidos hacia CoCounsel, ChatGPT o Claude web y restaura los nombres aquí.</span>
        <div><button class="btn-ghost press" id="btnGoBridge">Abrir Puente →</button></div>
      </div>`;
  }

  el.innerHTML = `
    <div class="seg-tabs" role="tablist">
      <button class="seg-tab press ${settingsTab === "cloud" ? "active" : ""}" data-stab="cloud">Nube</button>
      <button class="seg-tab press ${settingsTab === "local" ? "active" : ""}" data-stab="local">Local</button>
      <button class="seg-tab press ${settingsTab === "company" ? "active" : ""}" data-stab="company">Empresa</button>
      <button class="seg-tab press ${settingsTab === "bridge" ? "active" : ""}" data-stab="bridge">Web</button>
    </div>
    ${bodyHtml}`;

  el.querySelectorAll<HTMLElement>("[data-stab]").forEach((b) => {
    b.onclick = () => {
      settingsTab = b.dataset.stab as SettingsTab;
      renderSettingsDrawer();
    };
  });

  el.querySelectorAll<HTMLElement>("[data-save-key]").forEach((b) => {
    b.onclick = () => {
      const pid = b.dataset.saveKey!;
      const inp = document.getElementById("key-" + pid) as HTMLInputElement;
      saveProviderConfig(pid, { apiKey: inp.value });
      inp.value = "";
      providers = getProvidersSnapshot();
      selectedProviderId = pid;
      renderAll();
      showToast(`Llave de ${pid} guardada`);
    };
  });

  el.querySelectorAll<HTMLElement>("[data-save-p]").forEach((b) => {
    b.onclick = () => {
      const pid = b.dataset.saveP!;
      const baseUrl = (document.getElementById("url-" + pid) as HTMLInputElement | null)?.value;
      const model = (document.getElementById("mdl-" + pid) as HTMLInputElement | null)?.value;
      const authHeader = (document.getElementById("hdr-" + pid) as HTMLInputElement | null)?.value;
      const apiKey = (document.getElementById("key-" + pid) as HTMLInputElement | null)?.value;
      saveProviderConfig(pid, {
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(authHeader !== undefined ? { authHeader } : {}),
        ...(apiKey ? { apiKey } : {}),
      });
      providers = getProvidersSnapshot();
      selectedProviderId = pid;
      renderAll();
      showToast(`${pid} guardado`);
    };
  });

  el.querySelectorAll<HTMLElement>("[data-test-p]").forEach((b) => {
    b.onclick = async () => {
      const pid = b.dataset.testP!;
      const url = (document.getElementById("url-" + pid) as HTMLInputElement | null)?.value;
      const res = await probeProvider(pid, url);
      const item = providers.find((x) => x.id === pid);
      if (item) {
        item.running = res.ok;
        if (res.models.length) {
          item.models = res.models;
          item.defaultModel = res.models[0];
        }
      }
      renderProvidersSelect();
      renderSettingsDrawer();
      showToast(res.ok ? `Conectado a ${pid} (${res.models.length})` : `Sin conexión a ${pid}`);
    };
  });

  const goBridge = document.getElementById("btnGoBridge");
  if (goBridge) goBridge.onclick = () => openDrawer("bridge");
  const goExt = document.getElementById("btnGoExtension");
  if (goExt) goExt.onclick = () => openDrawer("extension");
}

// -- Boot & Event Wiring -----------------------------------------------------

function applyLang() {
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((el) => {
    const k = el.dataset.i18n as keyof (typeof I18N)["es"];
    if (k && I18N[lang][k]) el.textContent = t(k);
  });
  (document.getElementById("chatInput") as HTMLTextAreaElement).placeholder = t("placeholder");
  const zBtn = document.getElementById("zoomBtn")!;
  zBtn.classList.toggle("on", screenShare);
  document.getElementById("zoomLbl")!.textContent = screenShare
    ? lang === "es" ? "Modo Zoom: ON" : "Zoom Mask: ON"
    : lang === "es" ? "Modo Zoom" : "Zoom Mask";
}

function mount() {
  document.getElementById("app")!.innerHTML = buildShellHtml();
  applyTheme();
  darkMq.addEventListener("change", () => {
    if (themePref === "system") applyTheme();
  });

  const toggleSide = () => {
    const collapsed = document.getElementById("shell")!.classList.toggle("collapsed");
    document.getElementById("openSideBtn")!.style.display = collapsed ? "grid" : "none";
  };
  document.getElementById("btnCollapseSide")!.onclick = toggleSide;
  document.getElementById("openSideBtn")!.onclick = toggleSide;
  document.getElementById("mobileMenuBtn")!.onclick = openMobileSidebar;
  document.getElementById("btnCloseMobileSide")!.onclick = closeMobileSidebar;
  document.getElementById("sideBackdrop")!.onclick = closeMobileSidebar;
  document.getElementById("btnNewChat")!.onclick = () => {
    closeMobileSidebar();
    resetSession();
  };
  document.getElementById("backdrop")!.onclick = closeDrawers;
  document.querySelectorAll<HTMLElement>("[data-open-drawer]").forEach((b) => {
    b.onclick = () => openDrawer(b.dataset.openDrawer!);
  });
  document.querySelectorAll<HTMLElement>("[data-close-drawer]").forEach((b) => {
    b.onclick = closeDrawers;
  });
  document.querySelectorAll<HTMLElement>("[data-theme-choice]").forEach((b) => {
    b.onclick = () => setTheme(b.dataset.themeChoice!);
  });
  document.getElementById("zoomBtn")!.onclick = () => {
    screenShare = !screenShare;
    applyLang();
    renderAll();
    showToast(screenShare ? "Modo Zoom activado" : "Modo Zoom desactivado");
  };
  document.getElementById("btnTutorial")!.onclick = openOnboarding;
  document.getElementById("btnLang")!.onclick = () => {
    lang = lang === "es" ? "en" : "es";
    applyLang();
    renderAll();
  };

  (document.getElementById("headerProfileSelect") as HTMLSelectElement).onchange = (e) =>
    selectProfile((e.target as HTMLSelectElement).value);
  const mobProfEl = document.getElementById("mobileProfileSelect") as HTMLSelectElement | null;
  if (mobProfEl) mobProfEl.onchange = (e) => selectProfile((e.target as HTMLSelectElement).value);

  (document.getElementById("providerSelect") as HTMLSelectElement).onchange = (e) => {
    selectedProviderId = (e.target as HTMLSelectElement).value;
    renderProvidersSelect();
  };
  const mobProvEl = document.getElementById("mobileProviderSelect") as HTMLSelectElement | null;
  if (mobProvEl) {
    mobProvEl.onchange = (e) => {
      selectedProviderId = (e.target as HTMLSelectElement).value;
      renderProvidersSelect();
    };
  }

  document.getElementById("btnAttach")!.onclick = () => document.getElementById("fileInput")!.click();
  (document.getElementById("fileInput") as HTMLInputElement).onchange = (e) =>
    handleUploadFiles((e.target as HTMLInputElement).files);

  document.getElementById("btnToggleMask")!.onclick = () => {
    const bar = document.getElementById("quickMaskBar")!;
    bar.classList.toggle("open");
    if (bar.classList.contains("open")) (document.getElementById("quickTermInput") as HTMLInputElement).focus();
  };
  const qInp = document.getElementById("quickTermInput") as HTMLInputElement;
  const qKind = document.getElementById("quickTermKind") as HTMLSelectElement;
  document.getElementById("btnQuickMaskAdd")!.onclick = () => {
    handleAddCustomTerm(qInp.value, qKind.value);
    qInp.value = "";
  };
  qInp.onkeydown = (e) => {
    if (e.key === "Enter") {
      handleAddCustomTerm(qInp.value, qKind.value);
      qInp.value = "";
    }
  };

  const chatInp = document.getElementById("chatInput") as HTMLTextAreaElement;
  chatInp.oninput = () => {
    chatInp.style.height = "auto";
    chatInp.style.height = Math.min(chatInp.scrollHeight, 160) + "px";
  };
  chatInp.onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSendChat();
    }
  };
  document.getElementById("sendBtn")!.onclick = () => handleSendChat();

  // Global drag & drop
  let dragDepth = 0;
  const ov = document.getElementById("dropOverlay")!;
  window.addEventListener("dragenter", (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
      e.preventDefault();
      dragDepth++;
      ov.classList.add("show");
    }
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) ov.classList.remove("show");
  });
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    ov.classList.remove("show");
    if (e.dataTransfer?.files?.length) handleUploadFiles(e.dataTransfer.files);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeMobileSidebar();
      closeDrawers();
      closeOnboarding();
    }
  });

  const firstReady = providers.find((p) => p.configured && p.id !== "demo");
  if (firstReady) selectedProviderId = firstReady.id;

  applyLang();
  renderAll();
  if (!localStorage.getItem("veil_web_onboarded_v1")) {
    openOnboarding();
  }
}

mount();
