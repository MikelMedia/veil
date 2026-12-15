/**
 * Client-side multi-provider AI connector for Veil Web.
 *
 * Calls local servers (OmniRoute, Ollama, LM Studio) & CORS-enabled cloud APIs
 * (Gemini, Anthropic) directly from the browser. Falls back to the zero-logging
 * stateless `/api/llm` CORS relay for endpoints without browser CORS headers
 * (e.g. OpenAI or corporate VPC gateways) — sending ONLY Guard-verified
 * pseudonymized text, never raw files or real PII.
 */

export interface ProviderSpec {
  id: string;
  name: string;
  defaultBaseUrl: string;
  defaultModel: string;
  requiresKey: boolean;
  localOnly: boolean;
  openaiCompat: boolean;
}

export const PROVIDER_SPECS: Record<string, ProviderSpec> = {
  omniroute: {
    id: "omniroute",
    name: "OmniRoute (Router Local)",
    defaultBaseUrl: "http://127.0.0.1:20128/v1",
    defaultModel: "auto",
    requiresKey: false,
    localOnly: true,
    openaiCompat: true,
  },
  ollama: {
    id: "ollama",
    name: "Ollama (IA 100% Local)",
    defaultBaseUrl: "http://127.0.0.1:11434",
    defaultModel: "llama3.1",
    requiresKey: false,
    localOnly: true,
    openaiCompat: false,
  },
  lmstudio: {
    id: "lmstudio",
    name: "LM Studio / IA Local",
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    defaultModel: "local-model",
    requiresKey: false,
    localOnly: true,
    openaiCompat: true,
  },
  company: {
    id: "company",
    name: "Servidor de la Compañía (VPC / Azure / Bedrock)",
    defaultBaseUrl: "",
    defaultModel: "gpt-4o",
    requiresKey: false,
    localOnly: false,
    openaiCompat: true,
  },
  anthropic: {
    id: "anthropic",
    name: "Anthropic (Claude)",
    defaultBaseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-20250514",
    requiresKey: true,
    localOnly: false,
    openaiCompat: false,
  },
  openai: {
    id: "openai",
    name: "OpenAI (GPT)",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    requiresKey: true,
    localOnly: false,
    openaiCompat: true,
  },
  gemini: {
    id: "gemini",
    name: "Google Gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com",
    defaultModel: "gemini-2.5-flash",
    requiresKey: true,
    localOnly: false,
    openaiCompat: false,
  },
  demo: {
    id: "demo",
    name: "Modo Prueba Local (Sin API Key / Offline)",
    defaultBaseUrl: "",
    defaultModel: "veil-local-inspector",
    requiresKey: false,
    localOnly: true,
    openaiCompat: false,
  },
};

export interface SavedProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  authHeader?: string;
}

const STORAGE_KEY = "veil_web_providers_v1";

export function loadProviderConfigs(): Record<string, SavedProviderConfig> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
  } catch {
    return {};
  }
}

export function saveProviderConfig(pid: string, patch: Partial<SavedProviderConfig>): Record<string, SavedProviderConfig> {
  const all = loadProviderConfigs();
  all[pid] = { ...(all[pid] || {}), ...patch };
  if (patch.apiKey !== undefined && !patch.apiKey.trim()) delete all[pid].apiKey;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  return all;
}

export interface ProviderStatus {
  id: string;
  name: string;
  configured: boolean;
  hasKey: boolean;
  requiresKey: boolean;
  localOnly: boolean;
  baseUrl: string;
  defaultModel: string;
  authHeader: string;
  models: string[];
  running: boolean | null;
}

