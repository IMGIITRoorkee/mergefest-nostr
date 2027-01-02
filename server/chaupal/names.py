"""Decide whether a profile name could pass for an official account's.

Handles only have plain letters and digits. A profile name can have any character, so two
names are compared by what a reader would take them for, not by their code points.
"""

import json
import unicodedata

from .handles import shapes

# Letters of other alphabets that are drawn like a Latin letter, from UTS #39 confusables.txt
# 18.0.0. NFKC has already turned full-width, bold and circled letters into plain ones.
_LOOKS_LATIN = str.maketrans(
    {
        **dict(zip("АВЕЅІЈКМНОРСТУХ", "abesijkmhopctyx", strict=True)),
        **dict(zip("авеѕіјкмнорстухԁԛԝ", "abesijkmhopctyxdqw", strict=True)),
        **dict(zip("ΑΒΕΖΗΙΚΜΝΟΡΤΥΧ", "abezhikmnoptyx", strict=True)),
        **dict(zip("αεικνορτυ", "aeikvoptu", strict=True)),
        "ı": "i",
        "ɑ": "a",
        "ɡ": "g",
    }
)

# Embeddings, overrides and isolates: they make text read in the other direction.
_REVERSING = frozenset("\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069")

# Marks that read as the verified tick beside a handle.
_TICKS = frozenset("✓✔✅☑🗸🗹√")

# Words that add nothing to a name except a claim to be the real account.
_FILLER = frozenset({"official", "verified", "real", "the"})

NAME_FIELDS = ("name", "display_name", "displayName")


def profile_names(content: object) -> list[str]:
    """The names in a kind 0 event's content. Empty if it isn't JSON or a name isn't text."""
    try:
        data = json.loads(content) if isinstance(content, str) else None
    except ValueError:
        return []
    if not isinstance(data, dict):
        return []
    return [data[field] for field in NAME_FIELDS if isinstance(data.get(field), str)]


def forbidden_characters(name: str) -> str | None:
    """Why no member can use this name, whoever else is on the relay."""
    if _TICKS.intersection(name):
        return "a name can't have a tick in it, because it looks like the verified mark"
    if _REVERSING.intersection(name):
        return "a name can't have characters that reverse the direction of text"
    return None


def skeleton(name: str) -> str:
    """What is left of a name when everything a reader wouldn't notice is taken out.

    Two names with the same skeleton pass for each other. Invisible characters and accents on
    Latin letters are dropped, spaces and punctuation only separate words, and the words in
    _FILLER are left out. Marks on other scripts stay, since a Hindi name is spelt with them.
    """
    text = unicodedata.normalize("NFKC", name).translate(_LOOKS_LATIN).casefold()
    words, word, after_latin = [], [], False
    for char in unicodedata.normalize("NFD", text):
        category = unicodedata.category(char)
        if category == "Cf" or (category == "Mn" and after_latin):
            continue
        if char.isalnum() or category.startswith("M"):
            word.append(char)
            after_latin = char.isascii() if char.isalnum() else after_latin
            continue
        after_latin = False
        if word:
            words.append("".join(word))
            word = []
    if word:
        words.append("".join(word))
    return shapes("".join(w for w in words if w not in _FILLER))
