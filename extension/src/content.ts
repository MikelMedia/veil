import { VeilEngine } from "../../web/src/core/engine";
import {
  attachFileToSite,
  detectSiteAdapter,
  findComposer,
  findSendButton,
  readComposerText,
  writeComposerText,
} from "./adapters";
import { DEFAULT_SETTINGS, ExtensionMessage, ExtensionSettings, SyncedState, VaultPair } from "./types";

const adapter = detectSiteAdapter(window.location.hostname);
let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let engine = new VeilEngine(settings.profileId);
const vaultMap = new Map<string, string>(); // token -> real
let protectedCount = 0;

// -- Inject minimal host style for inline rehydrated tokens ------------------

const HOST_STYLE_ID = "veil-mikel-media-inline-style";
function ensureHostStyle() {
  if (document.getElementById(HOST_STYLE_ID)) return;
  const st = document.createElement("style");
  st.id = HOST_STYLE_ID;
  st.textContent = `
    .veil-mm-restored {
      background: rgba(78, 191, 191, 0.16);
      border-bottom: 1.5px solid #4EBFBF;
      border-radius: 4px;
      padding: 0 3px;
      cursor: help;
      transition: background-color 150ms ease;
    }
    .veil-mm-restored:hover {
      background: rgba(125, 70, 140, 0.22);
    }
    .veil-mm-restored[data-veil-zoom="1"] {
      background: rgba(125, 70, 140, 0.18);
      border-bottom-color: #7D468C;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.92em;
    }
  `;
  (document.head || document.documentElement).appendChild(st);
}

// -- Shadow DOM Floating Mikel Media Pill ------------------------------------

let pillRoot: ShadowRoot | null = null;
let pillCountEl: HTMLElement | null = null;
let pillToastEl: HTMLElement | null = null;
let toastTimer: number | undefined;

function showPillToast(msg: string) {
  if (!pillToastEl) return;
  pillToastEl.textContent = msg;
  pillToastEl.classList.add("show");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => pillToastEl?.classList.remove("show"), 2800);
}

function updatePillUi() {
  if (!pillCountEl) return;
  pillCountEl.textContent = protectedCount > 0 ? `${protectedCount} ocultos` : "0 fugas";
}