export async function probeProvider(pid: string, overrideUrl?: string, overrideKey?: string): Promise<{ ok: boolean; models: string[] }> {
  const spec = PROVIDER_SPECS[pid];
  if (!spec) return { ok: false, models: [] };
  const cfg = loadProviderConfigs()[pid] || {};
  const url = (overrideUrl || cfg.baseUrl || spec.defaultBaseUrl).replace(/\/+$/, "");
  const key = overrideKey ?? cfg.apiKey;
  if (!url) return { ok: false, models: [] };

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1600);
    if (pid === "ollama") {
      const r = await fetch(`${url}/api/tags`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!r.ok) return { ok: false, models: [] };
      const data = await r.json();
      const models = (data.models || []).map((m: { name?: string }) => m.name).filter(Boolean);
      return { ok: true, models };
    }
    if (spec.openaiCompat) {
      const headers: Record<string, string> = {};
      if (key) {
        const ah = cfg.authHeader || "Authorization";
        headers[ah] = ah.toLowerCase() === "authorization" ? `Bearer ${key}` : key;
      }
      const r = await fetch(`${url}/models`, { headers, signal: ctrl.signal });
      clearTimeout(timer);
      if (!r.ok) return { ok: false, models: [] };
      const data = await r.json();
      const models = (data.data || []).map((m: { id?: string }) => m.id).filter(Boolean).slice(0, 40);
      return { ok: true, models };
    }
    clearTimeout(timer);
    return { ok: Boolean(key), models: [spec.defaultModel] };
  } catch {
    return { ok: false, models: [] };
  }
}

export function getProvidersSnapshot(): ProviderStatus[] {
  const all = loadProviderConfigs();
  return Object.values(PROVIDER_SPECS).map((spec) => {
    const cfg = all[spec.id] || {};
    const baseUrl = cfg.baseUrl || spec.defaultBaseUrl;
    const defaultModel = cfg.model || spec.defaultModel;
    const hasKey = Boolean(cfg.apiKey);
    const configured =
      spec.id === "demo"
        ? true
        : spec.id === "company"
          ? Boolean(baseUrl)
          : spec.requiresKey
            ? hasKey
            : false;
    return {
      id: spec.id,
      name: spec.name,
      configured,
      hasKey,
      requiresKey: spec.requiresKey,
      localOnly: spec.localOnly,
      baseUrl,
      defaultModel,
      authHeader: cfg.authHeader || "Authorization",
      models: [defaultModel],
      running: null,
    };
  });
}

