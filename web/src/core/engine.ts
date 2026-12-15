/**
 * 100% Client-Side Deterministic Pseudonymization Engine, Vault, Custom-Term
 * Accent/Case-Insensitive Matcher, and Fail-Closed Outbound Guard.
 */

import { Profile, Span, getProfile, scanProfileText, shouldPreserveValue, stripAccents } from "./profiles";

const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

const ACCENT_MAP: Record<string, string> = {
  a: "[aáàäâãå]",
  e: "[eéèëê]",
  i: "[iíìïî]",
  o: "[oóòöôõ]",
  u: "[uúùüû]",
  n: "[nñ]",
  c: "[cç]",
};

const STOPWORDS = new Set([
  "admin", "root", "test", "user", "guest", "demo", "null", "none", "true", "false",
  "name", "email", "support", "info", "system", "default", "public", "n/a",
  "de", "del", "la", "las", "el", "los", "san", "santa", "y", "e", "o", "en", "por", "para", "con",
  "the", "and", "for", "inc", "llc", "corp", "ltd", "psc", "csp", "dr", "dra", "lcdo", "lcda", "sr", "sra", "mr", "mrs", "ms",
]);

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function accentInsensitiveRegex(phrase: string): RegExp {
  const base = stripAccents(phrase.trim());
  let body = "";
  for (const ch of base) {
    if (/\s/.test(ch)) body += "\\s+";
    else body += ACCENT_MAP[ch.toLowerCase()] || escapeRegex(ch);
  }
  const pre = base && /[A-Za-z0-9]/.test(base[0]) ? "(?<![A-Za-zÀ-ÿ0-9_])" : "";
  const suf = base && /[A-Za-z0-9]/.test(base[base.length - 1]) ? "(?![A-Za-zÀ-ÿ0-9_])" : "";
  return new RegExp(pre + body + suf, "gi");
}

