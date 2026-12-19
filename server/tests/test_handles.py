import pytest

from chaupal.handles import display_name_problem, lookalike

PROTECTED_NAMES = [
    "Department of Mathematics",
    "mathsdept",
    "Physics Club",
    "physicsclub",
    "Cautley Bhawan",
    "cautleybhawan",
    "admin",
    "moderator",
]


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


@pytest.mark.parametrize(
    "name",
    [
        "Department of Mathematics",
        "department of mathematics",
        "Department   of   Mathematics",
        "Dep\u0430rtment of M\u0430thematics",  # Cyrillic 'а'
        "Departm\u0435nt of Math\u0435matics",  # Cyrillic 'е'
        "Department \u03bff Mathematics",  # Greek 'ο'
        "Department\u200bof Mathematics",  # Zero-width space
        "Department of Mathematics\u202e",  # Right-to-left override
        "D\uff45partment of Mathematics",  # Fullwidth 'ｅ'
        "Dev \u2713",  # Checkmark tick
        "Maths Fan \u2714",  # Heavy checkmark
        "Meera \u2705",  # Green check emoji
        "Dev \u2611",  # Ballot box with check
        "Physics C1ub",  # Digit 1 for l
        "Phys1cs Club",  # Digit 1 for i
        "Cautley.Bhawan",  # Dot separator
        "Cautley_Bhawan",  # Underscore separator
        "4dmin",  # Digit 4 for a
    ],
)
def test_display_names_refused(name):
    assert display_name_problem(name, PROTECTED_NAMES) is not None


@pytest.mark.parametrize(
    "name",
    [
        "Maths Lover",
        "Aarav Sharma",
        "Meera Patel",
        "Dev",
        "Priya Verma",
        "Physics Enthusiast",
        "Cautley Resident",
        "Club Captain",
        "Math Geek 42",
        "Rohan Gupta",
        "\u0930\u093e\u0939\u0941\u0932",  # राहुल (Hindi)
        "\u0915\u094d\u200d\u0937",  # क्ष with ZWJ (Hindi)
        "\u0936\u094d\u200c\u0930\u0940",  # श्‌री with ZWNJ (Hindi)
        "\u0928\u092e\u0938\u094d\u0924\u0947 \u0926\u094b\u0938\u094d\u0924",  # नमस्ते दोस्त
        "Ananya Nair",
        "Kabir Joshi",
        "Vikram Singh",
        "Sneha Iyer",
    ],
)
def test_display_names_allowed(name):
    assert display_name_problem(name, PROTECTED_NAMES) is None


@pytest.mark.parametrize(
    "name",
    [
        "Quiz Club",
        "Quiz\u3164Club",
        "Quiz\u115fClub",
        "Quiz\u1160Club",
        "Quiz\uffa0Club",
        "Dev \u2713",
        "Dev \U0001f5f9",
        "Dev \U0001f5f8",
        "admin",
    ],
)
def test_blank_fillers_and_ticks_refused(name):
    assert display_name_problem(name, ["Quiz Club", "admin"]) is not None


def test_exact_match_only_allows_suffix():
    assert display_name_problem("Quiz Club Official", ["Quiz Club"]) is None
