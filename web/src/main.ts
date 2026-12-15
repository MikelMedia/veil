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
let onboardingStep = 0;
let bridgeInputVal = "";
let bridgeResult: { text_real: string; text_tokens: string; tokens_rehydrated: number } | null = null;

const TOKEN_PILL_RE =
  /\b(?:First_[A-Za-z0-9_]+\s+Last_[A-Za-z0-9_]+|(?:First|Last|Party|Dep)_[A-Za-z0-9_]+|(?:SSN|ITIN|EIN|PTIN|MERCH|ACCT|ROUTING|BROKER|FORMID|CASE|DEED|CAT|MRN|POLICY|DATE|STATUS|DOB|DEV|card|secret|id_number|postal_code|city|company|job_title|user)_[A-Za-z0-9_]+|[A-Za-z2-9]{4,6}\s+Example\s+Street(?:\s+\d+)?|\+1-\d{3}-555-01\d\d|user_[a-z2-9]+(?:\+\d+)?@example\.test)\b/g;

const I18N = {
  es: {
    newChat: "Nuevo chat privado",
    sideTools: "Privacidad y Control",
    navShield: "Escudo y cumplimiento",
    navInspect: "Qué ve la IA",
    navBridge: "Puente CoCounsel / Web",
    navAudit: "Certificado auditoría",
    navHow: "Cómo funciona (Diagrama)",
    navSettings: "Conectar IA y servidores",
    navLegal: "Términos y Privacidad",
    sideFiles: "Archivos en este chat",
    btnWhatAiSees: "Qué ve la IA",
    attachBtn: "Adjuntar",
    maskNameBtn: "Ocultar nombre",
    welcomeBadge: "100% en tu navegador · 0 archivos al servidor · OCR local",
    welcomeTitle: "¿Qué documento quieres analizar hoy?",
    welcomeSub:
      "Funciona como ChatGPT o Claude, pero tus archivos jamás se suben a un servidor. Suelta Excel, Word, PDFs escaneados o fotos: todo se protege dentro de tu computadora y los nombres reales se restauran solo en tu pantalla.",
    dropCtaTitle: "Suelta tus archivos aquí o haz clic para elegir",
    dropCtaSub: "Excel (.xlsx/.xls), Word (.docx), PDF + OCR local, fotos (.png/.jpg), CSV, QuickBooks (.qbo/.ofx)",
    placeholder: "Pregunta sobre tus archivos o suelta un Excel, Word, PDF escaneado o foto aquí...",
  },
  en: {
    newChat: "New private chat",
    sideTools: "Privacy & Controls",
    navShield: "Shield & compliance",
    navInspect: "What AI sees",
    navBridge: "CoCounsel / Web Bridge",
    navAudit: "Audit certificate",
    navHow: "How it works (Flowchart)",
    navSettings: "Connect AI & servers",
    navLegal: "Terms & Privacy",
    sideFiles: "Files in this chat",
    btnWhatAiSees: "What AI sees",
    attachBtn: "Attach",
    maskNameBtn: "Mask a name",
    welcomeBadge: "100% in your browser · 0 files uploaded · Local OCR",
    welcomeTitle: "What document do you want to analyze safely?",
    welcomeSub:
      "Works like ChatGPT or Claude, except your files never touch a server. Drop Excel, Word, scanned PDFs, or photos — Veil masks PII in browser RAM and restores real names on your screen.",
    dropCtaTitle: "Drop files here or click to browse",
    dropCtaSub: "Excel (.xlsx/.xls), Word (.docx), PDF + local OCR, photos (.png/.jpg), CSV, QuickBooks (.qbo/.ofx)",
    placeholder: "Ask about your files or drop Excel, Word, scanned PDFs, or photos here...",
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
  return escaped.replace(TOKEN_PILL_RE, (m) => `<span class="tok-pill" title="Dato protegido localmente por Veil">${m}</span>`);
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
  toastTimer = window.setTimeout(() => el.classList.remove("show"), 3200);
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

function buildShellHtml(): string {
  return `
<div class="side-backdrop" id="sideBackdrop"></div>
<div class="shell" id="shell">
  <aside class="sidebar" id="sidebar">
    <div class="brand-row">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
        </div>
        <div>
          <span>Veil</span>
          <span class="brand-sub">by Mikel Media</span>
        </div>
      </div>
      <button class="icon-btn press" aria-label="Toggle sidebar" id="btnCollapseSide">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/></svg>
      </button>
      <button class="icon-btn press mobile-menu-btn" aria-label="Cerrar menú" id="btnCloseMobileSide">✕</button>
    </div>

    <button class="new-chat-btn press" id="btnNewChat">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
      <span data-i18n="newChat">Nuevo chat privado</span>
    </button>

    <div>
      <div class="side-label" style="margin-bottom:5px"><span data-i18n="sideTools">Privacidad y Control</span></div>
      <nav class="side-nav">
        <button class="side-btn press" data-open-drawer="shield">
          <span class="side-btn-left">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
            <span data-i18n="navShield">Escudo y cumplimiento</span>
          </span>
          <span class="side-pill ok" id="sideProtectedCount">0</span>
        </button>
        <button class="side-btn press" data-open-drawer="inspector">
          <span class="side-btn-left">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>
            <span data-i18n="navInspect">Qué ve la IA</span>
          </span>
          <span class="side-pill" id="sideDocCount">0</span>
        </button>
        <button class="side-btn press" data-open-drawer="bridge">
          <span class="side-btn-left">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
            <span data-i18n="navBridge">Puente CoCounsel / Web</span>
          </span>
        </button>
        <button class="side-btn press" data-open-drawer="audit">
          <span class="side-btn-left">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="m9 15 2 2 4-4"/></svg>
            <span data-i18n="navAudit">Certificado auditoría</span>
          </span>
        </button>
        <button class="side-btn press" data-open-drawer="how">
          <span class="side-btn-left">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="8.5" y="14" width="7" height="7" rx="1.5"/><path d="M6.5 10v2a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2v-2"/><line x1="12" y1="12" x2="12" y2="14"/></svg>
            <span data-i18n="navHow">Cómo funciona (Diagrama)</span>
          </span>
        </button>
        <button class="side-btn press" data-open-drawer="settings">
          <span class="side-btn-left">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
            <span data-i18n="navSettings">Conectar IA y servidores</span>
          </span>
        </button>
      </nav>
    </div>

    <div style="min-height:0;display:flex;flex-direction:column;gap:6px">
      <div class="side-label"><span data-i18n="sideFiles">Archivos en este chat</span></div>
      <div class="file-mini-list" id="sideFileList"></div>
    </div>

    <div class="side-footer">
      <button class="zoom-toggle press" id="zoomBtn" title="Oculta los nombres reales también en tu propia pantalla para llamadas en Zoom o grabaciones.">
        <div>
          <div id="zoomLbl">Modo Zoom: OFF</div>
          <div style="font-size:10.5px;font-weight:500;opacity:0.75" id="zoomSub">Ves datos reales solo en tu PC</div>
        </div>
        <span class="zoom-switch"></span>
      </button>
      <div class="theme-seg" role="group" aria-label="Theme">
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
        <button class="foot-mini press" id="btnTutorial">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          <span>Tutorial</span>
        </button>
        <button class="foot-mini press" id="btnLang">ES / EN</button>
      </div>
      <button class="foot-mini press" style="width:100%" data-open-drawer="legal">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        <span data-i18n="navLegal">Términos y Privacidad</span>
      </button>
      <div style="text-align:center;font-size:10.5px;color:var(--muted);padding-top:2px">
        © 2026 <strong>Mikel Media</strong> · veil.mikel.media
      </div>
    </div>
  </aside>

  <main class="stage">
    <header class="stage-header">
      <div class="head-left">
        <button class="icon-btn press mobile-menu-btn" id="mobileMenuBtn" aria-label="Abrir menú">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
        </button>
        <button class="icon-btn press" id="openSideBtn" style="display:none" aria-label="Open sidebar">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/></svg>
        </button>
        <div class="pill-select">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
          <select id="headerProfileSelect"></select>
        </div>
        <div class="pill-select">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v3m6.36-.36-2.12 2.12M21 12h-3m.36 6.36-2.12-2.12M12 21v-3m-6.36.36 2.12-2.12M3 12h3m-.36-6.36 2.12 2.12"/></svg>
          <select id="providerSelect"></select>
        </div>
      </div>

      <div class="head-right">
        <button class="shield-status-pill press" data-open-drawer="shield">
          <span class="pulse-dot"></span>
          <span id="headerShieldText">0 fugas</span>
        </button>
        <button class="btn-ghost press desktop-only" style="padding:5px 10px;font-size:12px" data-open-drawer="how">Cómo funciona</button>
        <button class="btn-ghost press desktop-only" style="padding:5px 10px;font-size:12px" data-open-drawer="inspector" data-i18n="btnWhatAiSees">Qué ve la IA</button>
      </div>
    </header>

    <div class="chat-scroll" id="chatScroll">
      <div class="chat-inner" id="chatInner"></div>
    </div>

    <div class="composer-dock">
      <div class="composer-box">
        <div class="attached-strip" id="attachedStrip" style="display:none"></div>
        <div class="quick-mask-bar" id="quickMaskBar">
          <input id="quickTermInput" placeholder="Escribe un nombre o dato que quieras ocultar (ej. Mikel Martínez)..." />
          <select id="quickTermKind">
            <option value="name">Nombre / Persona</option>
            <option value="company">Empresa</option>
            <option value="case_number">Expediente / Caso</option>
            <option value="address">Dirección</option>
            <option value="secret">Otro dato</option>
          </select>
          <button class="btn-accent press" style="padding:6px 12px;font-size:12px" id="btnQuickMaskAdd">Ocultar</button>
        </div>

        <textarea id="chatInput" class="composer-textarea" rows="1" placeholder="Pregunta sobre tus archivos o suelta un Excel, Word, PDF escaneado o foto aquí..."></textarea>

        <div class="composer-row">
          <div class="composer-tools">
            <button class="tool-btn press" id="btnAttach">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
              <span data-i18n="attachBtn">Adjuntar</span>
            </button>
            <button class="tool-btn press" id="btnToggleMask">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="14"/><line x1="9" y1="11" x2="15" y2="11"/></svg>
              <span data-i18n="maskNameBtn">Ocultar nombre</span>
            </button>
            <span id="uploadProgressInline" style="font-size:12px;color:var(--accent);font-weight:600;margin-left:4px"></span>
          </div>

          <div style="display:flex;align-items:center;gap:8px">
            <span id="composerModelHint" style="font-size:11.5px;color:var(--muted)"></span>
            <button class="send-circle press" id="sendBtn" aria-label="Enviar">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
            </button>
          </div>
        </div>
      </div>
      <div class="composer-foot">
        <span id="composerDisclaimer"></span>
        <span>·</span>
        <button class="footer-link" data-open-drawer="how">Cómo funciona</button>
        <span>·</span>
        <button class="footer-link" data-open-drawer="legal">Términos y Privacidad</button>
        <span>·</span>
        <span><strong>Mikel Media</strong></span>
      </div>
    </div>

    <input type="file" id="fileInput" multiple style="display:none"
           accept=".xlsx,.xlsm,.xls,.csv,.docx,.pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff,.qbo,.ofx,.qfx,.iif,.json,.jsonl,.txt,.md" />
  </main>
</div>

<div class="drop-overlay" id="dropOverlay">
  <div class="drop-target">
    <svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="1.6"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
    <h2>Suelta tus archivos para protegerlos en tu navegador</h2>
    <p>Excel, Word, PDF digital o escaneado (OCR local automático), fotos, CSV y QuickBooks. 0 bytes suben a ningún servidor.</p>
  </div>
</div>

<div class="backdrop" id="backdrop"></div>

<section class="drawer" id="drawer-shield" aria-label="Escudo y Cumplimiento">
  <div class="drawer-head"><h2>Escudo y Cumplimiento</h2><button class="icon-btn press" data-close-drawer>✕</button></div>
  <div class="drawer-body" id="drawerShieldBody"></div>
</section>

<section class="drawer wide" id="drawer-inspector" aria-label="Qué ve la IA">
  <div class="drawer-head"><h2>Original vs. Lo que ve la IA</h2><button class="icon-btn press" data-close-drawer>✕</button></div>
  <div class="drawer-body" id="drawerInspectorBody"></div>
</section>

<section class="drawer" id="drawer-bridge" aria-label="Puente Externo">
  <div class="drawer-head"><h2>Puente Externo (Thomson Reuters / Web)</h2><button class="icon-btn press" data-close-drawer>✕</button></div>
  <div class="drawer-body" id="drawerBridgeBody"></div>
</section>

<section class="drawer" id="drawer-audit" aria-label="Certificado de Auditoría">
  <div class="drawer-head"><h2>Certificado de Auditoría (Zero-PII)</h2><button class="icon-btn press" data-close-drawer>✕</button></div>
  <div class="drawer-body" id="drawerAuditBody"></div>
</section>

<section class="drawer" id="drawer-settings" aria-label="Conectar IA y servidores">
  <div class="drawer-head"><h2>Conectar IA y Servidores</h2><button class="icon-btn press" data-close-drawer>✕</button></div>
  <div class="drawer-body" id="drawerSettingsBody"></div>
</section>

<section class="drawer wide" id="drawer-how" aria-label="Cómo funciona Veil">
  <div class="drawer-head"><h2>Cómo funciona Veil by Mikel Media</h2><button class="icon-btn press" data-close-drawer>✕</button></div>
  <div class="drawer-body" id="drawerHowBody"></div>
</section>

<section class="drawer" id="drawer-legal" aria-label="Términos y Política de Privacidad">
  <div class="drawer-head"><h2>Términos y Política de Privacidad</h2><button class="icon-btn press" data-close-drawer>✕</button></div>
  <div class="drawer-body" id="drawerLegalBody"></div>
</section>

<div class="modal-wrap" id="onboardingModal" role="dialog" aria-modal="true" aria-label="Tutorial Veil">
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
  showToast(`Perfil activo: ${lang === "es" ? next.name_es : next.name_en}`);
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
  showToast(lang === "es" ? "Nuevo chat iniciado — memoria limpiada" : "New private chat started");
}

async function handleUploadFiles(fileList: FileList | null) {
  if (!fileList || !fileList.length) return;
  const prog = document.getElementById("uploadProgressInline")!;
  prog.textContent = lang === "es" ? "Procesando 100% en tu navegador..." : "Processing locally in browser...";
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
    showToast(`${added} archivo(s) protegido(s) en tu navegador · ${total} datos ocultos (0 fugas)`);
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
  showToast(`"${clean}" oculto en mayúsculas y acentos${entry ? ` (${entry.matches} coincidencias)` : ""}`);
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
      throw new Error("Veil Guard fail-closed: se bloqueó el envío porque quedó un dato sensible sin redactar.");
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
      <h2>Bienvenido a Veil — Tu Chat Privado 100% en tu Navegador</h2>
      <p class="sub">Usa IA igual que ChatGPT o Claude, pero con una garantía real: <strong>tus archivos jamás se suben a ningún servidor</strong>. Todo el análisis de Excel, Word, PDF y OCR corre dentro de tu propia computadora.</p>
      <div class="demo-transform">
        <div class="dt-row"><span class="dt-lbl">1. En tu archivo local (Excel, Word, PDF o foto)</span><div>María González · SSN 584-22-9183 · Planilla 1805138208-01 · Salario: <strong>$65,400.00</strong></div></div>
        <div class="dt-row"><span class="dt-lbl">2. Lo único que ve la IA (seudonimizado en tu navegador)</span><div><span class="tok-pill">First_Ab12 Last_Ab12</span> · <span class="tok-pill">SSN_ab12</span> · <span class="tok-pill">FORMID_ab12</span> · Salario: <strong>$65,400.00</strong></div></div>
        <div class="dt-row"><span class="dt-lbl">3. Cuando la IA responde</span><div>Veil restaura <strong>María González</strong> automáticamente en tu pantalla (y con <em>Modo Zoom</em> lo mantiene oculto incluso en tu monitor).</div></div>
      </div>
      <div class="modal-foot">
        <button class="btn-ghost press" id="obSkip">Saltar tutorial</button>
        <button class="btn-accent press" id="obNext1">Siguiente: Elegir profesión →</button>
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
      <h2>Paso 2 — ¿Cuál es tu profesión o área?</h2>
      <p class="sub">Ajusta las reglas automáticas de cumplimiento (preserva montos en $ para CPAs, citas legales para abogados y códigos médicos para doctores).</p>
      <div class="prof-grid">
        ${allProfs
          .map(
            (p: Profile) => `
          <button class="prof-card press ${p.id === engine.profile.id ? "selected" : ""}" data-ob-prof="${esc(p.id)}">
            <strong>${esc(lang === "es" ? p.name_es : p.name_en)}</strong>
            <span>${esc(lang === "es" ? p.description_es : p.description_en)}</span>
          </button>`,
          )
          .join("")}
      </div>
      <div class="modal-foot">
        <button class="btn-ghost press" id="obBack0">← Atrás</button>
        <button class="btn-accent press" id="obNext2">Siguiente: Conectar IA →</button>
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
      <h2>Paso 3 — Empieza ahora mismo</h2>
      <p class="sub">Puedes usar Veil de 3 maneras: con tu llave de <strong>Claude / OpenAI / Gemini</strong>, con tu IA local (<strong>OmniRoute / Ollama / Servidor de Firma</strong>), o con el <strong>Puente CoCounsel / Web</strong> usando tu suscripción actual de ChatGPT, Claude.ai o Thomson Reuters.</p>
      <div class="banner-info" style="margin-bottom:14px">
        <strong>Sin API key todavía:</strong> Empieza ahora mismo en <strong>Modo Prueba Local</strong> (0 bytes enviados) para comprobar que tus datos se ocultan y restauran, o conecta tu IA en 30 segundos.
      </div>
      <div class="modal-foot">
        <button class="btn-ghost press" id="obBack1">← Atrás</button>
        <div style="display:flex;gap:8px">
          <button class="btn-ghost press" id="obConnect">Conectar IA</button>
          <button class="btn-accent press" id="obDone">Ir al Chat →</button>
        </div>
      </div>`;
    document.getElementById("obBack1")!.onclick = () => {
      onboardingStep = 1;
      renderOnboarding();
    };
    document.getElementById("obConnect")!.onclick = () => {
      closeOnboarding();
      openDrawer("settings");
    };
    document.getElementById("obDone")!.onclick = closeOnboarding;
  }
}

function renderProvidersSelect() {
  const sel = document.getElementById("providerSelect") as HTMLSelectElement;
  if (!providers.some((p) => p.id === selectedProviderId)) selectedProviderId = "demo";
  sel.innerHTML = providers
    .map((p) => `<option value="${esc(p.id)}" ${p.id === selectedProviderId ? "selected" : ""}>${p.configured || p.running ? "● " : "○ "}${esc(p.name)}</option>`)
    .join("");
  const p = providers.find((x) => x.id === selectedProviderId);
  const hint = document.getElementById("composerModelHint")!;
  if (selectedProviderId === "demo") {
    hint.textContent = lang === "es" ? "Modo Prueba Offline (0 bytes)" : "Offline Demo (0 bytes)";
  } else if (p && !p.configured && !p.running && p.requiresKey) {
    hint.innerHTML = `<a href="#" id="lnkCfgKey" style="color:var(--accent);font-weight:600">Conectar ${esc(p.id)}</a>`;
    document.getElementById("lnkCfgKey")!.onclick = (e) => {
      e.preventDefault();
      openDrawer("settings");
    };
  } else {
    hint.textContent = p?.defaultModel || "";
  }
}

function renderAll() {
  const totals = audit.totalsByCategory();
  const totalProtected = Object.values(totals).reduce((a, b) => a + b, 0);

  // Header profile dropdown
  const hp = document.getElementById("headerProfileSelect") as HTMLSelectElement;
  hp.innerHTML = Object.values(PROFILES)
    .map((p) => `<option value="${esc(p.id)}" ${p.id === engine.profile.id ? "selected" : ""}>${esc(lang === "es" ? p.name_es : p.name_en)}</option>`)
    .join("");

  renderProvidersSelect();
  document.getElementById("sideProtectedCount")!.textContent = String(totalProtected);
  document.getElementById("sideDocCount")!.textContent = String(documents.length);
  document.getElementById("headerShieldText")!.textContent = totalProtected
    ? `${totalProtected} protegidos · 0 fugas`
    : "0 fugas · Local";

  // Sidebar file list
  const sfl = document.getElementById("sideFileList")!;
  if (!documents.length) {
    sfl.innerHTML = `<div style="font-size:12px;color:var(--muted);padding:4px 8px">${lang === "es" ? "Aún sin archivos" : "No files yet"}</div>`;
  } else {
    sfl.innerHTML = documents
      .map((d, i) => {
        const n = Object.values(d.audit.category_counts).reduce((a, b) => a + b, 0);
        return `
          <div class="file-mini press" data-inspect-idx="${i}">
            <div style="min-width:0">
              <div class="file-mini-name" title="${esc(d.filename)}">${esc(d.filename)}</div>
              <div class="file-mini-meta">${esc(d.file_type.toUpperCase())} · ${n} protegidos</div>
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
      `<button class="att-chip press" data-chip-doc="${i}"><span>${esc(d.filename)}</span><span style="opacity:.75">· ${n} ✓</span></button>`,
    );
  });
  engine.customTerms.forEach((c) => {
    const label = screenShare ? "Término oculto" : c.term;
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

  document.getElementById("composerDisclaimer")!.textContent = lang === "es" ? engine.profile.disclaimer_es : engine.profile.disclaimer_en;
  renderChatStage();
  if (activeDrawer) renderActiveDrawer();
}

function renderChatStage() {
  const inner = document.getElementById("chatInner")!;
  const prompts = lang === "es" ? engine.profile.quick_prompts_es : engine.profile.quick_prompts_en;
  const titles =
    lang === "es"
      ? ["Resumir y hallazgos clave", "Detectar errores o duplicados", "Análisis profesional completo"]
      : ["Summarize key findings", "Spot errors or duplicates", "Full professional analysis"];

  if (!chat.length) {
    inner.innerHTML = `
      <div class="welcome">
        <div class="welcome-badge"><span class="pulse-dot"></span><span>${esc(t("welcomeBadge"))}</span></div>
        <h1>${esc(t("welcomeTitle"))}</h1>
        <p>${esc(t("welcomeSub"))}</p>
        <div class="welcome-drop press" id="welcomeDropBtn">
          <div class="welcome-drop-left">
            <div class="wd-icon">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            </div>
            <div><strong>${esc(t("dropCtaTitle"))}</strong><span>${esc(t("dropCtaSub"))}</span></div>
          </div>
          <span class="btn-accent" style="padding:7px 12px;font-size:12px">Subir</span>
        </div>
        <div class="starter-grid">
          ${prompts
            .map(
              (p, idx) => `
            <button class="starter-card press" data-quick-idx="${idx}">
              <strong>${esc(titles[idx] || "Acción rápida")}</strong>
              <span>${esc(p)}</span>
            </button>`,
            )
            .join("")}
        </div>
      </div>`;
    document.getElementById("welcomeDropBtn")!.onclick = () => document.getElementById("fileInput")!.click();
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
            <div class="msg-sent-sub">Enviado a la IA como: <code>${esc(m.content_tokens.slice(0, 110))}${m.content_tokens.length > 110 ? "…" : ""}</code></div>
          </div>`;
      }
      return `
        <div class="msg-row">
          <div class="msg-ai-wrap">
            <div class="ai-avatar">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
            </div>
            <div class="msg-ai-card">
              ${renderMarkdown(text)}
              <div class="msg-actions">
                <span>Guard: 0 fugas · ${esc(m.provider)}/${esc(m.model)} · ${m.tokens_in_prompt} protegidos</span>
                <div class="msg-action-btns">
                  <button class="chip-action press" data-copy-msg="${idx}">Copiar</button>
                  <button class="chip-action press" data-docx-msg="${idx}">Word (.docx)</button>
                  <button class="chip-action press" data-proof-msg="${idx}">Ver seudónimos</button>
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
      navigator.clipboard.writeText(txt).then(() => showToast("Copiado limpio — listo para Word o Email"));
    };
  });
  inner.querySelectorAll<HTMLElement>("[data-docx-msg]").forEach((b) => {
    b.onclick = async () => {
      const idx = Number(b.dataset.docxMsg);
      const m = chat[idx];
      const txt = screenShare ? m.content_tokens : m.content_real;
      const blob = await buildWordDocxBlob(`Análisis Veil Shield (${engine.profile.name_es})`, txt);
      downloadBlob(blob, `veil_analisis_${sessionId}_${idx}.docx`);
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
  else if (activeDrawer === "legal") renderLegalDrawer();
}

function renderHowDrawer() {
  const el = document.getElementById("drawerHowBody")!;
  el.innerHTML = `
    <div class="banner-ok">
      <strong>Arquitectura Zero-Knowledge de Veil by Mikel Media:</strong> Todo el escaneo de Excel, Word, PDF, OCR y seudonimización ocurre <strong>dentro de la memoria RAM de tu navegador</strong>. Tus archivos originales jamás se suben a los servidores de Mikel Media ni a los de la IA.
    </div>

    <div class="flow-wrap">
      <svg class="flow-svg" viewBox="0 0 880 540" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Diagrama de flujo de privacidad local de Veil by Mikel Media">
        <defs>
          <marker id="arrAccent" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--accent)" />
          </marker>
          <marker id="arrBlue" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--blue-ink)" />
          </marker>
        </defs>

        <!-- ZONE 1: LOCAL DEVICE -->
        <rect x="14" y="14" width="852" height="236" rx="18" fill="var(--accent-soft)" stroke="var(--accent-border)" stroke-width="1.5" />
        <text x="34" y="42" fill="var(--accent-ink)" font-size="13" font-weight="700" font-family="-apple-system,sans-serif">ZONA 100% LOCAL — TU COMPUTADORA O MÓVIL (NADA SALE SIN PROTECCIÓN)</text>

        <!-- Step 1 -->
        <rect x="34" y="60" width="184" height="106" rx="12" fill="var(--surface-solid)" stroke="var(--border-strong)" />
        <text x="48" y="84" fill="var(--accent)" font-size="11" font-weight="700" font-family="-apple-system,sans-serif">PASO 1 · INGESTA LOCAL</text>
        <text x="48" y="106" fill="var(--ink)" font-size="13" font-weight="700" font-family="-apple-system,sans-serif">Tus Archivos</text>
        <text x="48" y="125" fill="var(--muted)" font-size="11" font-family="-apple-system,sans-serif">Excel, Word, PDF, Fotos</text>
        <text x="48" y="141" fill="var(--muted)" font-size="11" font-family="-apple-system,sans-serif">QuickBooks / OFX / CSV</text>

        <line x1="218" y1="113" x2="246" y2="113" stroke="var(--accent)" stroke-width="2" marker-end="url(#arrAccent)" />

        <!-- Step 2 -->
        <rect x="250" y="60" width="190" height="106" rx="12" fill="var(--surface-solid)" stroke="var(--border-strong)" />
        <text x="264" y="84" fill="var(--accent)" font-size="11" font-weight="700" font-family="-apple-system,sans-serif">PASO 2 · OCR + HIGIENE</text>
        <text x="264" y="106" fill="var(--ink)" font-size="13" font-weight="700" font-family="-apple-system,sans-serif">Lectura y Metadatos</text>
        <text x="264" y="125" fill="var(--muted)" font-size="11" font-family="-apple-system,sans-serif">OCR offline (Tesseract)</text>
        <text x="264" y="141" fill="var(--muted)" font-size="11" font-family="-apple-system,sans-serif">Limpia autor (Regla 4.4 PR)</text>

        <line x1="440" y1="113" x2="468" y2="113" stroke="var(--accent)" stroke-width="2" marker-end="url(#arrAccent)" />

        <!-- Step 3 -->
        <rect x="472" y="60" width="186" height="106" rx="12" fill="var(--surface-solid)" stroke="var(--border-strong)" />
        <text x="486" y="84" fill="var(--accent)" font-size="11" font-weight="700" font-family="-apple-system,sans-serif">PASO 3 · MOTOR VEIL</text>
        <text x="486" y="106" fill="var(--ink)" font-size="13" font-weight="700" font-family="-apple-system,sans-serif">Seudonimización</text>
        <text x="486" y="125" fill="var(--muted)" font-size="11" font-family="-apple-system,sans-serif">Nombres, SSN, EIN, MRN</text>
        <text x="486" y="141" fill="var(--muted)" font-size="11" font-family="-apple-system,sans-serif">Bóveda cifrada en RAM</text>

        <line x1="658" y1="113" x2="686" y2="113" stroke="var(--accent)" stroke-width="2" marker-end="url(#arrAccent)" />

        <!-- Step 4 -->
        <rect x="690" y="60" width="156" height="106" rx="12" fill="var(--surface-solid)" stroke="var(--accent)" stroke-width="1.6" />
        <text x="704" y="84" fill="var(--accent)" font-size="11" font-weight="700" font-family="-apple-system,sans-serif">PASO 4 · GUARD</text>
        <text x="704" y="106" fill="var(--ink)" font-size="13" font-weight="700" font-family="-apple-system,sans-serif">Fail-Closed</text>
        <text x="704" y="125" fill="var(--muted)" font-size="11" font-family="-apple-system,sans-serif">Escáner independiente</text>
        <text x="704" y="141" fill="var(--accent-ink)" font-size="11" font-weight="700" font-family="-apple-system,sans-serif">Verifica 0 fugas ✓</text>

        <!-- Example strip inside local zone -->
        <rect x="34" y="182" width="812" height="50" rx="10" fill="var(--surface-solid)" stroke="var(--border)" />
        <text x="50" y="203" fill="var(--muted)" font-size="11" font-weight="600" font-family="-apple-system,sans-serif">EJEMPLO DE TRANSFORMACIÓN LOCAL (MONTOS EN $ Y CITAS LEGALES QUEDAN INTACTOS):</text>
        <text x="50" y="222" fill="var(--ink)" font-size="12" font-family="ui-monospace,monospace">María González · 584-22-9183 · $65,400  →  First_Ab12 Last_Ab12 · SSN_ab12 · $65,400</text>

        <!-- PRIVACY BOUNDARY -->
        <line x1="20" y1="274" x2="860" y2="274" stroke="var(--accent)" stroke-width="1.6" stroke-dasharray="6 6" />
        <rect x="240" y="260" width="400" height="28" rx="14" fill="var(--surface-solid)" stroke="var(--accent)" />
        <text x="440" y="278" text-anchor="middle" fill="var(--accent-ink)" font-size="11.5" font-weight="700" font-family="-apple-system,sans-serif">FRONTERA DE PRIVACIDAD · SALEN SOLO SEUDÓNIMOS</text>

        <!-- Arrow Down to External AI -->
        <line x1="768" y1="166" x2="768" y2="306" stroke="var(--accent)" stroke-width="2" marker-end="url(#arrAccent)" />
        <text x="756" y="297" text-anchor="end" fill="var(--accent-ink)" font-size="10.5" font-weight="600" font-family="-apple-system,sans-serif">Solo códigos + montos</text>

        <!-- ZONE 2: AI / EXTERNAL -->
        <rect x="460" y="312" width="406" height="112" rx="16" fill="var(--blue-soft)" stroke="var(--blue-border)" stroke-width="1.5" />
        <text x="480" y="338" fill="var(--blue-ink)" font-size="12" font-weight="700" font-family="-apple-system,sans-serif">PASO 5 · TU IA ELEGIDA (NUNCA VE DATOS REALES)</text>
        <text x="480" y="362" fill="var(--ink)" font-size="13" font-weight="700" font-family="-apple-system,sans-serif">Claude · OpenAI · Gemini · OmniRoute · Ollama</text>
        <text x="480" y="382" fill="var(--ink-2)" font-size="11.5" font-family="-apple-system,sans-serif">Servidor de Compañía · Puente Thomson Reuters CoCounsel</text>
        <text x="480" y="404" fill="var(--muted)" font-size="11" font-family="-apple-system,sans-serif">Analiza números, leyes y patrones usando solo seudónimos.</text>

        <!-- Arrow Left back to Local Rehydration -->
        <line x1="460" y1="368" x2="404" y2="368" stroke="var(--blue-ink)" stroke-width="2" marker-end="url(#arrBlue)" />
        <text x="432" y="358" text-anchor="middle" fill="var(--blue-ink)" font-size="10" font-weight="600" font-family="-apple-system,sans-serif">Respuesta</text>

        <!-- ZONE 3: LOCAL REHYDRATION & AUDIT -->
        <rect x="14" y="312" width="386" height="210" rx="16" fill="var(--surface-solid)" stroke="var(--accent)" stroke-width="1.5" />
        <text x="34" y="338" fill="var(--accent-ink)" font-size="12" font-weight="700" font-family="-apple-system,sans-serif">PASO 6 · REGRESO 100% LOCAL EN TU PANTALLA</text>
        <rect x="34" y="352" width="346" height="68" rx="10" fill="var(--accent-soft)" stroke="var(--accent-border)" />
        <text x="48" y="375" fill="var(--ink)" font-size="13" font-weight="700" font-family="-apple-system,sans-serif">Rehidratación Automática (+ Modo Zoom)</text>
        <text x="48" y="395" fill="var(--accent-ink)" font-size="11.5" font-family="-apple-system,sans-serif">Restaura nombres y casos reales solo en tu pantalla.</text>
        <text x="48" y="410" fill="var(--accent-ink)" font-size="11" font-family="-apple-system,sans-serif">Exportable en 1 clic a Word (.docx) o copia limpia.</text>

        <rect x="34" y="434" width="346" height="70" rx="10" fill="var(--code-surface)" stroke="var(--border)" />
        <text x="48" y="457" fill="var(--ink)" font-size="13" font-weight="700" font-family="-apple-system,sans-serif">Certificado de Auditoría Zero-PII</text>
        <text x="48" y="476" fill="var(--muted)" font-size="11.5" font-family="-apple-system,sans-serif">HTML imprimible a PDF + JSON con hash SHA-256,</text>
        <text x="48" y="492" fill="var(--muted)" font-size="11.5" font-family="-apple-system,sans-serif">conteos por categoría y prueba Guard: 0 fugas.</text>

        <!-- Footer Attribution -->
        <rect x="460" y="444" width="406" height="78" rx="14" fill="var(--surface-solid)" stroke="var(--border)" />
        <text x="480" y="470" fill="var(--ink)" font-size="12.5" font-weight="700" font-family="-apple-system,sans-serif">Veil by Mikel Media · veil.mikel.media</text>
        <text x="480" y="490" fill="var(--muted)" font-size="11.5" font-family="-apple-system,sans-serif">Alineado con Reglas de Conducta Profesional PR (1.6, 1.19, 4.4),</text>
        <text x="480" y="506" fill="var(--muted)" font-size="11.5" font-family="-apple-system,sans-serif">IRS Pub 4557, IRC § 7216, HIPAA Safe Harbor, FINRA y SOC 2.</text>
      </svg>
    </div>

    <div class="flow-legend">
      <div class="legal-sec">
        <h3>Lo que NUNCA sale de tu dispositivo</h3>
        <ul>
          <li>Tus archivos originales (Excel, Word, PDF, escaneos, fotos).</li>
          <li>Nombres reales, SSN/ITIN/EIN, cuentas bancarias, direcciones, expedientes judiciales, escrituras y récords médicos (MRN).</li>
          <li>Metadatos ocultos de autor o empresa de tus documentos.</li>
          <li>La bóveda de correspondencia (solo vive en tu memoria RAM y desaparece al cerrar o iniciar un nuevo chat).</li>
        </ul>
      </div>
      <div class="legal-sec">
        <h3>Lo que SÍ ve la IA para poder analizar</h3>
        <ul>
          <li>Seudónimos consistentes (<code>First_Ab12</code>, <code>SSN_ab12</code>, <code>CASE_ab12</code>) para relacionar filas y personas.</li>
          <li>Montos monetarios (<code>$65,400.00</code>), balances y años fiscales intactos para que cuadre números exactos.</li>
          <li>Citas legales (<code>Regla 1.19</code>, <code>31 L.P.R.A.</code>) y códigos médicos (<code>ICD-10</code> / <code>CPT</code>).</li>
          <li>Si usas <strong>Ollama</strong> o <strong>Modo Prueba Local</strong>, ni siquiera esos seudónimos salen de tu computadora.</li>
        </ul>
      </div>
    </div>

    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn-accent press" id="btnHowToTutorial">Ver tutorial interactivo (3 pasos)</button>
      <button class="btn-ghost press" id="btnHowToLegal">Leer Términos y Política de Privacidad</button>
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
    <div class="banner-info">
      <strong>Veil by Mikel Media (veil.mikel.media)</strong> · Última actualización: 2026.<br>
      Al utilizar esta aplicación aceptas los siguientes Términos de Uso y Política de Privacidad.
    </div>

    <div class="legal-sec">
      <h3>1. Política de Privacidad — Arquitectura Zero-Knowledge</h3>
      <ul>
        <li><strong>Procesamiento 100% en tu dispositivo:</strong> Todo archivo que cargues (Excel, Word, PDF, imágenes, CSV, QuickBooks) es leído, sometido a OCR y seudonimizado exclusivamente en la memoria RAM de tu navegador. <strong>Mikel Media nunca recibe, almacena ni tiene acceso a tus archivos originales ni a los datos de tus clientes.</strong></li>
        <li><strong>Almacenamiento local opcional:</strong> Tus preferencias (tema Light/Dark/Auto, tutorial visto) y cualquier API key o URL de servidor que decidas guardar se almacenan únicamente en el <code>localStorage</code> de tu propio navegador. Puedes borrarlo por completo en cualquier momento con el botón de abajo.</li>
        <li><strong>Relay CORS sin estado (<code>/api/llm</code>):</strong> Cuando conectas ciertos proveedores en la nube (como OpenAI o un servidor corporativo sin cabeceras CORS), el navegador puede utilizar un puente técnico sin estado alojado en Vercel que reenvía <em>exclusivamente el texto ya seudonimizado y verificado por Guard</em> hacia el proveedor que tú elegiste. Dicho puente no guarda registros (<em>zero-logging</em>), no almacena llaves y no retiene contenido.</li>
        <li><strong>Certificado de Auditoría Zero-PII:</strong> Los reportes HTML y JSON generados por Veil contienen únicamente hashes criptográficos SHA-256 y conteos agregados por categoría — nunca datos reales.</li>
      </ul>
    </div>

    <div class="legal-sec">
      <h3>2. Términos y Condiciones de Uso</h3>
      <ul>
        <li><strong>Herramienta técnica de apoyo ("Tal cual" / As-Is):</strong> Veil by Mikel Media se provee como una capa técnica de defensa en profundidad para reducir el riesgo de exposición de datos sensibles. Ningún algoritmo automático garantiza detección del 100% en texto libre no estructurado; por ello Veil te ofrece la vista <strong>"Qué ve la IA"</strong> y el botón <strong>"Ocultar nombre/selección"</strong> para verificación previa.</li>
        <li><strong>Responsabilidad profesional indelegable:</strong> Esta aplicación <strong>no constituye asesoramiento legal, notarial, contable, contributivo ni médico</strong>. Todo profesional es exclusivamente responsable de revisar, validar y aprobar tanto el contenido redactado como cualquier salida generada por inteligencia artificial antes de entregarla a clientes, agencias o tribunales (incluyendo la <strong>Regla 1.19 Com. [7] y Regla 3.3 de las Reglas de Conducta Profesional de Puerto Rico</strong>, <strong>IRS Pub 4557 / IRC § 7216</strong> y <strong>FINRA</strong>).</li>
        <li><strong>Cumplimiento HIPAA y proveedores externos:</strong> Cuando trabajes con información protegida de salud (PHI) bajo HIPAA u otras normativas estrictas, debes asegurarte además de contar con los acuerdos correspondientes (ej. BAA / Zero Data Retention) con tu proveedor de IA externo o utilizar un modelo 100% local (como Ollama).</li>
        <li><strong>Limitación de responsabilidad:</strong> En la máxima medida permitida por ley, Mikel Media no será responsable por daños indirectos, incidentales o consecuentes derivados del uso indebido de la herramienta, configuraciones de proveedores de terceros o falta de revisión profesional.</li>
        <li><strong>Propiedad intelectual y licencia:</strong> La marca, diseño e interfaz de <strong>Veil by Mikel Media</strong> pertenecen a Mikel Media. El motor base abierto de seudonimización mantiene su atribución bajo licencia <strong>Apache-2.0</strong>.</li>
      </ul>
    </div>

    <div class="legal-sec">
      <h3>3. Control Total sobre tus Datos Locales</h3>
      <p>Si compartes computadora o deseas limpiar cualquier API key y preferencia guardada en este navegador:</p>
      <button class="btn-ghost press" style="color:var(--danger);border-color:rgba(220,38,38,0.35);margin-top:4px" id="btnWipeLocalData">Borrar todos los datos y llaves de este navegador</button>
    </div>`;

  document.getElementById("btnWipeLocalData")!.onclick = () => {
    localStorage.clear();
    providers = getProvidersSnapshot();
    selectedProviderId = "demo";
    resetSession();
    closeDrawers();
    showToast("Todos los datos locales y llaves fueron borrados de este navegador");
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
      <strong style="display:block;margin-bottom:8px">Perfil de Cumplimiento Activo</strong>
      <div class="prof-grid">
        ${Object.values(PROFILES)
          .map(
            (p) => `
          <button class="prof-card press ${p.id === engine.profile.id ? "selected" : ""}" data-sh-prof="${esc(p.id)}">
            <strong>${esc(lang === "es" ? p.name_es : p.name_en)}</strong>
            <span>${esc(lang === "es" ? p.description_es : p.description_en)}</span>
          </button>`,
          )
          .join("")}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:10px">
        ${engine.profile.frameworks.map((f) => `<span class="side-pill" style="background:var(--blue-soft);color:var(--blue-ink)">${esc(f)}</span>`).join("")}
      </div>
    </div>

    <div>
      <strong style="display:block;margin-bottom:6px">Ocultar un nombre o dato específico</strong>
      <p style="margin:0 0 8px;font-size:12px;color:var(--muted)">Detecta mayúsculas, minúsculas, con/sin acentos y nombre/apellido por separado en todos tus archivos.</p>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <input id="drawerTermInput" style="flex:1;min-width:170px;padding:8px 10px;border:1px solid var(--border);border-radius:9px;background:var(--code-surface)" placeholder="Ej. Mikel Martínez..." />
        <select id="drawerTermKind" style="padding:8px;border:1px solid var(--border);border-radius:9px;background:var(--surface-solid)">
          <option value="name">Persona / Nombre</option>
          <option value="company">Empresa</option>
          <option value="case_number">Caso / Expediente</option>
          <option value="address">Dirección</option>
          <option value="secret">Otro</option>
        </select>
        <button class="btn-accent press" id="btnDrawerAddTerm">Ocultar</button>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px">
        ${
          engine.customTerms.length
            ? engine.customTerms
                .map(
                  (c, idx) =>
                    `<span class="term-chip">${esc(screenShare ? "[Oculto]" : c.term)} → <code>${esc(c.token)}</code> (${c.matches}) <button data-rm-term="${idx}">×</button></span>`,
                )
                .join("")
            : '<span style="font-size:12px;color:var(--muted)">Sin términos manuales añadidos todavía.</span>'
        }
      </div>
    </div>

    <div>
      <strong style="display:block;margin-bottom:8px">Qué se está protegiendo y bajo qué normativa</strong>
      ${
        rows.length
          ? `<table class="clean-table"><thead><tr><th>Categoría</th><th>Cant.</th><th>Normativa</th></tr></thead><tbody>${rows
              .map(
                (r) =>
                  `<tr><td><strong>${esc(r.label)}</strong></td><td><span class="side-pill ok">${r.count}</span></td><td style="font-size:11.5px;color:var(--muted)">${esc(r.law)}</td></tr>`,
              )
              .join("")}</tbody></table>`
          : '<div style="font-size:12.5px;color:var(--muted)">Sube un archivo en el chat para ver el desglose exacto de entidades protegidas.</div>'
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
    el.innerHTML = `<div class="banner-info">Sube un archivo Excel, Word, PDF o foto en el chat para comparar aquí tu documento original contra la versión protegida que ve la IA.</div>`;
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
    ? `<div class="banner-ok"><strong>Metadatos eliminados (Regla 4.4 PR):</strong> ${esc(doc.audit.metadata_stripped.join(", "))}</div>`
    : "";
  const orig = screenShare ? "[Oculto en pantalla porque Modo Zoom está ACTIVO]" : doc.original_preview;

  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <div style="display:flex;gap:6px;flex-wrap:wrap">${pills}</div>
      <button class="btn-accent press" style="padding:7px 12px;font-size:12px" id="btnInspDl">Descargar copia segura</button>
    </div>
    ${warns}${meta}
    <div class="split-grid">
      <div class="code-card">
        <div class="code-card-head" style="background:var(--accent-soft);color:var(--accent-ink)">
          <span>EXACTAMENTE lo que ve la IA</span><span>Guard: 0 fugas</span>
        </div>
        <pre>${highlightTokens(esc(doc.redacted_text || "(Sin texto)"))}</pre>
      </div>
      <div class="code-card">
        <div class="code-card-head" style="background:var(--code-surface)">
          <span>Tu archivo local (nunca sale)</span>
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
    if (sel.length < 2) return showToast("Sombrea primero un nombre o dato en el panel derecho");
    handleAddCustomTerm(sel, "name");
  };
}

function renderBridgeDrawer() {
  const el = document.getElementById("drawerBridgeBody")!;
  const allRedacted = documents.map((d) => `--- ${d.filename} ---\n${d.redacted_text}`).join("\n\n");
  const dlBtns = documents
    .map((d, i) => `<button class="chip-action press" data-br-dl="${i}">⬇ ${esc(d.filename)} (seguro)</button>`)
    .join("");
  const restoredText = bridgeResult ? (screenShare ? bridgeResult.text_tokens : bridgeResult.text_real) : "";

  el.innerHTML = `
    <div class="banner-info">
      <strong>¿Usas Thomson Reuters CoCounsel, Westlaw, Lexis+ AI, Harvey, UltraTax o ChatGPT web?</strong><br>
      Usa este puente en 3 pasos para trabajar con tu suscripción actual <strong>sin revelar jamás la identidad ni datos sensibles de tu cliente</strong>.
    </div>
    <div class="prof-card">
      <strong>Paso 1 — Lleva la versión protegida a Thomson Reuters / plataforma externa</strong>
      <span>Copia el texto seudonimizado o descarga tu copia limpia (.docx / .xlsx sin metadatos) y súbela a CoCounsel, Westlaw o ChatGPT/Claude web.</span>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
        <button class="btn-accent press" style="padding:7px 12px;font-size:12px" id="btnBrCopyAll" ${allRedacted ? "" : "disabled"}>Copiar texto protegido</button>
        ${dlBtns}
      </div>
    </div>
    <div class="prof-card">
      <strong>Paso 2 — Pega aquí la respuesta externa con seudónimos</strong>
      <textarea id="bridgeInput" rows="5" style="width:100%;margin-top:8px;padding:9px;border:1px solid var(--border);border-radius:9px;background:var(--code-surface);font-size:12.5px" placeholder="Pega aquí el análisis generado por Thomson Reuters CoCounsel, Westlaw, ChatGPT o Claude...">${esc(bridgeInputVal)}</textarea>
      <div style="display:flex;gap:8px;margin-top:8px">
        <button class="btn-primary press" id="btnBrRestore">Restaurar nombres reales localmente</button>
        <button class="btn-ghost press" id="btnBrClear">Limpiar</button>
      </div>
    </div>
    ${
      bridgeResult
        ? `<div class="prof-card" style="border-color:var(--accent);background:var(--surface)">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>Paso 3 — Restaurado en tu navegador (${bridgeResult.tokens_rehydrated} datos)</strong>
              <div style="display:flex;gap:6px">
                <button class="chip-action press" id="btnBrCopyOut">Copiar limpio</button>
                <button class="chip-action press" id="btnBrDocx">Exportar Word (.docx)</button>
              </div>
            </div>
            <div style="margin-top:8px;padding:10px;border-radius:9px;background:var(--code-surface);border:1px solid var(--border);max-height:260px;overflow:auto">${renderMarkdown(restoredText)}</div>
          </div>`
        : ""
    }`;

  document.getElementById("btnBrCopyAll")!.onclick = () => {
    navigator.clipboard.writeText(allRedacted).then(() => showToast("Texto protegido copiado — listo para pegar en CoCounsel / Claude / ChatGPT"));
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
    if (!raw) return showToast("Pega primero la respuesta externa con seudónimos");
    bridgeInputVal = raw;
    const reh = engine.rehydrate(raw);
    bridgeResult = { text_real: reh.text, text_tokens: raw, tokens_rehydrated: reh.count };
    renderBridgeDrawer();
    showToast(`${reh.count} seudónimo(s) restaurado(s) localmente`);
  };
  document.getElementById("btnBrClear")!.onclick = () => {
    bridgeInputVal = "";
    bridgeResult = null;
    renderBridgeDrawer();
  };
  const copyOut = document.getElementById("btnBrCopyOut");
  if (copyOut) copyOut.onclick = () => navigator.clipboard.writeText(restoredText).then(() => showToast("Copiado limpio"));
  const docxOut = document.getElementById("btnBrDocx");
  if (docxOut) {
    docxOut.onclick = async () => {
      const blob = await buildWordDocxBlob("Documento Restaurado Localmente (Veil Shield)", restoredText);
      downloadBlob(blob, `veil_restaurado_${sessionId}.docx`);
    };
  }
}

function renderAuditDrawer() {
  const a = audit.toObject();
  const el = document.getElementById("drawerAuditBody")!;
  el.innerHTML = `
    <div class="banner-ok">
      <strong>Evidencia Zero-PII:</strong> Registra hashes SHA-256, conteos por categoría, metadatos eliminados y verificación <code>Guard: 0 fugas</code> — <strong>jamás guarda datos reales</strong>.
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
      <div class="prof-card"><span>Documentos protegidos</span><strong style="font-size:18px">${a.documents_processed}</strong></div>
      <div class="prof-card"><span>Fugas / Leaks</span><strong style="font-size:18px;color:var(--accent)">${a.total_unrepaired_leaks}</strong></div>
    </div>
    <div class="prof-card">
      <strong>Certificado Imprimible (HTML / Guardar como PDF)</strong>
      <span>Ideal para archivar en el expediente del cliente o presentar en auditorías (Regla 1.19 PR, IRS Pub 4557, HIPAA, FINRA, SOC 2).</span>
      <div style="margin-top:8px"><button class="btn-accent press" id="btnAudHtml">Abrir Certificado HTML / PDF</button></div>
    </div>
    <div class="prof-card">
      <strong>Auditoría Técnica (JSON)</strong>
      <span>Formato estructurado para equipos de IT, SIEM o sistemas corporativos de SOC 2 / ISO 27001.</span>
      <div style="margin-top:8px"><button class="btn-primary press" id="btnAudJson">Descargar JSON</button></div>
    </div>`;
  document.getElementById("btnAudHtml")!.onclick = () => openBlobNewTab(audit.toHtml());
  document.getElementById("btnAudJson")!.onclick = () =>
    downloadBlob(new Blob([audit.toJson()], { type: "application/json;charset=utf-8" }), `veil_audit_${sessionId}.json`);
}

function renderSettingsDrawer() {
  const el = document.getElementById("drawerSettingsBody")!;
  const byId = Object.fromEntries(providers.map((p) => [p.id, p]));
  const localIds = ["omniroute", "ollama", "lmstudio"];
  const cloudIds = ["anthropic", "openai", "gemini"];
  const tips: Record<string, string> = {
    omniroute: "Router local OpenAI-compatible (puerto por defecto 20128)",
    ollama: "IA 100% offline en tu Mac/PC (puerto 11434; inicia con OLLAMA_ORIGINS=* para acceso web)",
    lmstudio: "LM Studio / vLLM / llama.cpp local (puerto 1234 con CORS habilitado)",
    anthropic: "console.anthropic.com → API Keys (Claude)",
    openai: "platform.openai.com → API Keys (GPT-4.1 / GPT-4o)",
    gemini: "aistudio.google.com → Get API Key (Gemini)",
  };

  const renderLocal = (pid: string) => {
    const p = byId[pid];
    return `
      <div class="prof-card" style="gap:7px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>${esc(p.name)}</strong>
          <span class="side-pill ${p.running ? "ok" : ""}">${p.running ? `Conectado (${p.models.length})` : "Local"}</span>
        </div>
        <span>${esc(tips[pid])}</span>
        <div class="key-input-row">
          <input id="url-${pid}" value="${esc(p.baseUrl)}" placeholder="http://127.0.0.1:..." />
          <input id="mdl-${pid}" value="${esc(p.defaultModel)}" placeholder="modelo" style="max-width:140px" />
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${pid !== "ollama" ? `<input type="password" id="key-${pid}" placeholder="API Key (opcional)" style="flex:1;min-width:130px;padding:6px 9px;border:1px solid var(--border);border-radius:8px;font-size:12px;background:var(--code-surface)" />` : ""}
          <button class="btn-ghost press" style="padding:6px 10px;font-size:12px" data-test-p="${pid}">Probar</button>
          <button class="btn-primary press" style="padding:6px 11px;font-size:12px" data-save-p="${pid}">Guardar</button>
        </div>
      </div>`;
  };

  const comp = byId.company;
  el.innerHTML = `
    <div class="banner-info">
      <strong>Tus llaves viven solo en tu navegador (localStorage):</strong> nunca se guardan en ninguna base de datos. Además, si usas proveedores en la nube, solo reciben <strong>seudónimos verificados por Guard</strong>.
    </div>

    <strong style="font-size:13px">1. Proveedores en la Nube (API Key propia)</strong>
    <div>
      ${cloudIds
        .map((pid) => {
          const p = byId[pid];
          return `<div class="key-row" style="display:block">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <div><strong>${esc(p.name)}</strong><div style="font-size:11.5px;color:var(--muted)">${esc(tips[pid])}</div></div>
              <span class="side-pill ${p.hasKey ? "ok" : ""}">${p.hasKey ? "Guardada ✓" : "Sin llave"}</span>
            </div>
            <div class="key-input-row">
              <input type="password" id="key-${pid}" placeholder="Pega tu API key aquí..." />
              <button class="btn-primary press" style="padding:7px 12px;font-size:12px" data-save-key="${pid}">Guardar</button>
            </div>
          </div>`;
        })
        .join("")}
    </div>

    <strong style="font-size:13px;margin-top:4px">2. Servidor Privado de tu Compañía / Bufete (VPC / Azure / Bedrock / LiteLLM)</strong>
    <div class="prof-card" style="gap:7px">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong>${esc(comp.name)}</strong>
        <span class="side-pill ${comp.configured ? "ok" : ""}">${comp.configured ? "Configurado ✓" : "Sin configurar"}</span>
      </div>
      <span>Conecta cualquier endpoint HTTPS OpenAI-compatible de tu empresa.</span>
      <div class="key-input-row">
        <input id="url-company" value="${esc(comp.baseUrl)}" placeholder="https://ai.tu-bufete.com/v1" />
        <input id="mdl-company" value="${esc(comp.defaultModel)}" placeholder="modelo" style="max-width:145px" />
      </div>
      <div class="key-input-row">
        <input type="password" id="key-company" placeholder="Token / API Key corporativa" />
        <input id="hdr-company" value="${esc(comp.authHeader)}" placeholder="Authorization o api-key" style="max-width:155px" />
      </div>
      <div style="display:flex;gap:6px">
        <button class="btn-accent press" style="padding:6px 12px;font-size:12px" data-save-p="company">Guardar servidor</button>
      </div>
    </div>

    <strong style="font-size:13px;margin-top:4px">3. Routers e IA Local en tu Mac/PC (OmniRoute / Ollama / LM Studio)</strong>
    ${localIds.map(renderLocal).join("")}

    <strong style="font-size:13px;margin-top:4px">4. Thomson Reuters CoCounsel, Westlaw, Lexis+ AI y ChatGPT/Claude Web</strong>
    <div class="prof-card">
      <strong>Puente Externo (Usa tu suscripción actual sin API keys)</strong>
      <span>Copia tus archivos ya protegidos hacia Thomson Reuters CoCounsel, Westlaw, ChatGPT o Claude.ai y luego pega su respuesta para restaurar los nombres reales aquí.</span>
      <div style="margin-top:8px"><button class="btn-accent press" style="padding:7px 12px;font-size:12px" id="btnGoBridge">Abrir Puente Externo →</button></div>
    </div>`;

  el.querySelectorAll<HTMLElement>("[data-save-key]").forEach((b) => {
    b.onclick = () => {
      const pid = b.dataset.saveKey!;
      const inp = document.getElementById("key-" + pid) as HTMLInputElement;
      saveProviderConfig(pid, { apiKey: inp.value });
      inp.value = "";
      providers = getProvidersSnapshot();
      selectedProviderId = pid;
      renderAll();
      showToast(`Llave de ${pid} guardada localmente en tu navegador`);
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
      showToast(`Configuración de ${pid} guardada`);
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
      showToast(res.ok ? `✓ Conectado a ${pid} (${res.models.length} modelos)` : `No se pudo conectar a ${pid} (verifica que corra localmente con CORS)`);
    };
  });

  document.getElementById("btnGoBridge")!.onclick = () => openDrawer("bridge");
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
    ? lang === "es" ? "Modo Zoom: ON" : "Zoom Masking: ON"
    : lang === "es" ? "Modo Zoom: OFF" : "Zoom Masking: OFF";
  document.getElementById("zoomSub")!.textContent = screenShare
    ? lang === "es" ? "Ocultando datos reales en tu pantalla" : "Hiding real values on screen"
    : lang === "es" ? "Ves datos reales solo en tu PC" : "Real values shown locally";
}

function mount() {
  document.getElementById("app")!.innerHTML = buildShellHtml();
  applyTheme();
  darkMq.addEventListener("change", () => {
    if (themePref === "system") applyTheme();
  });

  // Wire static controls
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
    showToast(screenShare ? "Modo Zoom ACTIVADO: ocultando datos reales en pantalla" : "Modo Zoom DESACTIVADO");
  };
  document.getElementById("btnTutorial")!.onclick = openOnboarding;
  document.getElementById("btnLang")!.onclick = () => {
    lang = lang === "es" ? "en" : "es";
    applyLang();
    renderAll();
  };
  (document.getElementById("headerProfileSelect") as HTMLSelectElement).onchange = (e) =>
    selectProfile((e.target as HTMLSelectElement).value);
  (document.getElementById("providerSelect") as HTMLSelectElement).onchange = (e) => {
    selectedProviderId = (e.target as HTMLSelectElement).value;
    renderProvidersSelect();
  };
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

  // Prefer any already-configured provider over demo
  const firstReady = providers.find((p) => p.configured && p.id !== "demo");
  if (firstReady) selectedProviderId = firstReady.id;

  applyLang();
  renderAll();
  if (!localStorage.getItem("veil_web_onboarded_v1")) {
    openOnboarding();
  }
}

mount();
