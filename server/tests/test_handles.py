import pytest

from chaupal.handles import lookalike


@pytest.mark.parametrize(
    ("handle", "protected"),
    [
        ("rad1o", "radio"),
        ("radio0", "radioo"),
        ("c1ub", "club"),
        ("quizciub", "quizclub"),
        ("qulz-c1ub", "quizclub"),
        ("milestone", "mllestone"),
        ("ga2ette", "gazette"),
        ("ch3ss", "chess"),
        ("m4ths", "maths"),
        ("ch355club", "chessclub"),
        ("physics-dep7", "physics.dept"),
        ("8ooks", "books"),
        ("rn4ths", "maths"),
        ("labs", "lab5"),
    ],
)
def test_lookalikes(handle, protected):
    assert lookalike(handle, protected)
    assert lookalike(protected, handle)


@pytest.mark.parametrize(
    ("handle", "protected"),
    [
        ("lab6", "labs"),
        ("lab9", "labs"),
        ("lab6", "lab9"),
        ("lab5", "lab9"),
        ("maths-dept", "maths-department"),
        ("quizclub2", "quizclub"),
        ("physics-dept", "physics-department"),
    ],
)
def test_distinct_handles(handle, protected):
    assert not lookalike(handle, protected)
