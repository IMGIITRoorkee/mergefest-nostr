"""Comparison rules for self-service signup against protected handles."""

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


def shapes(text: str) -> str:
    """Fold the characters people swap for each other, so lookalikes compare equal."""
    return text.translate(_SHAPES)


def lookalike(handle: str, protected: str) -> bool:
    return shapes(handle) == shapes(protected)
