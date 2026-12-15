"""Redact (real -> token) and rehydrate (token -> real) text and JSON."""

from __future__ import annotations

import dataclasses
import itertools
import re
import threading
from typing import Any, Iterable

from .detect import COMMON_WORDS, KnownValues, Span, detect
from .match import Matcher
from .vault import Vault

_ACCENT_CHAR_MAP = {
    "a": "[aáàäâãå]",
    "e": "[eéèëê]",
    "i": "[iíìïî]",
    "o": "[oóòöôõ]",
    "u": "[uúùüû]",
    "n": "[nñ]",
    "c": "[cç]",
}
_CUSTOM_STOP = {
    "de", "del", "la", "las", "el", "los", "san", "santa", "y", "e", "o", "en", "por", "para", "con",
    "the", "and", "for", "inc", "llc", "corp", "ltd", "psc", "csp", "dr", "dra", "lcdo", "lcda", "sr", "sra", "mr", "mrs", "ms",
}


def _accent_insensitive_regex(phrase: str) -> re.Pattern:
    """Compile a word-bounded, case- and accent-insensitive regex for a user-supplied term."""
    import unicodedata
    base = "".join(c for c in unicodedata.normalize("NFKD", phrase.strip()) if not unicodedata.combining(c))
    parts = []
    for ch in base:
        if ch.isspace():
            parts.append(r"\s+")
        else:
            low = ch.lower()
            parts.append(_ACCENT_CHAR_MAP.get(low, re.escape(ch)))
    body = "".join(parts)
    prefix = r"(?<![A-Za-zÀ-ÿ0-9_])" if base and base[0].isalnum() else ""
    suffix = r"(?![A-Za-zÀ-ÿ0-9_])" if base and base[-1].isalnum() else ""
    return re.compile(prefix + body + suffix, re.I)


# The person code inside each token shape: user_mz5z, user_mz5z+2@…, User Mz5z, First_Mz5z, Mz5z Example Street
PHONE_TOKEN = re.compile(r"\+1-\d{3}-555-01\d\d")  # tokens.render(kind="phone")
TOKEN_CODE = re.compile(r"(?:user_|User |First_|Last_|card_|secret_)([A-Za-z2-9]{4,6})|^([A-Za-z2-9]{4,6}) Example Street")


class _Match:
    __slots__ = ("_s", "_e", "_t")

    def __init__(self, s: int, e: int, t: str):
        self._s, self._e, self._t = s, e, t

    def start(self) -> int:
        return self._s

    def end(self) -> int:
        return self._e

    def group(self, *_) -> str:
        return self._t


class TokenPattern:
    """The vault's tokens as a regex-compatible matcher (finditer/findall/sub), with
    the same boundaries as `(?<![WORD])token(?![WORD])`. A compiled alternation of
    10k+ tokens costs ~150 ms to rebuild and is slow to scan; this grows incrementally."""

    def __init__(self):
        self.matcher = Matcher(())
        self.count = 0
        self.maxlen = 0

    def grow(self, tokens) -> None:
        tokens = list(tokens)
        self.matcher = self.matcher.extended(tokens)
        self.count += len(tokens)
        self.maxlen = max([self.maxlen, *map(len, tokens)])

    def finditer(self, text: str):
        return [_Match(a, b, t) for a, b, t in self.matcher.find(text)]

    def findall(self, text: str) -> list[str]:
        return [t for _, _, t in self.matcher.find(text)]

    def sub(self, repl, text: str) -> str:
        out, pos = [], 0
        for a, b, t in self.matcher.find(text):
            out += [text[pos:a], repl(_Match(a, b, t)) if callable(repl) else repl]
            pos = b
        out.append(text[pos:])
        return "".join(out)