function mountFloatingPill() {
  if (document.getElementById("veil-mikel-media-host")) return;
  const host = document.createElement("div");
  host.id = "veil-mikel-media-host";
  host.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:2147483640;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',Inter,sans-serif;";
  const shadow = host.attachShadow({ mode: "open" });
  pillRoot = shadow;

  const markUrl = chrome.runtime.getURL("mikel-mark.svg");
  shadow.innerHTML = `
    <style>
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Inter, sans-serif; }
      .wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
      .toast {
        background: #0F1C2E; color: #f8fafc; border: 1px solid rgba(78, 191, 191, 0.45);
        padding: 7px 12px; border-radius: 10px; font-size: 12px; font-weight: 600;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
        opacity: 0; transform: translateY(6px); pointer-events: none;
        transition: opacity 180ms ease, transform 180ms cubic-bezier(0.23,1,0.32,1);
      }
      .toast.show { opacity: 1; transform: translateY(0); }
      .pill {
        display: inline-flex; align-items: center; gap: 7px;
        padding: 6px 8px 6px 9px; border-radius: 999px;
        background: rgba(15, 28, 46, 0.90);
        backdrop-filter: blur(18px) saturate(170%); -webkit-backdrop-filter: blur(18px) saturate(170%);
        border: 1px solid rgba(78, 191, 191, 0.36);
        box-shadow: 0 8px 28px rgba(15, 28, 46, 0.42), inset 0 1px 0 rgba(255,255,255,0.12);
        color: #f8fafc; font-size: 12px; font-weight: 600;
      }
      .mark {
        width: 22px; height: 22px; border-radius: 7px; background: rgba(255,255,255,0.08);
        display: grid; place-items: center; padding: 3px; flex-shrink: 0;
      }
      .mark img { width: 100%; height: 100%; object-fit: contain; display: block; }
      .dot { width: 6px; height: 6px; border-radius: 50%; background: #4EBFBF; }
      .stat { color: #72dada; font-size: 11.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .btn {
        border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.08);
        color: #f8fafc; border-radius: 999px; padding: 4px 9px; font-size: 11.5px; font-weight: 600;
        cursor: pointer; transition: transform 120ms ease, background-color 140ms ease;
      }
      .btn:hover { background: rgba(255,255,255,0.16); }
      .btn:active { transform: scale(0.96); }
      .btn-grad {
        border: none; background: linear-gradient(135deg, #7D468C 0%, #4EBFBF 100%); color: #fff;
      }
      .btn-grad:hover { filter: brightness(1.08); }
    </style>
    <div class="wrap">
      <div class="toast" id="veilToast"></div>
      <div class="pill" title="Veil by Mikel Media — Escudo local activo en ${adapter.name}">
        <span class="mark"><img src="${markUrl}" alt="Mikel Media" /></span>
        <span class="dot"></span>
        <span class="stat" id="veilStat">0 fugas</span>
        <button class="btn" id="btnProtectNow" title="Ocultar datos sensibles de tu mensaje actual">Proteger</button>
        <button class="btn btn-grad" id="btnOpenPanel" title="Abrir panel Veil (subir Excel, Word, PDF)">Panel</button>
      </div>
    </div>
  `;

  pillCountEl = shadow.getElementById("veilStat");
  pillToastEl = shadow.getElementById("veilToast");
  shadow.getElementById("btnProtectNow")?.addEventListener("click", () => {
    const res = protectCurrentComposer();
    if (res.changed) {
      showPillToast(`Veil ocultó ${res.count} dato(s) antes de enviar`);
    } else if (res.empty) {
      showPillToast("Escribe un mensaje o abre Panel para subir archivos");
    } else {
      showPillToast("Sin datos sensibles detectados (0 fugas)");
    }
  });
  shadow.getElementById("btnOpenPanel")?.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "VEIL_OPEN_SIDEPANEL" } satisfies ExtensionMessage).catch(() => {});
  });

  document.documentElement.appendChild(host);
  updatePillUi();
}

// -- Sync State With Background RAM Vault ------------------------------------

function applySyncedState(st: SyncedState) {
  const prevProfile = settings.profileId;
  settings = { ...st.settings };
  protectedCount = st.protectedCount;

  if (prevProfile !== settings.profileId) {
    engine = new VeilEngine(settings.profileId);
  }

  vaultMap.clear();
  for (const p of st.vault) {
    vaultMap.set(p.token, p.real);
    engine.importTokenPair(p.token, p.real, p.kind);
  }
  for (const ct of st.customTerms) {
    if (!engine.customTerms.some((x) => x.term.toLowerCase() === ct.term.toLowerCase())) {
      engine.addCustomTerm(ct.term, ct.kind);
    }
  }

  updatePillUi();
  refreshExistingRestoredSpans();
  if (settings.autoRehydrate) {
    rehydratePageResponses();
  }
}

function syncNewEngineTokens(deltaCount: number) {
  const pairs: VaultPair[] = [];
  for (const [token, real] of engine.exportTokenEntries()) {
    if (!vaultMap.has(token)) {
      vaultMap.set(token, real);
      pairs.push({ token, real, kind: "entity" });
    }
  }
  if (pairs.length || deltaCount > 0) {
    chrome.runtime
      .sendMessage({
        type: "VEIL_REGISTER_PAIRS",
        pairs,
        deltaProtected: deltaCount,
      } satisfies ExtensionMessage)
      .catch(() => {});
  }
}

// -- Prompt Redaction & Auto-Intercept ---------------------------------------

function protectCurrentComposer(): { changed: boolean; count: number; empty: boolean } {
  const comp = findComposer(adapter);
  if (!comp) return { changed: false, count: 0, empty: true };
  const raw = readComposerText(comp);
  if (!raw.trim()) return { changed: false, count: 0, empty: true };

  const res = engine.redactWithCounts(raw);
  const guarded = engine.guardEnforce(res.text);
  const count = Object.values(res.counts).reduce((a, b) => a + b, 0) + guarded.repaired;

  if (guarded.text !== raw) {
    writeComposerText(comp, guarded.text);
    syncNewEngineTokens(Math.max(1, count));
    return { changed: true, count: Math.max(1, count), empty: false };
  }
  return { changed: false, count: 0, empty: false };
}

