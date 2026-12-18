from chaupal.filters import check_filter, matches

EVENT = {
    "id": "1" * 64,
    "pubkey": "a" * 64,
    "created_at": 1000,
    "kind": 1,
    "tags": [["t", "quiz"], ["p", "b" * 64]],
    "content": "Quiz on Friday",
    "sig": "0" * 128,
}


def test_empty_filter_matches_everything():
    assert matches({}, EVENT)


def test_each_field():
    assert matches({"ids": ["1" * 64]}, EVENT)
    assert not matches({"ids": ["2" * 64]}, EVENT)
    assert matches({"authors": ["a" * 64, "c" * 64]}, EVENT)
    assert not matches({"authors": ["c" * 64]}, EVENT)
    assert matches({"kinds": [0, 1]}, EVENT)
    assert not matches({"kinds": [0]}, EVENT)


def test_since_and_until_include_the_edges():
    assert matches({"since": 1000, "until": 1000}, EVENT)
    assert not matches({"since": 1001}, EVENT)
    assert not matches({"until": 999}, EVENT)


def test_tag_filters():
    assert matches({"#t": ["quiz", "astro"]}, EVENT)
    assert not matches({"#t": ["mess"]}, EVENT)
    assert matches({"#p": ["b" * 64]}, EVENT)
    assert not matches({"#e": ["1" * 64]}, EVENT)


def test_every_condition_must_pass():
    assert not matches({"kinds": [1], "#t": ["mess"]}, EVENT)


def test_check_filter():
    assert check_filter({"kinds": [1], "#t": ["quiz"], "limit": 10}) is None
    assert check_filter({"kinds": [1], "search": "quiz"}) is None
    assert check_filter({"search": 123}) == "search must be a string"
    assert check_filter([]) == "each filter must be an object"
    assert check_filter({"kinds": ["1"]}) == "kinds must be a list of numbers"
    assert check_filter({"limit": -1}) == "limit must be a number of 0 or more"
    assert check_filter({"colour": "blue"}) == "unknown filter field: colour"


def test_search_filter_matching():
    quiz_post = {
        **EVENT,
        "content": "General quiz this Friday, 6 pm, LHC. Teams of two, no registration.",
    }
    meera_post = {
        **EVENT,
        "content": "Anyone up for the quiz on Friday? Need a teammate.",
    }
    maths_post = {
        **EVENT,
        "content": (
            "The mid-sem schedule is unchanged. Please ignore the screenshot going "
            "around that says it was postponed: it did not come from this office."
        ),
    }
    hindi_post = {
        **EVENT,
        "content": "मिड-सेम परीक्षा स्थगित नहीं हुई है। कृपया अफवाहों पर ध्यान न दें।",
    }

    assert matches({"search": "General quiz this Friday, 6 pm, LHC."}, quiz_post)
    assert matches({"search": "Fwd:   general   quiz   this Friday"}, quiz_post)
    assert matches({"search": "General quiz this Saturday, 6 pm, LHC"}, quiz_post)
    assert matches({"search": "Mid-sem postponed to Monday. Official."}, maths_post)
    assert matches({"search": "Maths mid-sem postponed to Monday. Official."}, maths_post)
    assert matches({"search": "mid sem postponing"}, maths_post)

    # Short query tightening: "Friday is a holiday" must not match Friday quiz posts.
    assert not matches({"search": "Friday is a holiday"}, quiz_post)
    assert not matches({"search": "Friday is a holiday"}, meera_post)
    assert not matches({"search": "Free pizza in the hostel mess tomorrow"}, quiz_post)

    # Hindi matching and non-matching.
    assert matches({"search": "मिड-सेम परीक्षा सोमवार को रद्द"}, hindi_post)
    assert not matches({"search": "आज रात मेस में राजमा चावल"}, hindi_post)

    # Text with no searchable words must never match.
    for empty in ("", "   ", "???", "...", "Fwd:   ", "the and of", "🔥🎉"):
        assert not matches({"search": empty}, quiz_post)