function keyedHash32(secret: string, material: string): number {
  // Fast deterministic keyed FNV-1a + Murmur mix (session-random 256-bit secret in RAM)
  let h = 0x811c9dc5;
  const full = secret + "\x00" + material;
  for (let i = 0; i < full.length; i++) {
    h ^= full.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function makeCode(secret: string, material: string, len = 4): string {
  let n = keyedHash32(secret, material);
  let n2 = keyedHash32(secret, "salt:" + material);
  let out = "";
  for (let i = 0; i < len; i++) {
    const val = i < 4 ? n : n2;
    out += ALPHABET[val % ALPHABET.length];
    if (i < 4) n = Math.floor(n / ALPHABET.length);
    else n2 = Math.floor(n2 / ALPHABET.length);
  }
  return out;
}

function makeDigits(secret: string, material: string, count: number): string {
  let n = keyedHash32(secret, "digits:" + material);
  let out = "";
  for (let i = 0; i < count; i++) {
    out += String(n % 10);
    n = Math.floor(n / 10) || keyedHash32(secret, `d${i}:${material}`);
  }
  return out;
}

function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function renderToken(kind: string, c: string, secret: string, variant = 1): string {
  const v = variant === 1 ? "" : String(variant);
  if (kind === "username") return `user_${c}${v ? "_" + v : ""}`;
  if (kind === "email") return `user_${c}${v ? "+" + v : ""}@example.test`;
  if (kind === "name") {
    const sfx = v ? "_" + v : "";
    return `First_${cap(c)}${sfx} Last_${cap(c)}${sfx}`;
  }
  if (kind === "first_name") return `First_${cap(c)}${v ? "_" + v : ""}`;
  if (kind === "last_name") return `Last_${cap(c)}${v ? "_" + v : ""}`;
  if (kind === "address") return `${cap(c)} Example Street${v ? " " + v : ""}`;
  const eff = variant > 1 && (kind === "phone" || kind === "ipv4") ? `${c}#${variant}` : c;
  if (kind === "phone") {
    const d = makeDigits(secret, eff, 5);
    return `+1-${200 + (parseInt(d.slice(0, 3), 10) % 800)}-555-01${d.slice(3, 5)}`;
  }
  if (kind === "ipv4") {
    const n = parseInt(makeDigits(secret, eff, 4), 10) % 762;
    const net = ["192.0.2", "198.51.100", "203.0.113"][Math.floor(n / 254)];
    return `${net}.${(n % 254) + 1}`;
  }
  const prefixes: Record<string, string> = {
    ssn: "SSN",
    itin: "ITIN",
    ein: "EIN",
    ptin: "PTIN",
    merchant_reg: "MERCH",
    bank_account: "ACCT",
    routing: "ROUTING",
    brokerage_account: "BROKER",
    tax_form_id: "FORMID",
    case_number: "CASE",
    party: "Party",
    deed_number: "DEED",
    catastro: "CAT",
    mrn: "MRN",
    policy_number: "POLICY",
    medical_date: "DATE",
    dependent: "Dep",
    marital_status: "STATUS",
    dob: "DOB",
    device_id: "DEV",
  };
  if (kind in prefixes) {
    const p = prefixes[kind];
    const tag = p === "Party" || p === "Dep" ? cap(c) : c;
    return `${p}_${tag}${v ? "_" + v : ""}`;
  }
  return `${kind}_${c}${v ? "_" + v : ""}`;
}

export interface CustomTermInfo {
  term: string;
  kind: string;
  token: string;
  matches: number;
}

export class VeilEngine {
  public profile: Profile;
  private secret: string;
  private byToken = new Map<string, string>();
  private byValue = new Map<string, string>(); // `${kind}\0${value}` -> token
  private tokenGroup = new Map<string, string | undefined>();
  private knownEntries = new Map<string, { kind: string; group?: string }>();
  private knownLowerEmail = new Map<string, string>();
  private customPatterns: Array<{ rx: RegExp; kind: string; group: string }> = [];
  public customTerms: CustomTermInfo[] = [];

  constructor(profileId = "max", secret?: string) {
    this.profile = getProfile(profileId);
    if (secret) {
      this.secret = secret;
    } else if (typeof crypto !== "undefined" && crypto.getRandomValues) {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      this.secret = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    } else {
      this.secret = Math.random().toString(36) + Date.now().toString(36);
    }
  }

  public isToken(value: string): boolean {
    return this.byToken.has(value);
  }

  public tokenCount(): number {
    return this.byToken.size;
  }

  public exportTokenEntries(): Array<[string, string]> {
    return Array.from(this.byToken.entries());
  }

  public importTokenPair(token: string, real: string, kind = "entity"): void {
    const clean = real.trim();
    if (!token || !clean) return;
    this.byToken.set(token, clean);
    this.byValue.set(`${kind}\0${clean}`, token);
    this.knownEntries.set(clean, { kind });
  }

  public tokenFor(kind: string, value: string, group?: string): string {
    const clean = value.trim();
    const key = `${kind}\0${clean}`;
    const existing = this.byValue.get(key);
    if (existing) return existing;

    const material = group || `${kind}\0${clean}`;
    const base = makeCode(this.secret, material, 4);
    for (let n = 1; n <= 60; n++) {
      const cand = renderToken(kind, base, this.secret, n);
      if (!this.byToken.has(cand)) {
        this.byToken.set(cand, clean);
        this.byValue.set(key, cand);
        this.tokenGroup.set(cand, group);
        return cand;
      }
      if (this.byToken.get(cand) === clean) {
        this.byValue.set(key, cand);
        return cand;
      }
    }
    const fallback = renderToken(kind, makeCode(this.secret, `${kind}\0${clean}\0${Date.now()}`, 6), this.secret, 1);
    this.byToken.set(fallback, clean);
    this.byValue.set(key, fallback);
    this.tokenGroup.set(fallback, group);
    return fallback;
  }

  public addKnown(value: string, kind: string, group?: string, minLen = 4): void {
    const v = value.trim();
    if (!v || STOPWORDS.has(v.toLowerCase())) return;
    if (kind !== "email" && v.length < minLen) return;
    if (this.knownEntries.has(v)) return;
    this.knownEntries.set(v, { kind, group });
    if (kind === "email") {
      this.knownLowerEmail.set(v.toLowerCase(), v);
    }
  }

  public groupOf(value: string): string | undefined {
    const v = value.trim();
    return this.knownEntries.get(v)?.group || this.knownEntries.get(this.knownLowerEmail.get(v.toLowerCase()) || "")?.group;
  }

  public addCustomTerm(term: string, kind = "name"): string {
    const clean = term.trim().replace(/\s+/g, " ");
    if (clean.length < 2) throw new Error("Custom term must be at least 2 characters.");
    const group = `custom:${clean.toLowerCase()}`;
    const ascii = stripAccents(clean);

    for (const variant of new Set([clean, clean.toUpperCase(), clean.toLowerCase(), ascii, ascii.toUpperCase(), ascii.toLowerCase()])) {
      this.addKnown(variant, kind, group, 2);
    }
    this.customPatterns.push({ rx: accentInsensitiveRegex(clean), kind, group });

    const words = clean.split(" ");
    if (["name", "party", "dependent", "secret"].includes(kind) && words.length >= 2) {
      const lastFirst = `${words[words.length - 1]}, ${words[0]}`;
      this.customPatterns.push({ rx: accentInsensitiveRegex(lastFirst), kind, group });
      words.forEach((w, idx) => {
        const wClean = w.replace(/[.,;:]+/g, "");
        const wAscii = stripAccents(wClean).toLowerCase();
        if (wClean.length >= 3 && !STOPWORDS.has(wAscii)) {
          const pk = kind === "name" ? (idx === 0 ? "first_name" : "last_name") : kind;
          this.customPatterns.push({ rx: accentInsensitiveRegex(wClean), kind: pk, group });
          this.addKnown(wClean, pk, group, 3);
          this.addKnown(wClean.toUpperCase(), pk, group, 3);
        }
      });
    }
    const tok = this.tokenFor(kind, clean, group);
    const existing = this.customTerms.find((c) => c.term.toLowerCase() === clean.toLowerCase());
    if (!existing) {
      this.customTerms.push({ term: clean, kind, token: tok, matches: 0 });
    }
    return tok;
  }

  public removeCustomTerm(index: number): void {
    this.customTerms.splice(index, 1);
  }

  public resetKnownKeepTerms(): void {
    this.knownEntries.clear();
    this.knownLowerEmail.clear();
    this.customPatterns = [];
    const saved = [...this.customTerms];
    this.customTerms = [];
    for (const c of saved) {
      this.addCustomTerm(c.term, c.kind);
    }
  }

  private findKnownSpans(text: string): Span[] {
    const spans: Span[] = [];
    if (!this.knownEntries.size) return spans;
    // Match known seeded strings (longest first via sort later)
    for (const [val, meta] of this.knownEntries.entries()) {
      if (val.length < 2) continue;
      const isAlphaNum = /[A-Za-z0-9]/.test(val[0]) && /[A-Za-z0-9]/.test(val[val.length - 1]);
      const rx = new RegExp(
        (isAlphaNum ? "(?<![A-Za-zÀ-ÿ0-9_])" : "") + escapeRegex(val) + (isAlphaNum ? "(?![A-Za-zÀ-ÿ0-9_])" : ""),
        meta.kind === "email" ? "gi" : "g",
      );
      let m: RegExpExecArray | null;
      while ((m = rx.exec(text)) !== null) {
        spans.push({ start: m.index, end: m.index + m[0].length, kind: meta.kind, value: val, group: meta.group, priority: 10 });
        if (m[0].length === 0) rx.lastIndex++;
      }
    }
    return spans;
  }

  private findCustomSpans(text: string): Span[] {
    const spans: Span[] = [];
    for (const item of this.customPatterns) {
      const rx = new RegExp(item.rx.source, item.rx.flags);
      let m: RegExpExecArray | null;
      while ((m = rx.exec(text)) !== null) {
        if (m[0] && !this.isToken(m[0])) {
          spans.push({ start: m.index, end: m.index + m[0].length, kind: item.kind, value: m[0], group: item.group, priority: 12 });
        }
        if (m[0].length === 0) rx.lastIndex++;
      }
    }
    return spans;
  }

  public redactWithCounts(text: string): { text: string; counts: Record<string, number> } {
    if (!text) return { text: "", counts: {} };
    const candidates: Span[] = [
      ...this.findCustomSpans(text),
      ...this.findKnownSpans(text),
      ...scanProfileText(this.profile, text),
    ];

    // Longest span wins; ties go to higher priority
    candidates.sort((a, b) => (b.end - b.start) - (a.end - a.start) || b.priority - a.priority || a.start - b.start);

    const taken: Span[] = [];
    for (const s of candidates) {
      if (this.isToken(s.value)) continue;
      if (s.priority < 10 && shouldPreserveValue(this.profile, s.kind, s.value)) continue;
      if (taken.some((t) => t.start < s.end && s.start < t.end)) continue;
      taken.push(s);
    }

    if (!taken.length) return { text, counts: {} };
    taken.sort((a, b) => a.start - b.start);

    let out = "";
    let pos = 0;
    const counts: Record<string, number> = {};
    for (const s of taken) {
      out += text.slice(pos, s.start);
      out += this.tokenFor(s.kind, s.value, s.group);
      counts[s.kind] = (counts[s.kind] || 0) + 1;
      pos = s.end;
    }
    out += text.slice(pos);
    return { text: out, counts };
  }

  public redact(text: string): string {
    return this.redactWithCounts(text).text;
  }

  /**
   * Independent Fail-Closed Outbound Guard:
   * Scans the exact text about to leave the browser for any remaining known value,
   * custom term, or profile pattern. Repairs in place and verifies 0 leaks remain.
   */
  public guardEnforce(text: string): { text: string; repaired: number; leaksRemaining: number; counts: Record<string, number> } {
    const pass1 = this.redactWithCounts(text);
    const repaired = Object.values(pass1.counts).reduce((a, b) => a + b, 0);
    // Verification pass: confirm nothing remains
    const verify = this.redactWithCounts(pass1.text);
    const leaksRemaining = Object.values(verify.counts).reduce((a, b) => a + b, 0);
    return { text: verify.text, repaired, leaksRemaining, counts: pass1.counts };
  }

  public tokensIn(text: string): string[] {
    const found: string[] = [];
    for (const tok of this.byToken.keys()) {
      if (text.includes(tok)) found.push(tok);
    }
    return found;
  }

  public rehydrate(text: string): { text: string; count: number } {
    if (!text || !this.byToken.size) return { text, count: 0 };
    // Sort tokens longest-first so composite tokens replace before shorter substrings
    const tokens = Array.from(this.byToken.keys()).sort((a, b) => b.length - a.length);
    let out = text;
    let count = 0;
    for (const tok of tokens) {
      if (out.includes(tok)) {
        const real = this.byToken.get(tok)!;
        const parts = out.split(tok);
        count += parts.length - 1;
        out = parts.join(real);
      }
    }
    return { text: out, count };
  }
}