function wireAutoIntercept() {
  // Capture Enter press before ChatGPT / Claude / Gemini sends the raw text
  document.addEventListener(
    "keydown",
    (e) => {
      if (!settings.autoProtect) return;
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      const comp = findComposer(adapter);
      if (!comp) return;
      const target = e.target as Node | null;
      if (!target || (target !== comp && !comp.contains(target))) return;

      const res = protectCurrentComposer();
      if (res.changed) {
        showPillToast(`Veil protegió ${res.count} dato(s) automáticamente`);
      }
    },
    true,
  );

  // Capture Send button clicks before the host sends the prompt
  document.addEventListener(
    "click",
    (e) => {
      if (!settings.autoProtect) return;
      const sendBtn = findSendButton(adapter);
      if (!sendBtn) return;
      const target = e.target as Node | null;
      if (!target || (target !== sendBtn && !sendBtn.contains(target))) return;

      const res = protectCurrentComposer();
      if (res.changed) {
        showPillToast(`Veil protegió ${res.count} dato(s) automáticamente`);
      }
    },
    true,
  );
}

// -- Live Inline Rehydration on AI Responses ---------------------------------

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildVaultRegex(): RegExp | null {
  const keys = Array.from(vaultMap.keys()).filter((k) => k.length >= 4);
  if (!keys.length) return null;
  keys.sort((a, b) => b.length - a.length);
  return new RegExp(`(${keys.map(escapeRegex).join("|")})`, "g");
}

function refreshExistingRestoredSpans() {
  document.querySelectorAll<HTMLElement>(".veil-mm-restored").forEach((sp) => {
    const tok = sp.dataset.veilToken || "";
    const real = sp.dataset.veilReal || tok;
    if (settings.screenShare) {
      sp.textContent = tok;
      sp.dataset.veilZoom = "1";
      sp.title = "Modo Zoom activo — oculto en pantalla por Veil by Mikel Media";
    } else {
      sp.textContent = real;
      sp.dataset.veilZoom = "0";
      sp.title = `Restaurado localmente por Veil · La IA solo vio: ${tok}`;
    }
  });
}

function isEditableOrIgnored(node: Node): boolean {
  let cur: Node | null = node;
  while (cur) {
    if (cur instanceof HTMLElement) {
      const tag = cur.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "TEXTAREA" || tag === "INPUT" || tag === "NOSCRIPT") {
        return true;
      }
      if (cur.isContentEditable || cur.id === "veil-mikel-media-host" || cur.classList.contains("veil-mm-restored")) {
        return true;
      }
    }
    cur = cur.parentNode;
  }
  return false;
}

function rehydrateContainer(root: Element, rx: RegExp): number {
  let restored = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const matches: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) {
    const t = n as Text;
    if (!t.nodeValue || t.nodeValue.length < 4) continue;
    if (isEditableOrIgnored(t)) continue;
    rx.lastIndex = 0;
    if (rx.test(t.nodeValue)) {
      matches.push(t);
    }
  }

  for (const textNode of matches) {
    const val = textNode.nodeValue || "";
    rx.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(val)) !== null) {
      if (m.index > last) {
        frag.appendChild(document.createTextNode(val.slice(last, m.index)));
      }
      const tok = m[0];
      const real = vaultMap.get(tok) || tok;
      const span = document.createElement("span");
      span.className = "veil-mm-restored";
      span.dataset.veilToken = tok;
      span.dataset.veilReal = real;
      if (settings.screenShare) {
        span.textContent = tok;
        span.dataset.veilZoom = "1";
        span.title = "Modo Zoom activo — oculto en pantalla por Veil by Mikel Media";
      } else {
        span.textContent = real;
        span.dataset.veilZoom = "0";
        span.title = `Restaurado localmente por Veil · La IA solo vio: ${tok}`;
      }
      frag.appendChild(span);
      restored++;
      last = m.index + tok.length;
    }
    if (last < val.length) {
      frag.appendChild(document.createTextNode(val.slice(last)));
    }
    textNode.parentNode?.replaceChild(frag, textNode);
  }
  return restored;
}

