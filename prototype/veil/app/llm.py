"""Multi-provider LLM connector for the local Veil app.

Supports:
  * anthropic : Claude Messages API (Anthropic)
  * openai    : OpenAI Chat Completions API
  * gemini    : Google Gemini generateContent REST API
  * omniroute : Local OmniRoute AI Router (default http://127.0.0.1:20128/v1)
  * ollama    : 100% local/offline Ollama server (default http://127.0.0.1:11434)
  * lmstudio  : 100% local LM Studio / llama.cpp / vLLM OpenAI-compatible server (default http://127.0.0.1:1234/v1)
  * company   : Company Private Server / VPC / Azure OpenAI / Bedrock Gateway / LiteLLM
  * demo      : Offline dry-run simulator (no network call) to verify redaction + rehydration

API keys are persisted in the OS Keychain via veil.keys (never logged or echoed).
Non-secret endpoint settings (base_url, default model) persist in ~/.veil/config.json.
"""

from __future__ import annotations

import os
from dataclasses import dataclass

import httpx

from .. import keys, state


PROVIDER_SPECS = {
    "omniroute": {
        "name": "OmniRoute (Router Local)",
        "key_name": "llm-omniroute",
        "env_var": "OMNIROUTE_API_KEY",
        "default_base_url": "http://127.0.0.1:20128/v1",
        "default_model": "auto",
        "models": ["auto"],
        "requires_key": False,
        "local_only": True,
        "openai_compat": True,
    },
    "ollama": {
        "name": "Ollama (IA 100% Local)",
        "key_name": None,
        "env_var": None,
        "default_base_url": "http://127.0.0.1:11434",
        "default_model": "llama3.1",
        "models": ["llama3.1", "qwen2.5", "mistral", "gemma3"],
        "requires_key": False,
        "local_only": True,
        "openai_compat": False,
    },
    "lmstudio": {
        "name": "LM Studio / IA Local (OpenAI API)",
        "key_name": "llm-lmstudio",
        "env_var": "LMSTUDIO_API_KEY",
        "default_base_url": "http://127.0.0.1:1234/v1",
        "default_model": "local-model",
        "models": ["local-model"],
        "requires_key": False,
        "local_only": True,
        "openai_compat": True,
    },
    "company": {
        "name": "Servidor de la Compañía (VPC / Azure / Bedrock / LiteLLM)",
        "key_name": "llm-company",
        "env_var": "VEIL_COMPANY_API_KEY",
        "default_base_url": "",
        "default_model": "gpt-4o",
        "models": [],
        "requires_key": False,
        "local_only": False,
        "openai_compat": True,
    },
    "anthropic": {
        "name": "Anthropic (Claude)",
        "key_name": "llm-anthropic",
        "env_var": "ANTHROPIC_API_KEY",
        "default_base_url": "https://api.anthropic.com",
        "default_model": "claude-sonnet-4-20250514",
        "models": ["claude-sonnet-4-20250514", "claude-3-7-sonnet-latest", "claude-3-5-haiku-latest"],
        "requires_key": True,
        "local_only": False,
        "openai_compat": False,
    },
    "openai": {
        "name": "OpenAI (GPT)",
        "key_name": "llm-openai",
        "env_var": "OPENAI_API_KEY",
        "default_base_url": "https://api.openai.com/v1",
        "default_model": "gpt-4.1",
        "models": ["gpt-4.1", "gpt-4o", "gpt-4o-mini", "o3-mini"],
        "requires_key": True,
        "local_only": False,
        "openai_compat": True,
    },
    "gemini": {
        "name": "Google Gemini",
        "key_name": "llm-gemini",
        "env_var": "GEMINI_API_KEY",
        "default_base_url": "https://generativelanguage.googleapis.com",
        "default_model": "gemini-2.5-flash",
        "models": ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
        "requires_key": True,
        "local_only": False,
        "openai_compat": False,
    },
    "demo": {
        "name": "Modo Prueba Local (Sin API Key / Offline)",
        "key_name": None,
        "env_var": None,
        "default_base_url": "",
        "default_model": "veil-local-inspector",
        "models": ["veil-local-inspector"],
        "requires_key": False,
        "local_only": True,
        "openai_compat": False,
    },
}


