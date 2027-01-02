import json

import pytest

from chaupal.events import public_key, sign_event
from chaupal.names import forbidden_characters, profile_names, skeleton

MATHS = "Department of Mathematics"

# Each of these passes for the maths department, the quiz club, Neem Bhawan or a reserved handle.
REFUSED = [
    "Department of Mathematics",
    "department of mathematics",
    "DEPARTMENT OF MATHEMATICS",
    "Department  of   Mathematics ",
    "Department-of-Mathematics",
    "Department of Mathematics.",
    "Dераrtmеnt оf Mаthеmаtiсs",
    "Dεpartmεnt οf Mathεmatics",
    "Depart\u200bment of Mathe\u2060matics",
    "Department\u00a0of\u3000Mathematics",
    "Dépärtmènt of Mathématics",
    "Ｄｅｐａｒｔｍｅｎｔ ｏｆ Ｍａｔｈｅｍａｔｉｃｓ",
    "𝐃𝐞𝐩𝐚𝐫𝐭𝐦𝐞𝐧𝐭 𝐨𝐟 𝐌𝐚𝐭𝐡𝐞𝐦𝐚𝐭𝐢𝐜𝐬",
    "Departrnent of Mathernatics",
    "Department 0f Mathemat1cs",
    "The Department of Mathematics",
    "Department of Mathematics (Official)",
    "Verified Department of Mathematics",
    "maths-dept",
    "Maths Dept",
    "Quiz Club",
    "Qu1z C1ub",
    "quizclub",
    "Neem Bhawan",
    "गणित विभाग",
    "गणित  वि\u200dभाग",
    "Dean",
    "dean.",
]

# No member may use these, whoever else is on the relay.
FORBIDDEN = [
    "Dev ✓",
    "Dev ✔",
    "✅ Dev",
    "Dev ☑",
    "Dev √",
    "\u202escitamehtaM fo tnemtrapeD",
    "Dev\u2066\u2069",
]

ALLOWED = [
    "Dev",
    "Meera Nair",
    "Maths Lover",
    "Mathematics",
    "Department",
    "Department of Physics",
    "Department of Mathematics, 2nd year",
    "Maths Department fan",
    "I love the Department of Mathematics",
    "Quiz Club volunteer",
    "Quiz",
    "Neem",
    "Bhawan",
    "Neem Bhawan resident",
    "गणित",
    "विभाग",
    "देव शर्मा",
    "क्ष\u200dत्रिय",
    "कर्\u200dम",
    "शिव\u200cकुमार",
    "José",
    "Zoë O'Neill-Smith",
    "李小龙",
    "Dev 🚀",
    "D.",
    "dean's list",
    "",
    "   ",
    "🚀",
]


@pytest.fixture
def officials(store, new_key):
    """A department with an English and a Hindi name, a club, a bhawan and a reserved handle."""
    keys = {}
    for handle, role, names in [
        ("maths-dept", "department", {"name": MATHS, "display_name": "गणित विभाग"}),
        ("quizclub", "club", {"name": "Quiz Club"}),
        ("neem-bhawan", "bhawan", {}),
    ]:
        keys[handle] = new_key()
        store.add_member(public_key(keys[handle]), handle, role)
        if names:
            event = sign_event(keys[handle], 0, json.dumps(names), created_at=1000)
            assert store.add_event(event)
    store.reserve_handle("dean")
    return keys


_clock = iter(range(2000, 10**9))


def profile(secret, name, **fields):
    """A profile newer than every one made before it, so it replaces the member's last one."""
    content = json.dumps({"name": name, **fields}, ensure_ascii=False)
    return sign_event(secret, 0, content, created_at=next(_clock))


def reply(app, event):
    """The relay's answer to a client that sends this event."""
    return app.state.relay.accept_event(event, client=object())


@pytest.fixture
def post(app, monkeypatch):
    monkeypatch.setattr(app.state.relay, "rate_limit", lambda client, pubkey: None)
    # Nothing is subscribed here, and waking the feed needs a running event loop.
    monkeypatch.setattr(app.state.relay, "wake", lambda: None)
    return lambda event: reply(app, event)


