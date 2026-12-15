"""Comparison rules for self-service signup against protected handles."""

# ASCII shapes from UTS #39 confusables.txt 18.0.0: m/rn, 0/O, and 1/l.
# Handles are lowercase, so use o for O. Keep digits as direct pairs to avoid
# making i and l equivalent through 1. The other pairs cover common leetspeak.
_SHAPES = str.maketrans({"-": None, "_": None, ".": None, "m": "rn"})
_DIGIT_LOOKALIKES = {
    "0": "o",
    "1": "il",
    "2": "z",
    "3": "e",
    "4": "a",
    "5": "s",
    "7": "t",
    "8": "b",
}


def lookalike(handle: str, protected: str) -> bool:
    left = handle.translate(_SHAPES)
    right = protected.translate(_SHAPES)
    return len(left) == len(right) and all(
        a == b or b in _DIGIT_LOOKALIKES.get(a, "") or a in _DIGIT_LOOKALIKES.get(b, "")
        for a, b in zip(left, right, strict=True)
    )
