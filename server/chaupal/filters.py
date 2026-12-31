"""Filters: how a client says which events it wants (NIP-01).

    {"kinds": [1], "authors": ["<pubkey>"], "#t": ["quiz"], "since": 1765000000, "limit": 20}

An event matches a filter if it passes every condition the filter has. A REQ can send
several filters, and an event that matches any one of them is sent.
"""

import re
import sqlite3
import threading
from functools import lru_cache

from .events import fits_sqlite, is_int, is_text

_FORWARD_PREFIX = re.compile(r"^(?:fwd|fw|forwarded)\s*:\s*", re.IGNORECASE)
_NIP50_EXTENSION = re.compile(
    r"(?:^|\s)(?:include|domain|language|sentiment|nsfw):[^\s]+", re.IGNORECASE
)
_STOPWORDS = frozenset(
    {
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "by",
        "for",
        "from",
        "in",
        "is",
        "it",
        "of",
        "on",
        "or",
        "that",
        "the",
        "this",
        "to",
        "was",
        "with",
    }
)

# The kinds the feed shows. Only their text is indexed, so a search finds nothing else.
SEARCHABLE_KINDS = (1, 1068, 30023, 31922, 31923)
MAX_SEARCH_CHARS = 1000
# Each search filter is a separate query on the event loop.
MAX_SEARCH_FILTERS = 2
# A search uses at most this many of its words.
MAX_SEARCH_WORDS = 64

# Use SQLite's tokenizers so live matching and the stored FTS index share word boundaries,
# Unicode handling, and Porter stemming.
_TOKENIZER_LOCK = threading.Lock()
_TOKENIZER_DB = sqlite3.connect(":memory:", check_same_thread=False)
_TOKENIZER_DB.executescript(
    """
    CREATE VIRTUAL TABLE raw_tok USING fts5(
        c, tokenize="unicode61 categories 'L* N* M*'"
    );
    CREATE VIRTUAL TABLE raw_tok_v USING fts5vocab(raw_tok, instance);
    CREATE VIRTUAL TABLE stem_tok USING fts5(
        c, tokenize="porter unicode61 categories 'L* N* M*'"
    );
    CREATE VIRTUAL TABLE stem_tok_v USING fts5vocab(stem_tok, instance);
    """
)


def fts_tokens(text: str, *, stem: bool = True) -> tuple[str, ...]:
    """Tokenize text using the same FTS5 tokenizers as the stored search index."""
    table = "stem_tok" if stem else "raw_tok"
    vocab = "stem_tok_v" if stem else "raw_tok_v"
    with _TOKENIZER_LOCK:
        _TOKENIZER_DB.execute(f"DELETE FROM {table}")
        _TOKENIZER_DB.execute(f"INSERT INTO {table} VALUES (?)", (text,))
        rows = _TOKENIZER_DB.execute(f"SELECT term FROM {vocab} ORDER BY offset").fetchall()
    return tuple(row[0] for row in rows)


def normalize_search_text(text: str) -> str:
    """Strip forwarding prefixes, NIP-50 extension pairs, and extra whitespace."""
    cleaned = text.strip()
    while True:
        updated = _FORWARD_PREFIX.sub("", cleaned).strip()
        if updated == cleaned:
            break
        cleaned = updated
    return re.sub(r"\s+", " ", _NIP50_EXTENSION.sub(" ", cleaned)).strip()


# Only searches are cached. Posts can be 64 KB each, so caching them would use too much memory.
@lru_cache(maxsize=128)
def search_query_tokens(text: str) -> tuple[str, ...]:
    """Return raw FTS terms for MATCH; the indexed Porter tokenizer stems them once."""
    normalized = normalize_search_text(text)
    words = [word for word in fts_tokens(normalized, stem=False) if word not in _STOPWORDS]
    return tuple(dict.fromkeys(words))[:MAX_SEARCH_WORDS]