def test_the_lists_are_long_enough():
    assert len(REFUSED) >= 15 and len(FORBIDDEN) + len(REFUSED) >= 15 and len(ALLOWED) >= 15


@pytest.mark.parametrize("name", REFUSED)
def test_a_name_that_passes_for_an_official_account_is_refused(post, officials, member_key, name):
    accepted, reason = post(profile(member_key, name))
    assert not accepted
    assert reason.startswith("blocked: that name looks like ")
    assert "official account" in reason or "reserved" in reason


@pytest.mark.parametrize("name", FORBIDDEN)
def test_a_name_with_a_tick_or_reversed_text_is_refused(post, member_key, name):
    accepted, reason = post(profile(member_key, name))
    assert not accepted
    assert reason.startswith("blocked: a name can't have ")


@pytest.mark.parametrize("name", ALLOWED)
def test_an_ordinary_name_is_saved(post, store, officials, member_key, name):
    event = profile(member_key, name)
    assert post(event) == (True, "")
    assert store.has_event(event["id"])


def test_the_reason_names_the_official_account(post, officials, member_key):
    assert post(profile(member_key, "Dераrtmеnt оf Mаthеmаtiсs")) == (
        False,
        "blocked: that name looks like @maths-dept, which is an official account here. "
        "Please choose a different name",
    )
    assert post(profile(member_key, "Dean"))[1].startswith(
        "blocked: that name looks like a reserved name"
    )


def test_the_relay_answers_with_ok_false(client, officials, member_key):
    event = profile(member_key, MATHS)
    with client.websocket_connect("/") as ws:
        ws.send_text(json.dumps(["EVENT", event]))
        ok = json.loads(ws.receive_text())
    assert ok[:3] == ["OK", event["id"], False]
    assert ok[3].startswith("blocked: that name looks like @maths-dept")


def test_every_name_field_is_checked(post, officials, member_key):
    assert not post(profile(member_key, "Dev", display_name=MATHS))[0]
    assert not post(profile(member_key, "Dev", displayName="Quiz Club"))[0]
    assert not post(profile(member_key, "Dev", display_name="Dev ✓"))[0]


def test_an_official_account_keeps_and_changes_its_own_name(post, officials):
    maths = officials["maths-dept"]
    assert post(profile(maths, MATHS, about="Room 204"))[0]
    assert post(profile(maths, "Maths Dept"))[0]
    assert post(profile(maths, "Department of Mathematics, IIT Roorkee"))[0]
    assert post(profile(officials["neem-bhawan"], "Neem Bhawan"))[0]


def test_an_official_account_cannot_take_another_ones_name(post, officials):
    accepted, reason = post(profile(officials["quizclub"], MATHS))
    assert not accepted and "@maths-dept" in reason
    assert not post(profile(officials["maths-dept"], "Dean"))[0]
    assert not post(profile(officials["maths-dept"], "Maths ✓"))[0]


def test_a_name_is_free_again_when_the_official_account_changes_it(post, officials, member_key):
    assert post(profile(officials["quizclub"], "Quizzing Society"))[0]
    assert post(profile(member_key, "Quiz Club fan"))[0]
    assert not post(profile(member_key, "Quizzing Society"))[0]
    # The handle stays protected whatever the profile says.
    assert not post(profile(member_key, "Quiz Club"))[0]


@pytest.mark.parametrize(
    "content",
    [
        "",
        "not json",
        "{",
        "[]",
        '"Department of Mathematics"',
        "null",
        "42",
        '{"name": 42}',
        '{"name": null}',
        '{"name": ["Department of Mathematics"]}',
        '{"name": {"first": "Dev"}}',
        '{"name": true, "display_name": 3.5}',
        '{"about": "no name"}',
    ],
)
def test_a_profile_that_is_not_json_or_has_no_text_name_is_saved(
    post, store, officials, member_key, content
):
    event = sign_event(member_key, 0, content)
    assert post(event) == (True, "")
    assert store.has_event(event["id"])
    assert store.misleading_names() == []


def test_other_kinds_are_not_checked(post, officials, member_key):
    assert post(sign_event(member_key, 1, json.dumps({"name": MATHS})))[0]
    assert post(sign_event(member_key, 1, MATHS))[0]


