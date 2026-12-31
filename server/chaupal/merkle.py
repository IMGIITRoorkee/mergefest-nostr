"""The Merkle tree of RFC 6962, for the public log of official posts.

A tree is given as the list of its leaf hashes, oldest first. Nothing here reads
or writes the database.

- ``root`` is the one hash that stands for the whole list.
- ``inclusion_proof`` shows that a leaf is in a tree.
- ``consistency_proof`` shows that a tree still starts with an older, smaller one.

The two ``verify_`` functions follow RFC 9162 (sections 2.1.3.2 and 2.1.4.2).
They need only the proof and the roots, not the list.
"""

from hashlib import sha256


def leaf_hash(data: bytes) -> bytes:
    # The 0x00 and 0x01 prefixes stop a leaf from passing as a pair of hashes.
    return sha256(b"\x00" + data).digest()


def node_hash(left: bytes, right: bytes) -> bytes:
    return sha256(b"\x01" + left + right).digest()


def _split(size: int) -> int:
    """The largest power of two smaller than ``size`` (at least 2)."""
    return 1 << ((size - 1).bit_length() - 1)


def root(leaves: list[bytes]) -> bytes:
    if not leaves:
        return sha256(b"").digest()
    if len(leaves) == 1:
        return leaves[0]
    k = _split(len(leaves))
    return node_hash(root(leaves[:k]), root(leaves[k:]))


def inclusion_proof(leaves: list[bytes], index: int) -> list[bytes]:
    if not 0 <= index < len(leaves):
        raise ValueError("no leaf at that index")
    if len(leaves) == 1:
        return []
    k = _split(len(leaves))
    if index < k:
        return [*inclusion_proof(leaves[:k], index), root(leaves[k:])]
    return [*inclusion_proof(leaves[k:], index - k), root(leaves[:k])]


def consistency_proof(leaves: list[bytes], old_size: int) -> list[bytes]:
    """Proof that the first ``old_size`` leaves are unchanged. Empty when
    ``old_size`` is 0 or the whole tree, as there is nothing to show."""
    if not 0 <= old_size <= len(leaves):
        raise ValueError("the old tree can't be bigger than this one")
    if old_size == 0:
        return []
    return _subproof(leaves, old_size, True)


def _subproof(leaves: list[bytes], old_size: int, whole: bool) -> list[bytes]:
    if old_size == len(leaves):
        # The verifier already has this hash if it's the old root itself.
        return [] if whole else [root(leaves)]
    k = _split(len(leaves))
    if old_size <= k:
        return [*_subproof(leaves[:k], old_size, whole), root(leaves[k:])]
    return [*_subproof(leaves[k:], old_size - k, False), root(leaves[:k])]


def verify_inclusion(
    leaf: bytes, index: int, size: int, proof: list[bytes], expected_root: bytes
) -> bool:
    if not 0 <= index < size:
        return False
    node, last, result = index, size - 1, leaf
    for sibling in proof:
        if last == 0:
            return False
        if node & 1 or node == last:
            result = node_hash(sibling, result)
            while not node & 1 and node:
                node, last = node >> 1, last >> 1
        else:
            result = node_hash(result, sibling)
        node, last = node >> 1, last >> 1
    return last == 0 and result == expected_root


def verify_consistency(
    old_size: int, new_size: int, old_root: bytes, new_root: bytes, proof: list[bytes]
) -> bool:
    if not 0 <= old_size <= new_size:
        return False
    if old_size == 0:
        return not proof and old_root == root([])
    if old_size == new_size:
        return not proof and old_root == new_root
    if not proof:
        return False
    if old_size & (old_size - 1) == 0:
        proof = [old_root, *proof]
    node, last = old_size - 1, new_size - 1
    while node & 1:
        node, last = node >> 1, last >> 1
    old = new = proof[0]
    for sibling in proof[1:]:
        if last == 0:
            return False
        if node & 1 or node == last:
            old = node_hash(sibling, old)
            new = node_hash(sibling, new)
            while not node & 1 and node:
                node, last = node >> 1, last >> 1
        else:
            new = node_hash(new, sibling)
        node, last = node >> 1, last >> 1
    return last == 0 and old == old_root and new == new_root
