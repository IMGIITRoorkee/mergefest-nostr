from datetime import datetime, timedelta, timezone

from chaupal.calendar import build_ics, escape_text, fold_line
from chaupal.events import public_key, sign_event

IST = timezone(timedelta(hours=5, minutes=30))


def _unfold(ics: str) -> str:
    return ics.replace("\r\n ", "")


def test_calendar_feed_both_kinds_and_india_time(client, store, new_key):
    secret = new_key()
    pubkey = public_key(secret)
    store.add_member(pubkey, "quizclub", "club")

    # 6:00 pm IST on 2026-12-18 == 12:30 UTC on 2026-12-18
    start_ts = int(datetime(2026, 12, 18, 18, 0, tzinfo=IST).timestamp())
    end_ts = start_ts + 3600
    timed = sign_event(
        secret,
        31923,
        "Bring a pen, no phones.",
        [
            ["d", "friday-quiz"],
            ["title", "General Quiz, Round 1; Finals"],
            ["start", str(start_ts)],
            ["end", str(end_ts)],
            ["location", "LHC, Room 101"],
        ],
        created_at=1765000000,
    )
    whole_day = sign_event(
        secret,
        31922,
        "Annual fest",
        [
            ["d", "thomso-day"],
            ["title", "Campus Fest"],
            ["start", "2026-12-20"],
        ],
        created_at=1765000010,
    )
    store.add_event(timed)
    store.add_event(whole_day)

    response = client.get("/calendar/quizclub.ics")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/calendar")

    unfolded = _unfold(response.text)
    assert "DTSTART:20261218T123000Z" in unfolded
    assert "DTEND:20261218T133000Z" in unfolded
    assert "SUMMARY:General Quiz\\, Round 1\\; Finals" in unfolded
    assert "LOCATION:LHC\\, Room 101" in unfolded

    # Whole-day end date in RFC 5545 is exclusive (+1 day when omitted).
    assert "DTSTART;VALUE=DATE:20261220" in unfolded
    assert "DTEND;VALUE=DATE:20261221" in unfolded
    assert "SUMMARY:Campus Fest" in unfolded


def test_editing_event_updates_feed_without_duplicate(client, store, new_key):
    secret = new_key()
    pubkey = public_key(secret)
    store.add_member(pubkey, "quizclub", "club")

    start_ts = int(datetime(2026, 12, 18, 18, 0, tzinfo=IST).timestamp())
    original = sign_event(
        secret,
        31923,
        "Old description",
        [["d", "quiz-1"], ["title", "Quiz v1"], ["start", str(start_ts)], ["location", "LHC"]],
        created_at=1765000100,
    )
    edited = sign_event(
        secret,
        31923,
        "Updated description",
        [["d", "quiz-1"], ["title", "Quiz v2"], ["start", str(start_ts)], ["location", "MAC"]],
        created_at=1765000200,
    )
    assert store.add_event(original) is True
    assert store.add_event(edited) is True

    response = client.get("/calendar/quizclub.ics")
    unfolded = _unfold(response.text)
    assert unfolded.count("BEGIN:VEVENT") == 1
    assert "SUMMARY:Quiz v2" in unfolded
    assert "LOCATION:MAC" in unfolded
    assert "Quiz v1" not in unfolded


