import pytest

from chaupal import merkle

SIZES = range(21)
LEAVES = [merkle.leaf_hash(f"post {i}".encode()) for i in SIZES]

# The test values used by Certificate Transparency for RFC 6962.
CT_INPUTS = [
    "",
    "00",
    "10",
    "2021",
    "3031",
    "40414243",
    "5051525354555657",
    "606162636465666768696a6b6c6d6e6f",
]


def simple_root(leaves):
    """A second way to get the root, to check the real one against: keep one
    hash per full subtree, as when counting in binary."""
    stack = []
    for leaf in leaves:
        stack.append((1, leaf))
        while len(stack) > 1 and stack[-2][0] == stack[-1][0]:
            (size, right), (_, left) = stack.pop(), stack.pop()
            stack.append((size * 2, merkle.node_hash(left, right)))
    if not stack:
        return merkle.root([])
    result = stack.pop()[1]
    while stack:
        result = merkle.node_hash(stack.pop()[1], result)
    return result


def test_matches_the_certificate_transparency_values():
    leaves = [merkle.leaf_hash(bytes.fromhex(data)) for data in CT_INPUTS]
    assert merkle.root([]).hex() == (
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    )
    assert merkle.root(leaves).hex() == (
        "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328"
    )


@pytest.mark.parametrize("size", SIZES)
def test_root(size):
    assert merkle.root(LEAVES[:size]) == simple_root(LEAVES[:size])


@pytest.mark.parametrize("size", SIZES)
def test_every_inclusion_proof(size):
    leaves = LEAVES[:size]
    expected = merkle.root(leaves)
    for index, leaf in enumerate(leaves):
        proof = merkle.inclusion_proof(leaves, index)
        assert merkle.verify_inclusion(leaf, index, size, proof, expected)
        # Another leaf, another place, or a changed proof must not pass.
        other = merkle.leaf_hash(b"not logged")
        assert not merkle.verify_inclusion(other, index, size, proof, expected)
        assert not merkle.verify_inclusion(leaf, index + 1, size, proof, expected)
        assert not merkle.verify_inclusion(leaf, index, size, [*proof, other], expected)
        for i in range(len(proof)):
            wrong = [*proof[:i], other, *proof[i + 1 :]]
            assert not merkle.verify_inclusion(leaf, index, size, wrong, expected)
            assert not merkle.verify_inclusion(leaf, index, size, proof[:i], expected)


@pytest.mark.parametrize("new_size", SIZES)
def test_every_consistency_proof(new_size):
    leaves = LEAVES[:new_size]
    new_root = merkle.root(leaves)
    other = merkle.leaf_hash(b"not logged")
    for old_size in range(new_size + 1):
        old_root = merkle.root(leaves[:old_size])
        proof = merkle.consistency_proof(leaves, old_size)
        assert merkle.verify_consistency(old_size, new_size, old_root, new_root, proof)
        assert not merkle.verify_consistency(old_size, new_size, other, new_root, proof)
        if old_size:
            assert not merkle.verify_consistency(old_size, new_size, old_root, other, proof)
        for i in range(len(proof)):
            wrong = [*proof[:i], other, *proof[i + 1 :]]
            assert not merkle.verify_consistency(old_size, new_size, old_root, new_root, wrong)


@pytest.mark.parametrize("size", range(2, 21))
def test_a_changed_removed_or_moved_entry_is_noticed(size):
    old = LEAVES[:size]
    newer = LEAVES[: size + 1]
    changed = [merkle.leaf_hash(b"edited"), *newer[1:]]
    removed = newer[1:]
    moved = [newer[1], newer[0], *newer[2:]]
    for tampered in (changed, removed, moved):
        proof = merkle.consistency_proof(tampered, size)
        assert not merkle.verify_consistency(
            size, len(tampered), merkle.root(old), merkle.root(tampered), proof
        )


def test_proofs_stay_small_for_100_000_posts():
    leaves = [merkle.leaf_hash(i.to_bytes(4, "big")) for i in range(100_000)]
    assert len(merkle.inclusion_proof(leaves, 0)) <= 17
    assert len(merkle.consistency_proof(leaves, 65_535)) <= 18


def test_refuses_sizes_that_make_no_sense():
    with pytest.raises(ValueError):
        merkle.inclusion_proof(LEAVES[:3], 3)
    with pytest.raises(ValueError):
        merkle.consistency_proof(LEAVES[:3], 4)
