export interface SiteAdapter {
  id: "chatgpt" | "claude" | "gemini" | "westlaw" | "thomson" | "legal_ai" | "copilot" | "perplexity" | "generic";
  name: string;
  hostPatterns: RegExp[];
  composerSelectors: string[];
  sendButtonSelectors: string[];
  fileInputSelectors: string[];
  responseSelectors: string[];
}

export const SITE_ADAPTERS: SiteAdapter[] = [
  {
    id: "chatgpt",
    name: "ChatGPT",
    hostPatterns: [/(^|\.)chatgpt\.com$/i, /(^|\.)chat\.openai\.com$/i],
    composerSelectors: [
      "#prompt-textarea",
      'div[contenteditable="true"][id="prompt-textarea"]',
      'div[contenteditable="true"][data-virtualkeyboard]',
      "textarea[data-id]",
    ],
    sendButtonSelectors: [
      'button[data-testid="send-button"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="Enviar"]',
    ],
    fileInputSelectors: ['input[type="file"]'],
    responseSelectors: [
      '[data-message-author-role="assistant"] .markdown',
      '[data-message-author-role="assistant"]',
      "article .markdown",
    ],
  },
  {
    id: "claude",
    name: "Claude",
    hostPatterns: [/(^|\.)claude\.ai$/i],
    composerSelectors: [
      'div.ProseMirror[contenteditable="true"]',
      'fieldset div[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
    ],
    sendButtonSelectors: [
      'button[aria-label="Send Message"]',
      'button[aria-label="Send message"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="Enviar"]',
    ],
    fileInputSelectors: ['input[type="file"][data-testid="file-upload"]', 'input[type="file"]'],
    responseSelectors: [
      ".font-claude-response",
      ".font-claude-message",
      '[data-test-render-count] .standard-markdown',
      "[data-is-streaming]",
      "main",
    ],
  },
  {
    id: "gemini",
    name: "Gemini",
    hostPatterns: [/(^|\.)gemini\.google\.com$/i],
    composerSelectors: [
      'rich-textarea .ql-editor[contenteditable="true"]',
      '.ql-editor[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
    ],
    sendButtonSelectors: [
      "button.send-button",
      'button[aria-label*="Send"]',
      'button[aria-label*="Enviar"]',
    ],
    fileInputSelectors: ['input[type="file"]'],
    responseSelectors: ["model-response", ".model-response-text", "message-content"],
  },
  {
    id: "westlaw",
    name: "Westlaw",
    hostPatterns: [/(^|\.)westlaw\.com$/i, /(^|\.)westlawnext\.com$/i, /(^|\.)practicallaw\.com$/i],
    composerSelectors: [
      'textarea[placeholder*="Ask"]',
      'textarea[placeholder*="question"]',
      'textarea[placeholder*="CoCounsel"]',
      'textarea[aria-label*="Ask"]',
      'textarea[aria-label*="Search"]',
      "#searchInputId",
      'textarea[id*="search"]',
      'input[id*="searchInput"]',
      'input[role="combobox"]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      "textarea",
      'input[type="search"]',
      'input[type="text"]',
    ],
    sendButtonSelectors: [
      "#searchButton",
      'button[id*="searchButton"]',
      'button[type="submit"]',
      'button[aria-label*="Submit"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="Search"]',
    ],
    fileInputSelectors: ['input[type="file"]'],
    responseSelectors: [
      '[data-testid*="answer"]',
      '[class*="answer"]',
      '[class*="response"]',
      '[role="main"]',
      "main",
      "body",
    ],
  },
  {
    id: "thomson",
    name: "Thomson Reuters CoCounsel",
    hostPatterns: [/(^|\.)thomsonreuters\.com$/i, /(^|\.)casetext\.com$/i, /(^|\.)tr\.com$/i],
    composerSelectors: [
      'textarea[placeholder*="Ask"]',
      'textarea[placeholder*="message"]',
      "textarea[placeholder]",
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      "textarea",
      'input[type="search"]',
      'input[type="text"]',
    ],
    sendButtonSelectors: [
      'button[type="submit"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="Submit"]',
    ],
    fileInputSelectors: ['input[type="file"]'],
    responseSelectors: ['[role="main"]', "main", ".chat-messages", "body"],
  },
  {
    id: "legal_ai",
    name: "Legal AI",
    hostPatterns: [
      /(^|\.)lexis\.com$/i,
      /(^|\.)lexisnexis\.com$/i,
      /(^|\.)harvey\.ai$/i,
      /(^|\.)vlex\.com$/i,
      /(^|\.)microjuris\.com$/i,
    ],
    composerSelectors: [
      "textarea[placeholder]",
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      "textarea",
      'input[type="search"]',
      'input[type="text"]',
    ],
    sendButtonSelectors: ['button[type="submit"]', 'button[aria-label*="Send"]', 'button[aria-label*="Submit"]'],
    fileInputSelectors: ['input[type="file"]'],
    responseSelectors: ['[role="main"]', "main", "body"],
  },
  {
    id: "copilot",
    name: "Microsoft Copilot",
    hostPatterns: [/(^|\.)copilot\.microsoft\.com$/i],
    composerSelectors: ["textarea#userInput", 'textarea[name="searchbox"]', "textarea", 'div[contenteditable="true"]'],
    sendButtonSelectors: ['button[aria-label*="Submit"]', 'button[aria-label*="Send"]', 'button[type="submit"]'],
    fileInputSelectors: ['input[type="file"]'],
    responseSelectors: ["main", '[data-content="ai-message"]'],
  },
  {
    id: "perplexity",
    name: "Perplexity",
    hostPatterns: [/(^|\.)perplexity\.ai$/i],
    composerSelectors: ['div[contenteditable="true"]#ask-input', 'div[contenteditable="true"]', "textarea"],
    sendButtonSelectors: ['button[aria-label="Submit"]', 'button[aria-label*="Send"]', 'button[type="submit"]'],
    fileInputSelectors: ['input[type="file"]'],
    responseSelectors: [".prose", "main"],
  },
];