@lru_cache(maxsize=128)
def search_tokens(text: str) -> tuple[str, ...]:
    """Extract deduplicated meaningful stemmed tokens for NIP-50 overlap counting."""
    words = search_query_tokens(text)
    return tuple(dict.fromkeys(fts_tokens(" ".join(words), stem=True))) if words else ()


def required_search_hits(token_count: int) -> int:
    """Minimum matching tokens required; stricter on short queries."""
    if token_count <= 0:
        return 0
    if token_count <= 2:
        return token_count
    if token_count == 3:
        return 2
    if token_count == 4:
        return 3
    return max(3, (token_count + 1) // 2)


# One entry: broadcast() checks one post against every filter before it takes the next.
@lru_cache(maxsize=1)
def _content_tokens(content: str) -> frozenset[str]:
    return frozenset(fts_tokens(content, stem=True))


class SearchFilter(dict):
    """A search filter with its words already split, so live matching doesn't redo it."""

    def __init__(self, filter_: dict):
        super().__init__(filter_)
        self.tokens = search_tokens(filter_["search"])


def prepare_filter(filter_: dict) -> dict:
    return SearchFilter(filter_) if "search" in filter_ else filter_


def matches_search(query: str, content: str, tokens: tuple[str, ...] | None = None) -> bool:
    """Return True if content shares enough meaningful FTS5 tokens with query."""
    if tokens is None:
        tokens = search_tokens(query)
    if not tokens:
        return False
    content_tokens = _content_tokens(content)
    hits = sum(token in content_tokens for token in tokens)
    return hits >= required_search_hits(len(tokens))


def check_filter(filter_: object) -> str | None:
    """Return None if the filter is usable, or a short reason why it isn't."""
    if not isinstance(filter_, dict):
        return "each filter must be an object"
    for key, value in filter_.items():
        if key in ("ids", "authors"):
            if not isinstance(value, list) or not all(is_text(v) for v in value):
                return f"{key} must be a list of strings"
        elif key == "kinds":
            if not isinstance(value, list) or not all(is_int(v) for v in value):
                return "kinds must be a list of numbers"
            if not all(fits_sqlite(v) for v in value):
                return "kinds has a number that is too big"
        elif key in ("since", "until", "limit"):
            if not is_int(value) or value < 0:
                return f"{key} must be a number of 0 or more"
            if not fits_sqlite(value):
                return f"{key} is too big"
        elif key == "search":
            if not is_text(value):
                return "search must be a string"
            if len(value) > MAX_SEARCH_CHARS:
                return f"search must be at most {MAX_SEARCH_CHARS} characters"
        elif _is_tag_key(key):
            if not isinstance(value, list) or not all(is_text(v) for v in value):
                return f"{key} must be a list of strings"
        else:
            return f"unknown filter field: {key}"
    return None


def matches(filter_: dict, event: dict) -> bool:
    if "ids" in filter_ and event["id"] not in filter_["ids"]:
        return False
    if "authors" in filter_ and event["pubkey"] not in filter_["authors"]:
        return False
    if "kinds" in filter_ and event["kind"] not in filter_["kinds"]:
        return False
    if "since" in filter_ and event["created_at"] < filter_["since"]:
        return False
    if "until" in filter_ and event["created_at"] > filter_["until"]:
        return False
    if "search" in filter_:
        if event["kind"] not in SEARCHABLE_KINDS:
            return False
        tokens = getattr(filter_, "tokens", None)
        if not matches_search(filter_["search"], event.get("content", ""), tokens):
            return False
    for key, wanted in filter_.items():
        if _is_tag_key(key):
            letter = key[1]
            values = {tag[1] for tag in event["tags"] if len(tag) >= 2 and tag[0] == letter}
            if not values.intersection(wanted):
                return False
    return True


def matches_any(filters: list[dict], event: dict) -> bool:
    return any(matches(f, event) for f in filters)


def is_tag_letter(name: str) -> bool:
    return len(name) == 1 and name.isascii() and name.isalpha()


def _is_tag_key(key: str) -> bool:
    # Tag filters are "#" plus a single letter, like "#e", "#p" or "#t".
    return key.startswith("#") and is_tag_letter(key[1:])
