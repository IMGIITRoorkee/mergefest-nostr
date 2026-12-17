"""Comparison rules for self-service signup and profile display names."""

import re
import unicodedata

# ASCII shapes from UTS #39 confusables.txt 18.0.0: m/rn, 0/O, and 1/l.
# Group i, l and 1 together and fold common digit substitutions for comparison.
_SHAPES = str.maketrans(
    {
        "-": None,
        "_": None,
        ".": None,
        "m": "rn",
        "l": "i",
        "0": "o",
        "1": "i",
        "2": "z",
        "3": "e",
        "4": "a",
        "5": "s",
        "7": "t",
        "8": "b",
    }
)

# Common cross-script homoglyphs (Cyrillic, Greek, etc.) folded to ASCII.
_HOMOGLYPHS = str.maketrans(
    {
        # Cyrillic lowercase
        "\u0430": "a",  # а
        "\u0435": "e",  # е
        "\u043e": "o",  # о
        "\u0440": "p",  # р
        "\u0441": "c",  # с
        "\u0443": "y",  # у
        "\u0445": "x",  # х
        "\u0456": "i",  # і
        "\u0458": "j",  # ј
        "\u0455": "s",  # ѕ
        "\u04bb": "h",  # һ
        "\u04cf": "i",  # ӏ
        "\u0432": "b",  # в
        "\u043c": "m",  # м
        "\u043d": "h",  # н
        "\u0442": "t",  # т
        "\u043a": "k",  # к
        # Cyrillic uppercase
        "\u0410": "a",  # А
        "\u0412": "b",  # В
        "\u0415": "e",  # Е
        "\u041a": "k",  # К
        "\u041c": "m",  # М
        "\u041d": "h",  # Н
        "\u041e": "o",  # О
        "\u0420": "p",  # Р
        "\u0421": "c",  # С
        "\u0422": "t",  # Т
        "\u0425": "x",  # Х
        "\u0406": "i",  # І
        "\u0408": "j",  # Ј
        "\u0405": "s",  # Ѕ
        # Greek
        "\u03b1": "a",  # α
        "\u03bf": "o",  # ο
        "\u03c1": "p",  # ρ
        "\u03b5": "e",  # ε
        "\u03b9": "i",  # ι
        "\u03ba": "k",  # κ
        "\u03bd": "v",  # ν
        "\u03c4": "t",  # τ
        "\u03c5": "u",  # υ
        "\u03c7": "x",  # χ
        "\u0391": "a",  # Α
        "\u0392": "b",  # Β
        "\u0395": "e",  # Ε
        "\u0396": "z",  # Ζ
        "\u0397": "h",  # Η
        "\u0399": "i",  # Ι
        "\u039a": "k",  # Κ
        "\u039c": "m",  # Μ
        "\u039d": "n",  # Ν
        "\u039f": "o",  # Ο
        "\u03a1": "p",  # Ρ
        "\u03a4": "t",  # Τ
        "\u03a5": "y",  # Υ
        "\u03a7": "x",  # Χ
    }
)

# Characters people use to fake a verification tick in their display name.
_FAKE_TICKS = frozenset("✓✔☑✅🗹🗸⍻✓✗")

# Bidirectional controls that can reverse or hide text direction.
_BIDI_CHARS = frozenset(
    {
        "\u061c",  # Arabic Letter Mark
        "\u200e",  # LRM
        "\u200f",  # RLM
        "\u202a",  # LRE
        "\u202b",  # RLE
        "\u202c",  # PDF
        "\u202d",  # LRO
        "\u202e",  # RLO
        "\u2066",  # LRI
        "\u2067",  # RLI
        "\u2068",  # FSI
        "\u2069",  # PDI
    }
)

# Zero-width joiners that Indic scripts (e.g. Hindi) legitimately need.
_JOINERS = frozenset({"\u200c", "\u200d"})

# Hangul/blank fillers that render as whitespace but have Unicode category Lo.
_BLANK_FILLERS = frozenset({"\u115f", "\u1160", "\u3164", "\uffa0"})

_SEPARATOR_RE = re.compile(r"[\s._-]+")


def lookalike(handle: str, protected: str) -> bool:
    return handle.translate(_SHAPES) == protected.translate(_SHAPES)


def _is_indic(char: str) -> bool:
    code = ord(char)
    return 0x0900 <= code <= 0x0D7F


def _is_disallowed_invisible(name: str, index: int) -> bool:
    ch = name[index]
    if ch in _BIDI_CHARS or ch in _BLANK_FILLERS:
        return True
    if ch in _JOINERS:
        # Keep ZWJ/ZWNJ only when attached to an Indic character (e.g. Hindi).
        prev_indic = index > 0 and _is_indic(name[index - 1])
        next_indic = index + 1 < len(name) and _is_indic(name[index + 1])
        return not (prev_indic or next_indic)
    cat = unicodedata.category(ch)
    return cat in ("Cf", "Cc") and ch not in ("\n", "\r", "\t")


def normalize_display_name(name: str) -> str:
    """Fold Unicode, homoglyphs, spaces, and separators into a comparable skeleton."""
    # NFKC turns fullwidth, mathematical bold/italic, and compatibility forms into plain text.
    text = unicodedata.normalize("NFKC", name)
    # Strip combining marks (accents) after NFD decomposition for Latin lookalikes.
    text = "".join(
        ch for ch in unicodedata.normalize("NFD", text) if unicodedata.category(ch) != "Mn"
    )
    cleaned = []
    for ch in text:
        if ch in _BIDI_CHARS or ch in _BLANK_FILLERS:
            continue
        cat = unicodedata.category(ch)
        if cat in ("Cf", "Cc"):
            continue
        cleaned.append(ch)
    folded = "".join(cleaned).lower().translate(_HOMOGLYPHS)
    folded = _SEPARATOR_RE.sub("", folded)
    # Keep only letters and digits for the skeleton comparison.
    alnum = "".join(ch for ch in folded if ch.isalnum())
    return alnum.translate(_SHAPES)


def display_name_problem(name: str, protected_names: list[str]) -> str | None:
    """Return a human-readable reason if a profile name is misleading, else None."""
    if any(ch in _FAKE_TICKS for ch in name):
        return "display name cannot contain verification tick symbols"

    for i, _ch in enumerate(name):
        if _is_disallowed_invisible(name, i):
            return "display name cannot contain invisible or text-reversing characters"

    candidate = normalize_display_name(name)
    if not candidate:
        return None

    for protected in protected_names:
        target = normalize_display_name(protected)
        if target and candidate == target:
            return "display name is reserved or too similar to an official account"

    return None