@dataclass
class LLMResponse:
    text: str
    provider: str
    model: str


def _provider_cfg() -> dict:
    cfg = state.config()
    return dict(cfg.get("llm_providers") or {})


def save_provider_config(provider: str, base_url: str | None = None, model: str | None = None, auth_header: str | None = None) -> dict:
    if provider not in PROVIDER_SPECS:
        raise ValueError(f"Unknown provider '{provider}'")
    cfg = state.config()
    p_map = dict(cfg.get("llm_providers") or {})
    entry = dict(p_map.get(provider) or {})
    if base_url is not None:
        entry["base_url"] = base_url.strip()
    if model is not None:
        entry["model"] = model.strip()
    if auth_header is not None:
        entry["auth_header"] = auth_header.strip()
    p_map[provider] = entry
    cfg["llm_providers"] = p_map
    state.save_config(cfg)
    return entry


def get_provider_base_url(provider: str, override: str | None = None) -> str:
    if override and override.strip():
        return override.strip()
    saved = _provider_cfg().get(provider, {}).get("base_url", "")
    if saved:
        return saved
    return PROVIDER_SPECS.get(provider, {}).get("default_base_url", "")


def get_provider_model(provider: str, override: str | None = None) -> str:
    if override and override.strip():
        return override.strip()
    saved = _provider_cfg().get(provider, {}).get("model", "")
    if saved:
        return saved
    return PROVIDER_SPECS.get(provider, {}).get("default_model", "")


def get_provider_auth_header(provider: str) -> str:
    return _provider_cfg().get(provider, {}).get("auth_header", "") or "Authorization"


def get_api_key(provider: str, override: str | None = None) -> str | None:
    if override and override.strip():
        return override.strip()
    spec = PROVIDER_SPECS.get(provider)
    if not spec:
        return None
    env_var = spec.get("env_var")
    if env_var and os.environ.get(env_var):
        return os.environ[env_var].strip()
    key_name = spec.get("key_name")
    if key_name:
        raw = keys.peek_key(key_name, state.home())
        if raw:
            return raw.decode("utf-8", errors="ignore").strip()
    return None


def save_api_key(provider: str, api_key: str) -> str:
    spec = PROVIDER_SPECS.get(provider)
    if not spec or not spec.get("key_name"):
        raise ValueError(f"Provider '{provider}' does not store an API key.")
    cleaned = api_key.strip()
    if not cleaned:
        keys.delete_key(spec["key_name"], state.home())
        return "deleted"
    return keys.set_key(spec["key_name"], state.home(), cleaned.encode("utf-8"))


def _probe_ollama(base_url: str) -> tuple[bool, list[str]]:
    try:
        r = httpx.get(f"{base_url.rstrip('/')}/api/tags", timeout=1.2, trust_env=False)
        if r.status_code == 200:
            models = [m.get("name", "") for m in r.json().get("models", []) if m.get("name")]
            return True, models
    except Exception:
        pass
    return False, []


def _probe_openai_models(base_url: str, api_key: str | None = None, auth_header: str = "Authorization") -> tuple[bool, list[str]]:
    if not base_url:
        return False, []
    headers: dict[str, str] = {}
    if api_key:
        headers[auth_header] = f"Bearer {api_key}" if auth_header.lower() == "authorization" else api_key
    is_local = any(h in base_url for h in ("127.0.0.1", "localhost", "::1"))
    try:
        r = httpx.get(
            f"{base_url.rstrip('/')}/models",
            headers=headers,
            timeout=1.5 if is_local else 4.0,
            trust_env=not is_local,
        )
        if r.status_code == 200:
            body = r.json()
            data = body.get("data", []) if isinstance(body, dict) else []
            models = [m.get("id", "") for m in data if isinstance(m, dict) and m.get("id")]
            return True, models[:50]
    except Exception:
        pass
    return False, []