def test_broken_or_out_of_range_start_or_end_is_skipped(client, store, new_key):
    secret = new_key()
    pubkey = public_key(secret)
    store.add_member(pubkey, "astroclub", "club")

    broken_events = [
        sign_event(
            secret,
            31922,
            "No start tag",
            [["d", "bad-1"], ["title", "Broken Event 1"]],
            created_at=1765000100,
        ),
        sign_event(
            secret,
            31922,
            "Invalid date",
            [["d", "bad-2"], ["title", "Broken Event 2"], ["start", "not-a-date"]],
            created_at=1765000101,
        ),
        sign_event(
            secret,
            31923,
            "Invalid timestamp",
            [["d", "bad-3"], ["title", "Broken Event 3"], ["start", "abc"]],
            created_at=1765000102,
        ),
        sign_event(
            secret,
            31923,
            "Out of range start timestamp",
            [["d", "bad-4"], ["title", "Broken Event 4"], ["start", "999999999999"]],
            created_at=1765000103,
        ),
        sign_event(
            secret,
            31922,
            "Out of range whole-day start",
            [["d", "bad-5"], ["title", "Broken Event 5"], ["start", "9999-12-31"]],
            created_at=1765000104,
        ),
        sign_event(
            secret,
            31923,
            "Out of range end timestamp",
            [
                ["d", "bad-6"],
                ["title", "Broken Event 6"],
                ["start", "1765000000"],
                ["end", "999999999999"],
            ],
            created_at=1765000105,
        ),
        sign_event(
            secret,
            31922,
            "Out of range end date",
            [
                ["d", "bad-7"],
                ["title", "Broken Event 7"],
                ["start", "2026-12-25"],
                ["end", "9999-12-31"],
            ],
            created_at=1765000106,
        ),
    ]
    valid = sign_event(
        secret,
        31922,
        "Valid event",
        [["d", "good-1"], ["title", "Stargazing Night"], ["start", "2026-12-25"]],
        created_at=1765000107,
    )
    for ev in [*broken_events, valid]:
        store.add_event(ev)

    response = client.get("/calendar/astroclub.ics")
    assert response.status_code == 200
    unfolded = _unfold(response.text)
    assert unfolded.count("BEGIN:VEVENT") == 1
    assert "SUMMARY:Stargazing Night" in unfolded
    assert "Broken Event" not in unfolded


def test_escaping_and_75_byte_folding_for_hindi_title():
    hindi_title = (
        "\u0935\u093e\u0930\u094d\u0937\u093f\u0915 \u0938\u093e\u0902\u0938\u094d\u0915\u0943"
        "\u0924\u093f\u0915 \u092e\u0939\u094b\u0924\u094d\u0938\u0935 \u090f\u0935\u0902 "
        "\u092a\u094d\u0930\u0936\u094d\u0928\u094b\u0924\u094d\u0924\u0930\u0940 \u092a\u094d"
        "\u0930\u0924\u093f\u092f\u094b\u0917\u093f\u0924\u093e \u2014 \u092d\u093e\u0930\u0924"
        "\u0940\u092f \u092a\u094d\u0930\u094c\u0926\u094d\u092f\u094b\u0917\u093f\u0915\u0940 "
        "\u0938\u0902\u0938\u094d\u0925\u093e\u0928 \u0930\u0941\u0921\u093c\u0915\u0940"
    )
    ics = build_ics(
        [
            {
                "id": "1" * 64,
                "pubkey": "a" * 64,
                "created_at": 1765000000,
                "kind": 31922,
                "tags": [["d", "hindi-fest"], ["title", hindi_title], ["start", "2026-12-22"]],
                "content": "Line 1, with comma; and backslash \\ and\nLine 2",
                "sig": "0" * 128,
            }
        ],
        calendar_name="\u091a\u094c\u092a\u093e\u0932 \u0915\u0948\u0932\u0947\u0902\u0921\u0930",
    )

    for raw_line in ics.split("\r\n"):
        assert len(raw_line.encode("utf-8")) <= 75

    unfolded = _unfold(ics)
    assert f"SUMMARY:{hindi_title}" in unfolded
    assert "DESCRIPTION:Line 1\\, with comma\\; and backslash \\\\ and\\nLine 2" in unfolded
    assert escape_text("a,b;c\\d\ne") == "a\\,b\\;c\\\\d\\ne"
    assert fold_line("\u0905" * 40).encode("utf-8").decode("utf-8")


def test_calendar_unknown_member_returns_404(client):
    assert client.get("/calendar/nonexistent.ics").status_code == 404
