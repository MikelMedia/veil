/**
 * Zero-logging, stateless CORS relay on Vercel.
 * Only used when a remote LLM provider (e.g. OpenAI or corporate gateway) blocks
 * direct browser CORS. Receives ONLY already-pseudonymized, Guard-verified text
 * from the browser. Stores nothing, logs nothing.
 */

export const config = {
  runtime: "edge",
};

const BLOCKED_HOSTS = /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|localhost$|::1$|0\.0\.0\.0$)/i;

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "content-type": "application/json" },
    });
  }

  try {
    const body = (await req.json()) as {
      provider?: string;
      model?: string;
      baseUrl?: string;
      apiKey?: string;
      authHeader?: string;
      systemPrompt?: string;
      messages?: Array<{ role: string; content: string }>;
    };

    const provider = (body.provider || "").toLowerCase();
    const model = body.model || "";
    const apiKey = body.apiKey || "";
    const systemPrompt = body.systemPrompt || "";
    const messages = Array.isArray(body.messages) ? body.messages : [];

    if (provider === "anthropic") {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({ model, max_tokens: 4096, system: systemPrompt, messages }),
      });
      const data = await r.json();
      if (!r.ok) {
        return new Response(JSON.stringify({ error: data?.error?.message || `Anthropic ${r.status}` }), {
          status: r.status,
          headers: { "content-type": "application/json" },
        });
      }
      const text = (data.content || [])
        .filter((b: { type?: string }) => b.type === "text")
        .map((b: { text?: string }) => b.text || "")
        .join("\n");
      return new Response(JSON.stringify({ text }), { status: 200, headers: { "content-type": "application/json" } });
    }

    const baseUrl = (body.baseUrl || (provider === "openai" ? "https://api.openai.com/v1" : "")).replace(/\/+$/, "");
    if (!baseUrl) {
      return new Response(JSON.stringify({ error: "Missing baseUrl" }), { status: 400, headers: { "content-type": "application/json" } });
    }
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" || BLOCKED_HOSTS.test(parsed.hostname)) {
      return new Response(JSON.stringify({ error: "Only public HTTPS endpoints are allowed via cloud relay." }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) {
      const ah = body.authHeader || "Authorization";
      headers[ah] = ah.toLowerCase() === "authorization" ? `Bearer ${apiKey}` : apiKey;
    }

    const r = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: "system", content: systemPrompt }, ...messages],
      }),
    });
    const data = await r.json();
    if (!r.ok) {
      return new Response(JSON.stringify({ error: data?.error?.message || `Upstream ${r.status}` }), {
        status: r.status,
        headers: { "content-type": "application/json" },
      });
    }
    const text = data.choices?.[0]?.message?.content || "";
    return new Response(JSON.stringify({ text }), { status: 200, headers: { "content-type": "application/json" } });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
}
