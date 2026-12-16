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


def test_broken_or_missing_start_is_skipped(client, store, new_key):
    secret = new_key()
    pubkey = public_key(secret)
    store.add_member(pubkey, "astroclub", "club")

    missing_start = sign_event(
        secret,
        31922,
        "No start tag",
        [["d", "bad-1"], ["title", "Broken Event 1"]],
        created_at=1765000100,
    )
    bad_date = sign_event(
        secret,
        31922,
        "Invalid date",
        [["d", "bad-2"], ["title", "Broken Event 2"], ["start", "not-a-date"]],
        created_at=1765000101,
    )
    bad_ts = sign_event(
        secret,
        31923,
        "Invalid timestamp",
        [["d", "bad-3"], ["title", "Broken Event 3"], ["start", "abc"]],
        created_at=1765000102,
    )
    valid = sign_event(
        secret,
        31922,
        "Valid event",
        [["d", "good-1"], ["title", "Stargazing Night"], ["start", "2026-12-25"]],
        created_at=1765000103,
    )
    for ev in (missing_start, bad_date, bad_ts, valid):
        store.add_event(ev)

    response = client.get("/calendar/astroclub.ics")
    assert response.status_code == 200
    unfolded = _unfold(response.text)
    assert unfolded.count("BEGIN:VEVENT") == 1
    assert "SUMMARY:Stargazing Night" in unfolded
    assert "Broken Event" not in unfolded


def test_escaping_and_75_byte_folding_for_hindi_title():
    hindi_title = "वार्षिक सांस्कृतिक महोत्सव एवं प्रश्नोत्तरी प्रतियोगिता — भारतीय प्रौद्योगिकी संस्थान रुड़की"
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
        calendar_name="चौपाल कैलेंडर",
    )

    for raw_line in ics.split("\r\n"):
        assert len(raw_line.encode("utf-8")) <= 75

    unfolded = _unfold(ics)
    assert f"SUMMARY:{hindi_title}" in unfolded
    assert "DESCRIPTION:Line 1\\, with comma\\; and backslash \\\\ and\\nLine 2" in unfolded
    assert escape_text("a,b;c\\d\ne") == "a\\,b\\;c\\\\d\\ne"
    assert fold_line("अ" * 40).encode("utf-8").decode("utf-8")


def test_calendar_unknown_member_returns_404(client):
    assert client.get("/calendar/nonexistent.ics").status_code == 404
