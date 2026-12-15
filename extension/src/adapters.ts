export interface SiteAdapter {
  id: "chatgpt" | "claude" | "gemini" | "thomson" | "copilot" | "perplexity" | "generic";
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
      '[data-is-streaming]',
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
    id: "thomson",
    name: "Thomson Reuters CoCounsel",
    hostPatterns: [/(^|\.)thomsonreuters\.com$/i],
    composerSelectors: [
      'textarea[placeholder]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      "textarea",
    ],
    sendButtonSelectors: [
      'button[type="submit"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="Submit"]',
    ],
    fileInputSelectors: ['input[type="file"]'],
    responseSelectors: ['[role="main"]', "main", ".chat-messages"],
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
  return {
    id: "generic",
    name: "AI Web",
    hostPatterns: [],
    composerSelectors: ['div[contenteditable="true"][role="textbox"]', 'div[contenteditable="true"]', "textarea"],
    sendButtonSelectors: ['button[type="submit"]', 'button[aria-label*="Send"]', 'button[aria-label*="Enviar"]'],
    fileInputSelectors: ['input[type="file"]'],
    responseSelectors: ["main", "body"],
  };
}

export function findComposer(adapter: SiteAdapter, doc: Document = document): HTMLElement | null {
  for (const sel of adapter.composerSelectors) {
    const el = doc.querySelector<HTMLElement>(sel);
    if (el && el.offsetParent !== null) return el;
  }
  for (const sel of adapter.composerSelectors) {
    const el = doc.querySelector<HTMLElement>(sel);
    if (el) return el;
  }
  return null;
}

export function findSendButton(adapter: SiteAdapter, doc: Document = document): HTMLElement | null {
  for (const sel of adapter.sendButtonSelectors) {
    const el = doc.querySelector<HTMLElement>(sel);
    if (el && el.offsetParent !== null) return el;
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

  // ContentEditable (ProseMirror / Quill / ChatGPT / Claude / Gemini)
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
    const inputs = Array.from(doc.querySelectorAll<HTMLInputElement>(sel));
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