function rehydratePageResponses(): number {
  if (!vaultMap.size) return 0;
  const rx = buildVaultRegex();
  if (!rx) return 0;

  let total = 0;
  const seen = new Set<Element>();
  for (const sel of adapter.responseSelectors) {
    const els = document.querySelectorAll(sel);
    if (els.length) {
      els.forEach((el) => {
        if (!seen.has(el)) {
          seen.add(el);
          total += rehydrateContainer(el, rx);
        }
      });
      break;
    }
  }
  return total;
}

let obsTimer: number | undefined;
function startResponseObserver() {
  const observer = new MutationObserver(() => {
    if (!settings.autoRehydrate || !vaultMap.size) return;
    window.clearTimeout(obsTimer);
    obsTimer = window.setTimeout(() => {
      rehydratePageResponses();
    }, 350);
  });
  observer.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
  });
}

// -- Message Listener (From Side Panel / Background) -------------------------

chrome.runtime.onMessage.addListener((msg: ExtensionMessage, _sender, sendResponse) => {
  if (msg.type === "VEIL_STATE_PUSH") {
    applySyncedState(msg.state);
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "VEIL_PING_SITE") {
    sendResponse({ ok: true, site: adapter.name, siteId: adapter.id, hasComposer: Boolean(findComposer(adapter)) });
    return;
  }

  if (msg.type === "VEIL_PROTECT_CURRENT_INPUT") {
    const res = protectCurrentComposer();
    if (res.changed) showPillToast(`Veil protegió ${res.count} dato(s)`);
    sendResponse({ ok: true, ...res });
    return;
  }

  if (msg.type === "VEIL_REHYDRATE_NOW") {
    const count = rehydratePageResponses();
    refreshExistingRestoredSpans();
    showPillToast(count ? `${count} dato(s) restaurado(s) en pantalla` : "Pantalla sincronizada");
    sendResponse({ ok: true, count });
    return;
  }

  if (msg.type === "VEIL_INJECT_TEXT") {
    const comp = findComposer(adapter);
    if (!comp) {
      sendResponse({ ok: false, error: `No se encontró el campo de chat en ${adapter.name}` });
      return;
    }
    const existing = readComposerText(comp);
    const combined = existing ? `${existing}\n\n${msg.text}` : msg.text;
    writeComposerText(comp, combined);
    showPillToast(`Texto protegido insertado en ${adapter.name}`);
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "VEIL_INJECT_FILE") {
    const bytes = new Uint8Array(msg.bytes);
    const attached = attachFileToSite(adapter, msg.filename, msg.mimeType, bytes);
    if (attached) {
      showPillToast(`${msg.filename} (copia segura) adjuntado a ${adapter.name}`);
      sendResponse({ ok: true, mode: "file" });
      return;
    }
    // Fallback: insert redacted text directly into composer
    const comp = findComposer(adapter);
    if (comp) {
      writeComposerText(comp, msg.fallbackText);
      showPillToast(`Contenido protegido insertado en ${adapter.name}`);
      sendResponse({ ok: true, mode: "text" });
      return;
    }
    sendResponse({ ok: false, error: `No se encontró input en ${adapter.name}` });
  }
});

// -- Boot --------------------------------------------------------------------

function boot() {
  if ((window as unknown as Record<string, unknown>).__VEIL_MM_BOOTED__) return;
  (window as unknown as Record<string, unknown>).__VEIL_MM_BOOTED__ = true;
  ensureHostStyle();
  mountFloatingPill();
  wireAutoIntercept();
  startResponseObserver();

  chrome.runtime
    .sendMessage({ type: "VEIL_GET_STATE" } satisfies ExtensionMessage)
    .then((res) => {
      if (res?.ok && res.state) applySyncedState(res.state);
    })
    .catch(() => {});
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true });
} else {
  boot();
}