export function detectSiteAdapter(hostname: string): SiteAdapter {
  for (const a of SITE_ADAPTERS) {
    if (a.hostPatterns.some((re) => re.test(hostname))) return a;
  }
  const cleanHost = hostname.replace(/^www\./i, "") || "Sitio Web";
  return {
    id: "generic",
    name: cleanHost.slice(0, 22),
    hostPatterns: [],
    composerSelectors: [
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      "textarea",
      'input[type="search"]',
      'input[type="text"]',
    ],
    sendButtonSelectors: ['button[type="submit"]', 'button[aria-label*="Send"]', 'button[aria-label*="Enviar"]'],
    fileInputSelectors: ['input[type="file"]'],
    responseSelectors: ["main", "body"],
  };
}

/**
 * Traverses document AND open Shadow DOM roots (used by Westlaw Precision / CoCounsel / Copilot web components).
 */
function deepQueryAll<T extends Element>(root: Document | ShadowRoot | Element, selector: string, depth = 0): T[] {
  const out: T[] = [];
  if (depth > 5) return out;
  try {
    out.push(...Array.from(root.querySelectorAll<T>(selector)));
  } catch {
    return out;
  }
  const all = root.querySelectorAll("*");
  for (const el of all) {
    if ((el as HTMLElement).id === "veil-mikel-media-host") continue;
    if (el.shadowRoot) {
      out.push(...deepQueryAll<T>(el.shadowRoot, selector, depth + 1));
    }
  }
  return out;
}

function isEditableElement(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.id === "veil-mikel-media-host") return false;
  if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly;
  if (el instanceof HTMLInputElement) {
    const t = (el.type || "text").toLowerCase();
    return (t === "text" || t === "search" || t === "") && !el.disabled && !el.readOnly;
  }
  return el.isContentEditable;
}

function getDeepActiveElement(doc: Document = document): Element | null {
  let cur: Element | null = doc.activeElement;
  let guard = 0;
  while (cur && cur.shadowRoot && cur.shadowRoot.activeElement && guard < 6) {
    cur = cur.shadowRoot.activeElement;
    guard++;
  }
  return cur;
}

function isVisible(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width > 12 && rect.height > 12;
}

export function findComposer(adapter: SiteAdapter, doc: Document = document): HTMLElement | null {
  // 1. Prefer whatever editable input/textarea/contenteditable the user currently focused (including inside Shadow DOM)
  const active = getDeepActiveElement(doc);
  if (isEditableElement(active) && isVisible(active)) {
    return active;
  }

  // 2. Fall back to known platform selectors (traversing Shadow DOM)
  for (const sel of adapter.composerSelectors) {
    const candidates = deepQueryAll<HTMLElement>(doc, sel);
    const vis = candidates.find((el) => isEditableElement(el) && isVisible(el));
    if (vis) return vis;
  }
  return null;
}

export function findSendButton(adapter: SiteAdapter, doc: Document = document): HTMLElement | null {
  for (const sel of adapter.sendButtonSelectors) {
    const candidates = deepQueryAll<HTMLElement>(doc, sel);
    const vis = candidates.find((el) => isVisible(el));
    if (vis) return vis;
  }
  return null;
}

export function readComposerText(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return el.value || "";
  }
  return (el.innerText || el.textContent || "").trimEnd();
}

export function writeComposerText(el: HTMLElement, text: string): void {
  el.focus();
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }

  // ContentEditable (ProseMirror / Quill / ChatGPT / Claude / Gemini / Westlaw)
  try {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel?.removeAllRanges();
    sel?.addRange(range);
    const ok = document.execCommand("insertText", false, text);
    if (ok) {
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      return;
    }
  } catch {
    // fallback below
  }
  el.textContent = text;
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
}

export function attachFileToSite(
  adapter: SiteAdapter,
  filename: string,
  mimeType: string,
  bytes: Uint8Array,
  doc: Document = document,
): boolean {
  for (const sel of adapter.fileInputSelectors) {
    const inputs = deepQueryAll<HTMLInputElement>(doc, sel);
    for (const inp of inputs) {
      try {
        const dt = new DataTransfer();
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const file = new File([copy.buffer], filename, { type: mimeType || "application/octet-stream" });
        dt.items.add(file);
        inp.files = dt.files;
        inp.dispatchEvent(new Event("change", { bubbles: true }));
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      } catch {
        // try next file input
      }
    }
  }
  return false;
}