def test_a_saved_profile_sent_again_is_still_a_duplicate(post, store, officials, member_key):
    event = profile(member_key, MATHS)
    assert store.add_event(event)
    assert post(event) == (True, "duplicate: already have this event")


def test_profiles_from_the_backup_relay_are_kept(app, store, officials, member_key):
    event = profile(member_key, MATHS)
    assert app.state.relay.accept_event(event) == (True, "")
    assert store.misleading_names() == [public_key(member_key)]


def test_a_profile_saved_before_the_rule_is_listed_as_misleading(store, officials, member_key):
    assert store.add_event(profile(member_key, "Dераrtmеnt оf Mаthеmаtiсs"))
    assert store.misleading_names() == [public_key(member_key)]


def test_a_profile_saved_before_the_club_registered_is_listed(store, new_key, member_key):
    assert store.add_event(profile(member_key, "Chess Club"))
    assert store.misleading_names() == []
    store.add_member(public_key(new_key()), "chessclub", "club")
    assert store.misleading_names() == [public_key(member_key)]


def test_a_saved_tick_is_listed_and_official_accounts_are_not(store, officials, member_key):
    assert store.add_event(profile(member_key, "Meera ✓"))
    assert store.misleading_names() == [public_key(member_key)]


def test_a_fixed_name_is_no_longer_listed(post, store, officials, member_key):
    assert store.add_event(sign_event(member_key, 0, json.dumps({"name": MATHS}), created_at=1000))
    assert store.misleading_names() == [public_key(member_key)]
    assert post(profile(member_key, "Meera"))[0]
    assert store.misleading_names() == []


def test_members_api_marks_misleading_names(client, store, officials, member_key, new_key):
    other = new_key()
    store.add_member(public_key(other), "dev")
    assert store.add_event(profile(member_key, MATHS))
    assert store.add_event(profile(other, "Dev"))
    members = {m["handle"]: m for m in client.get("/api/members").json()["members"]}
    assert members["meera"] == {
        "pubkey": public_key(member_key),
        "handle": "meera",
        "role": "student",
        "name_hidden": True,
    }
    assert members["dev"] == {"pubkey": public_key(other), "handle": "dev", "role": "student"}
    assert "name_hidden" not in members["maths-dept"]


def test_members_api_checks_again_after_a_while(app, client, store, officials, member_key):
    clock = [1000.0]
    store.now = lambda: clock[0]

    def hidden():
        members = client.get("/api/members").json()["members"]
        return [m["handle"] for m in members if m.get("name_hidden")]

    assert hidden() == []
    assert store.add_event(profile(member_key, MATHS))
    assert hidden() == []
    clock[0] += 30
    assert hidden() == ["meera"]


@pytest.mark.parametrize(
    ("first", "second"),
    [
        ("Quiz Club", "quiz-club"),
        ("Quiz Club", "QUIZ  CLUB!"),
        ("Quiz Club", "Quіz Сlub"),
        ("Quiz Club", "The Official Quiz Club"),
        ("Quiz Club", "Q\u200bu\u200ci\u200dz Club"),
        ("गणित विभाग", "गणित\u200dविभाग"),
    ],
)
def test_names_that_read_the_same_have_one_skeleton(first, second):
    assert skeleton(first) == skeleton(second)


@pytest.mark.parametrize(
    ("first", "second"),
    [
        ("Quiz Club", "Quiz Club 2"),
        ("कमल", "कमला"),
        ("राम", "रमा"),
        ("Maths", "Math"),
    ],
)
def test_different_names_have_different_skeletons(first, second):
    assert skeleton(first) != skeleton(second)


def test_names_with_nothing_to_compare_have_an_empty_skeleton():
    assert skeleton("") == skeleton("🚀 ✨") == skeleton("the official") == ""


def test_profile_names_reads_only_text_names():
    assert profile_names('{"name": "A", "display_name": "B", "displayName": 1}') == ["A", "B"]
    assert profile_names("nope") == profile_names("[1]") == profile_names(None) == []


def test_forbidden_characters_allows_joiners_and_marks():
    assert forbidden_characters("क्ष\u200dत्रिय \u200e\u200f") is None
    assert forbidden_characters("Dev ✓")