export async function callLlmFromBrowser(params: {
  provider: string;
  model?: string;
  systemPrompt: string;
  messages: Array<{ role: string; content: string }>;
}): Promise<{ text: string; provider: string; model: string }> {
  const pid = params.provider;
  const spec = PROVIDER_SPECS[pid];
  if (!spec) throw new Error(`Proveedor no soportado: ${pid}`);
  const cfg = loadProviderConfigs()[pid] || {};
  const model = (params.model || cfg.model || spec.defaultModel).trim();
  const baseUrl = (cfg.baseUrl || spec.defaultBaseUrl).replace(/\/+$/, "");
  const apiKey = cfg.apiKey || "";
  const authHeader = cfg.authHeader || "Authorization";

  if (pid === "demo") {
    const lastUser = [...params.messages].reverse().find((m) => m.role === "user")?.content || "";
    const marker = "=== UPLOADED DOCUMENTS (PSEUDONYMIZED) ===";
    const docPart = params.systemPrompt.includes(marker) ? params.systemPrompt.split(marker)[1].trim() : "";
    const lines = docPart.split(/\r?\n/).filter((l) => l.trim()).slice(0, 16).join("\n");
    return {
      provider: "demo",
      model: "veil-local-inspector",
      text:
        `### Modo Prueba Local (100% en tu navegador — 0 bytes enviados)\n\n` +
        `**Tu pregunta tal como saldría hacia la IA:** ${lastUser}\n\n` +
        `**Vista previa del documento ya protegido:**\n${lines || "(Aún no hay archivos cargados.)"}\n\n` +
        `---\n**Nota:** Este modo verifica visualmente que tus datos fueron ocultados y restaurados localmente. ` +
        `Para análisis real con IA, conecta **Anthropic (Claude)**, **OpenAI**, **Gemini**, **OmniRoute**, **Ollama** o tu **Servidor de la Compañía** en **Conectar IA y servidores** — o usa el **Puente CoCounsel / Web** con tu suscripción actual.`,
    };
  }

  if (pid === "ollama") {
    const r = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [{ role: "system", content: params.systemPrompt }, ...params.messages],
      }),
    });
    if (!r.ok) throw new Error(`Ollama error (${r.status}). Si accedes desde HTTPS a Ollama local, asegúrate de iniciar Ollama con OLLAMA_ORIGINS=*`);
    const data = await r.json();
    return { text: data.message?.content || "", provider: pid, model };
  }

  if (spec.requiresKey && !apiKey) {
    throw new Error(`Falta la API key de ${spec.name}. Guárdala en "Conectar IA y servidores" (se guarda solo en tu navegador).`);
  }

  // Gemini supports direct browser CORS natively!
  if (pid === "gemini") {
    const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: params.systemPrompt }] },
        contents: params.messages.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
      }),
    });
    if (!r.ok) throw new Error(`Gemini error (${r.status}): ${(await r.text()).slice(0, 200)}`);
    const data = await r.json();
    const parts = data.candidates?.[0]?.content?.parts || [];
    return { text: parts.map((p: { text?: string }) => p.text || "").join("\n"), provider: pid, model };
  }

  // Anthropic supports direct browser access with header
  if (pid === "anthropic") {
    try {
      const r = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          system: params.systemPrompt,
          messages: params.messages,
        }),
      });
      if (!r.ok) throw new Error(`Anthropic error (${r.status}): ${(await r.text()).slice(0, 200)}`);
      const data = await r.json();
      const text = (data.content || [])
        .filter((b: { type?: string }) => b.type === "text")
        .map((b: { text?: string }) => b.text || "")
        .join("\n");
      return { text, provider: pid, model };
    } catch (directErr) {
      // Fallback to stateless CORS relay on Vercel (receives ONLY pseudonymized text)
      return callViaStatelessRelay({ provider: pid, model, baseUrl, apiKey, authHeader, systemPrompt: params.systemPrompt, messages: params.messages, directErr });
    }
  }

  // OpenAI-compatible (OmniRoute, LM Studio, OpenAI, Company Server)
  if (!baseUrl) throw new Error(`Falta configurar el URL de ${spec.name} en "Conectar IA y servidores".`);
  const isLocal = /127\.0\.0\.1|localhost|::1/.test(baseUrl);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) {
    headers[authHeader] = authHeader.toLowerCase() === "authorization" ? `Bearer ${apiKey}` : apiKey;
  }
  try {
    const r = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: "system", content: params.systemPrompt }, ...params.messages],
      }),
    });
    if (!r.ok) throw new Error(`${spec.name} error (${r.status}): ${(await r.text()).slice(0, 200)}`);
    const data = await r.json();
    return { text: data.choices?.[0]?.message?.content || "", provider: pid, model };
  } catch (directErr) {
    if (isLocal) {
      throw new Error(
        `No se pudo conectar al servidor local (${baseUrl}). Verifica que esté corriendo y permita CORS desde el navegador, o usa la versión local 'veil app'.`,
      );
    }
    return callViaStatelessRelay({ provider: pid, model, baseUrl, apiKey, authHeader, systemPrompt: params.systemPrompt, messages: params.messages, directErr });
  }
}

async function callViaStatelessRelay(args: {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  authHeader: string;
  systemPrompt: string;
  messages: Array<{ role: string; content: string }>;
  directErr: unknown;
}): Promise<{ text: string; provider: string; model: string }> {
  const r = await fetch("/api/llm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      provider: args.provider,
      model: args.model,
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      authHeader: args.authHeader,
      systemPrompt: args.systemPrompt,
      messages: args.messages,
    }),
  });
  if (!r.ok) {
    const txt = await r.text().catch(() => "");
    throw new Error(`Error del proveedor (${r.status}): ${txt.slice(0, 220) || String(args.directErr)}`);
  }
  const data = await r.json();
  return { text: data.text || "", provider: args.provider, model: args.model };
}