class Veil:
    def __init__(self, vault: Vault, known: KnownValues | None = None, ner=None, profile=None):
        self.vault = vault
        self.known = known if known is not None else KnownValues()  # an empty set is still this set
        self.ner = ner  # optional free-text detector (veil.ner.GlinerDetector)
        self.profile = profile  # optional multi-profession compliance profile (veil.profiles.Profile)
        self.quasi_mode = "redact" if (profile is not None and profile.redact_quasi) else "warn"
        self._custom_patterns: list[tuple[re.Pattern, str, str | None]] = []  # (regex, kind, group)
        self._tokens = TokenPattern()
        self._phone_pieces: tuple[int, set[str]] = (-1, set())
        self._tokens_lock = threading.Lock()
        self._codes: dict[str, list[str]] = {}
        self._codes_version = -1

    def add_custom_term(self, term: str, kind: str = "name", group: str | None = None) -> str:
        """Register a user-supplied sensitive term with case-insensitive, accent-insensitive,
        and name-part matching (e.g. 'Mikel Martinez' also matches 'MIKEL MARTÍNEZ',
        'Martínez, Mikel', 'Mikel', and 'Martínez'). Returns the primary issued token."""
        import unicodedata
        clean = " ".join(term.strip().split())
        if len(clean) < 2:
            raise ValueError("Custom term must be at least 2 characters.")
        grp = group or f"custom:{clean.lower()}"
        words = clean.split(" ")

        # Seed exact & common case/accent variants into KnownValues so Guard also catches transforms
        ascii_v = "".join(c for c in unicodedata.normalize("NFKD", clean) if not unicodedata.combining(c))
        old_min = self.known.min_len
        self.known.min_len = min(old_min, len(clean))
        try:
            for variant in {clean, clean.upper(), clean.lower(), clean.title(), ascii_v, ascii_v.upper(), ascii_v.lower(), ascii_v.title()}:
                self.known.add(variant, kind, grp)
        finally:
            self.known.min_len = old_min

        # Primary accent- & case-insensitive pattern
        self._custom_patterns.append((_accent_insensitive_regex(clean), kind, grp))

        # If it looks like a multi-word name, also match "Last, First" and standalone parts >= 3 chars
        if kind in ("name", "party", "dependent", "secret") and len(words) >= 2:
            last_first = f"{words[-1]}, {words[0]}"
            self._custom_patterns.append((_accent_insensitive_regex(last_first), kind, grp))
            for idx, w in enumerate(words):
                w_clean = w.strip(".,;:")
                w_ascii = "".join(c for c in unicodedata.normalize("NFKD", w_clean) if not unicodedata.combining(c)).lower()
                if len(w_clean) >= 3 and w_ascii not in _CUSTOM_STOP and w_ascii not in COMMON_WORDS:
                    part_kind = "first_name" if (kind == "name" and idx == 0) else ("last_name" if kind == "name" else kind)
                    self._custom_patterns.append((_accent_insensitive_regex(w_clean), part_kind, grp))
                    self.known.add(w_clean, part_kind, grp)
                    self.known.add(w_clean.upper(), part_kind, grp)

        return self.vault.token_for(kind, clean, grp)

    def scan_custom_terms(self, text: str) -> list[Span]:
        if not self._custom_patterns:
            return []
        spans: list[Span] = []
        for rx, kind, grp in self._custom_patterns:
            for m in rx.finditer(text):
                v = m.group()
                if v and not self.vault.is_token(v):
                    spans.append(Span(m.start(), m.end(), kind, v, grp, priority=12))
        return spans

    # -- real -> token ---------------------------------------------------
    def redact_with_counts(self, text: str, free_text: bool = False) -> tuple[str, dict[str, int]]:
        """Real values -> tokens, returning (redacted_text, counts_by_kind)."""
        extra = None
        if self._custom_patterns:
            extra = self.scan_custom_terms(text)
        if free_text and self.ner is not None:
            pattern = self.token_pattern()
            tokens = [(m.start(), m.end()) for m in pattern.finditer(text)] if pattern else []
            codes = self.codes()
            # never let NER re-redact pieces of existing tokens ("Ayp8" in "First_Ayp8 Last_Ayp8")
            extra = (extra or []) + [s for s in self.ner.find(text)
                     if not any(a < s.end and s.start < b for a, b in tokens) and s.value.lower() not in codes]
        if self.profile is not None:
            pattern = self.token_pattern()
            tokens = [(m.start(), m.end()) for m in pattern.finditer(text)] if pattern else []
            prof_spans = [s for s in self.profile.scan_text(text)
                          if not any(a < s.end and s.start < b for a, b in tokens)]
            extra = (extra or []) + prof_spans
        if self.quasi_mode == "redact":
            # rare values, and common values in a rare combination on the same line (city +
            # job title of one person); no person group: shared values must not link people
            extra = (extra or []) + [dataclasses.replace(s, group=None) for s in self.known.find_quasi(text)] \
                + [s for combo, _ in self.known.quasi_combos(text) for s in combo]
        spans = [s for s in detect(text, self.known, self.vault.is_token, extra) if not self.pseudonym_piece(s)]
        if self.profile is not None:
            spans = [s for s in spans if s.priority >= 10 or not self.profile.should_preserve_value(s.kind, s.value)]
        if not spans:
            return text, {}
        out, pos = [], 0
        counts: dict[str, int] = {}
        for s in spans:
            out.append(text[pos:s.start])
            out.append(self.vault.token_for(s.kind, s.value, s.group))
            counts[s.kind] = counts.get(s.kind, 0) + 1
            pos = s.end
        out.append(text[pos:])
        return "".join(out), counts

    def redact(self, text: str, free_text: bool = False) -> str:
        """Real values -> tokens. `free_text` also runs the optional NER layer
        (messages and tool results; never system prompts or tool schemas)."""
        out, _ = self.redact_with_counts(text, free_text=free_text)
        return out

    def pseudonym_piece(self, span) -> bool:
        """A phone-pattern hit that is (part of) one of our own phone pseudonyms: a model
        searching LIKE '%408-555-0133%' for +1-408-555-0133. Re-redacting it would mint a
        second pseudonym for the first one's digits. Seeded values are never skipped."""
        if span.kind != "phone" or span.priority >= 10:
            return False
        if self._phone_pieces[0] != self.vault.version:
            self._phone_pieces = (self.vault.version, {re.sub(r"\D", "", t)[-10:] for t in self.vault._by_token
                                                       if PHONE_TOKEN.fullmatch(t)})
        return re.sub(r"\D", "", span.value)[-10:] in self._phone_pieces[1]

    # -- token -> real ---------------------------------------------------
    def token_pattern(self) -> TokenPattern | None:
        if hasattr(self.vault, "refresh"):
            self.vault.refresh()  # tokens other processes (hooks) allocated
        if len(self.vault._by_token) < self._tokens.count:  # tokens dropped (key rotation): start over
            self._tokens = TokenPattern()
        tp = self._tokens
        if tp.count != len(self.vault._by_token):  # the vault grows in insertion order
            with self._tokens_lock:
                new = list(itertools.islice(self.vault._by_token, tp.count, None))
                if new:
                    tp.grow(new)
        return tp if tp.count else None

    def tokens_in(self, text: str) -> set[str]:
        pattern = self.token_pattern()
        return set(pattern.findall(text)) if pattern else set()

    def rehydrate(self, text: str, only: Iterable[str] | None = None) -> str:
        pattern = self.token_pattern()
        if pattern is None:
            return text
        allowed = set(only) if only is not None else None

        def sub(m) -> str:
            tok = m.group()
            if allowed is not None and tok not in allowed:
                return tok
            return self.vault.value_for(tok) or tok

        return pattern.sub(sub, text)

    # -- fragments ---------------------------------------------------------
    def codes(self) -> dict[str, list[str]]:
        """person code (lower-case) -> that person's real values."""
        key = (self.vault.version, len(self.known))
        if self._codes_version != key:
            by_group: dict[str, list[str]] = {}
            for value, (_, group) in self.known._entries.items():
                if group:
                    by_group.setdefault(group, []).append(value)
            out: dict[str, set[str]] = {}
            for tok, value in self.vault.tokens().items():
                m = TOKEN_CODE.match(tok)
                if m:
                    vals = out.setdefault((m.group(1) or m.group(2)).lower(), set())
                    vals.add(value)
                    vals.update(by_group.get(self.vault._group_of.get(tok) or "", []))
            self._codes = {c: sorted(v, key=len, reverse=True) for c, v in out.items()}
            self._codes_version = key
        return self._codes

    def code_tokens(self, code: str) -> list[str]:
        """The tokens that actually exist for a person code (for messages to the model)."""
        out = []
        for tok in self.vault.tokens():
            m = TOKEN_CODE.match(tok)
            if m and (m.group(1) or m.group(2)).lower() == code:
                out.append(tok)
        return sorted(out, key=len)

    def fragments(self, text: str) -> list[tuple[int, int, str]]:
        """Bare person codes used *outside* a whole token, e.g. LIKE '%mz5z%'.
        They can never match real data, so callers must not run them silently."""
        codes = self.codes()
        if not codes:
            return []
        pattern = self.token_pattern()
        whole = [(m.start(), m.end()) for m in pattern.finditer(text)] if pattern else []
        out = []
        for m in re.finditer(r"(?<![A-Za-z0-9])([A-Za-z2-9]{4,6})(?![A-Za-z0-9])", text):
            code = m.group(1).lower()
            if code in codes and not any(a <= m.start() < b for a, b in whole):
                out.append((m.start(), m.end(), code))
        return out

    # -- structured data -------------------------------------------------
    def redact_json(self, obj: Any) -> Any:
        return _walk(obj, self.redact)

    def rehydrate_json(self, obj: Any, only: Iterable[str] | None = None) -> Any:
        only = set(only) if only is not None else None
        return _walk(obj, lambda s: self.rehydrate(s, only))


def _walk(obj: Any, fn) -> Any:
    if isinstance(obj, str):
        return fn(obj)
    if isinstance(obj, list):
        return [_walk(v, fn) for v in obj]
    if isinstance(obj, dict):
        return {fn(k): _walk(v, fn) for k, v in obj.items()}
    return obj