def test_provider_connection(provider: str, base_url: str | None = None, api_key: str | None = None) -> dict:
    """Explicitly test connectivity and discover available models for a local or company server."""
    if provider not in PROVIDER_SPECS:
        raise ValueError(f"Unknown provider '{provider}'")
    url = get_provider_base_url(provider, override=base_url)
    key = get_api_key(provider, override=api_key)
    if provider == "ollama":
        ok, models = _probe_ollama(url)
        return {"ok": ok, "provider": provider, "base_url": url, "models": models}
    if PROVIDER_SPECS[provider]["openai_compat"]:
        ok, models = _probe_openai_models(url, api_key=key, auth_header=get_provider_auth_header(provider))
        return {"ok": ok, "provider": provider, "base_url": url, "models": models}
    return {"ok": bool(key), "provider": provider, "base_url": url, "models": list(PROVIDER_SPECS[provider]["models"])}


def list_providers_status() -> list[dict]:
    saved_cfg = _provider_cfg()
    ollama_url = get_provider_base_url("ollama")
    ollama_up, ollama_models = _probe_ollama(ollama_url)

    omni_url = get_provider_base_url("omniroute")
    omni_up, omni_models = _probe_openai_models(omni_url, api_key=get_api_key("omniroute"))

    lms_url = get_provider_base_url("lmstudio")
    lms_up, lms_models = _probe_openai_models(lms_url, api_key=get_api_key("lmstudio"))

    out: list[dict] = []
    for pid, spec in PROVIDER_SPECS.items():
        base_url = get_provider_base_url(pid)
        saved_model = saved_cfg.get(pid, {}).get("model", "")
        has_key = bool(get_api_key(pid)) if spec["key_name"] else True

        if pid == "ollama":
            configured = ollama_up
            models = ollama_models or list(spec["models"])
        elif pid == "omniroute":
            configured = omni_up
            models = omni_models or list(spec["models"])
        elif pid == "lmstudio":
            configured = lms_up
            models = lms_models or list(spec["models"])
        elif pid == "company":
            configured = bool(base_url)
            models = [saved_model] if saved_model else list(spec["models"])
        else:
            configured = has_key
            models = list(spec["models"])

        default_model = saved_model or (models[0] if models else spec["default_model"])
        out.append({
            "id": pid,
            "name": spec["name"],
            "configured": configured,
            "has_key": has_key if spec["key_name"] else None,
            "requires_key": spec["requires_key"],
            "local_only": spec["local_only"],
            "base_url": base_url,
            "default_model": default_model,
            "models": models,
            "auth_header": get_provider_auth_header(pid),
            "running": ollama_up if pid == "ollama" else (omni_up if pid == "omniroute" else (lms_up if pid == "lmstudio" else None)),
        })
    return out


