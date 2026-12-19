"""NIP-01 reference links and test metadata."""

from __future__ import annotations

import pytest

NIP01_URL = (
    "https://github.com/nostr-protocol/nips/blob/98b57cf3e76f5de64a563350d437328e5d7a8f73/01.md"
)


def nip01_link(line: int) -> str:
    return f"{NIP01_URL}#L{line}"


def nip01(*lines: int):
    """Attach the exact NIP-01 spec line numbers checked by a conformance test."""
    if not lines:
        raise ValueError("at least one NIP-01 line number is required")
    return pytest.mark.nip01(lines=list(lines))