def call_llm(
    provider: str,
    model: str,
    system_prompt: str,
    messages: list[dict[str, str]],
    api_key: str | None = None,
    base_url: str | None = None,
    timeout: float = 90.0,
) -> LLMResponse:
    """Send an ALREADY-REDACTED and Guard-verified payload to the selected LLM provider."""
    provider = provider.strip().lower()
    if provider == "custom":
        provider = "company"  # back-compat alias
    if provider not in PROVIDER_SPECS:
        raise ValueError(f"Unsupported provider '{provider}'")

    chosen_model = get_provider_model(provider, override=model)
    resolved_url = get_provider_base_url(provider, override=base_url)

    if provider == "demo":
        last_user = next((m["content"] for m in reversed(messages) if m["role"] == "user"), "")
        marker = "=== UPLOADED DOCUMENTS (PSEUDONYMIZED) ==="
        doc_part = system_prompt.split(marker, 1)[1].strip() if marker in system_prompt else ""
        doc_lines = [ln for ln in doc_part.splitlines() if ln.strip()]
        sample = "\n".join(doc_lines[:16]) if doc_lines else "(Aún no hay archivos cargados en esta sesión.)"
        reply = (
            "### Modo Prueba Local (Offline — 0 bytes enviados a internet)\n\n"
            f"**Tu pregunta tal como saldría hacia la IA:** {last_user}\n\n"
            "**Vista previa del documento ya protegido:**\n"
            f"{sample}\n\n"
            "---\n"
            "**Nota:** Este modo verifica que tus datos fueron ocultados y restaurados localmente — no incluye un modelo de IA real. "
            "Para análisis inteligente, conecta **OmniRoute**, **Ollama / LM Studio**, tu **Servidor de la Compañía**, o una llave de **Claude / OpenAI / Gemini** en **Conectar IA y guía** (o usa el **Puente Externo** para Thomson Reuters CoCounsel / Westlaw)."
        )
        return LLMResponse(text=reply, provider="demo", model="veil-local-inspector")

    if provider == "ollama":
        url = f"{resolved_url.rstrip('/')}/api/chat"
        payload = {
            "model": chosen_model,
            "stream": False,
            "messages": [{"role": "system", "content": system_prompt}, *messages],
        }
        r = httpx.post(url, json=payload, timeout=timeout, trust_env=False)
        r.raise_for_status()
        data = r.json()
        return LLMResponse(text=data["message"]["content"], provider="ollama", model=chosen_model)

    key = get_api_key(provider, override=api_key)
    if PROVIDER_SPECS[provider]["requires_key"] and not key:
        raise RuntimeError(
            f"No API key configured for {PROVIDER_SPECS[provider]['name']}. "
            "Add it in Connect AI (stored securely in your OS Keychain) or switch to OmniRoute / Ollama / Company Server."
        )

    if provider == "anthropic":
        url = f"{resolved_url.rstrip('/')}/v1/messages"
        headers = {
            "x-api-key": key or "",
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        payload = {
            "model": chosen_model,
            "max_tokens": 4096,
            "system": system_prompt,
            "messages": messages,
        }
        r = httpx.post(url, headers=headers, json=payload, timeout=timeout)
        r.raise_for_status()
        blocks = r.json().get("content", [])
        text = "\n".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        return LLMResponse(text=text, provider="anthropic", model=chosen_model)

    if provider in ("openai", "omniroute", "lmstudio", "company"):
        if not resolved_url:
            raise ValueError(f"Provider '{provider}' requires a Base URL (e.g. https://ai.company.com/v1 or http://127.0.0.1:20128/v1)")
        url = f"{resolved_url.rstrip('/')}/chat/completions"
        headers = {"content-type": "application/json"}
        if key:
            ah = get_provider_auth_header(provider)
            headers[ah] = f"Bearer {key}" if ah.lower() == "authorization" else key
        payload = {
            "model": chosen_model,
            "messages": [{"role": "system", "content": system_prompt}, *messages],
        }
        is_local = any(h in resolved_url for h in ("127.0.0.1", "localhost", "::1"))
        r = httpx.post(url, headers=headers, json=payload, timeout=timeout, trust_env=not is_local)
        r.raise_for_status()
        text = r.json()["choices"][0]["message"]["content"]
        return LLMResponse(text=text, provider=provider, model=chosen_model)

    if provider == "gemini":
        url = f"{resolved_url.rstrip('/')}/v1beta/models/{chosen_model}:generateContent"
        contents = [
            {
                "role": "model" if m["role"] == "assistant" else "user",
                "parts": [{"text": m["content"]}],
            }
            for m in messages
        ]
        payload = {
            "system_instruction": {"parts": [{"text": system_prompt}]},
            "contents": contents,
        }
        r = httpx.post(url, params={"key": key}, json=payload, timeout=timeout)
        r.raise_for_status()
        candidates = r.json().get("candidates", [])
        parts = candidates[0]["content"]["parts"] if candidates else []
        text = "\n".join(p.get("text", "") for p in parts if "text" in p)
        return LLMResponse(text=text, provider="gemini", model=chosen_model)

    raise ValueError(f"Unhandled provider '{provider}'")
