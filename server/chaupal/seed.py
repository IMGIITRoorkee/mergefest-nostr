"""Fill a local database with made-up members and posts, so there's something to look at.

    python -m chaupal.seed            # adds the sample data
    python -m chaupal.seed --reset    # deletes the database first

Everything here is invented. Never put real people's names, enrolment numbers or keys
in this file.
"""

import argparse
import json
import os
import secrets
import sqlite3
import time
from contextlib import closing
from datetime import date, datetime, timedelta, timezone

from . import migrations
from .config import Settings
from .events import sign_event
from .polls import POLL, VOTE
from .store import Store

IST = timezone(timedelta(hours=5, minutes=30))

# handle, role, display name, about
MEMBERS = [
    (
        "maths-dept",
        "department",
        "Department of Mathematics",
        "Notices from the department office.",
    ),
    ("quizclub", "club", "Quiz Club", "Quizzes every other Friday. Everyone welcome."),
    ("astroclub", "club", "Astronomy Club", "Night sky sessions on the roof when it's clear."),
    ("neem-bhawan", "bhawan", "Neem Bhawan", "Mess menus, sports and bhawan news."),
    ("meera", "student", "Meera", "2nd year. Likes quizzes and long walks."),
    ("dev", "student", "Dev", "1st year. Still learning where everything is."),
]

# handle, minutes ago, text, tags
POSTS = [
    (
        "maths-dept",
        30,
        "The mid-sem schedule is unchanged. Please ignore the screenshot going "
        "around that says it was postponed: it did not come from this office.",
        [["t", "midsem"]],
    ),
    (
        "quizclub",
        90,
        "General quiz this Friday, 6 pm, LHC. Teams of two, no registration.",
        [["t", "quiz"]],
    ),
    ("neem-bhawan", 180, "Tonight's dinner: rajma chawal, jeera aloo and kheer.", [["t", "mess"]]),
    ("meera", 200, "Anyone up for the quiz on Friday? Need a teammate.", []),
    (
        "astroclub",
        600,
        "Clear skies tonight. Meet at the roof at 9 pm, bring a jacket.",
        [["t", "astro"]],
    ),
    ("dev", 900, "How do I get from the hospital to the library? Asking for a friend (me).", []),
]


def sample_events() -> list[tuple[str, int, str, list[list[str]]]]:
    """Build made-up NIP-52 events (kinds 31922 and 31923) relative to today in IST."""
    today_ist = datetime.now(IST).date()
    days_until_friday = (4 - today_ist.weekday()) % 7 or 7
    friday = today_ist + timedelta(days=days_until_friday)
    quiz_start = int(datetime(friday.year, friday.month, friday.day, 18, 0, tzinfo=IST).timestamp())
    quiz_end = quiz_start + 90 * 60

    fest_start: date = today_ist + timedelta(days=10)
    fest_end_exclusive: date = fest_start + timedelta(days=2)

    return [
        (
            "quizclub",
            31923,
            "Teams of two, no registration required. Doors close at 6:05 pm.",
            [
                ["d", "general-quiz-friday"],
                ["title", "General Quiz"],
                ["start", str(quiz_start)],
                ["end", str(quiz_end)],
                ["start_tzid", "Asia/Kolkata"],
                ["location", "LHC"],
                ["t", "quiz"],
            ],
        ),
        (
            "neem-bhawan",
            31922,
            "Inter-bhawan cultural and sports weekend at Neem Bhawan.",
            [
                ["d", "neem-utsav"],
                ["title", "Neem Utsav"],
                ["start", fest_start.isoformat()],
                ["end", fest_end_exclusive.isoformat()],
                ["location", "Neem Bhawan Lawns"],
                ["t", "fest"],
            ],
        ),
    ]


def seed(store: Store) -> dict[str, str]:
    """Add the sample data. Returns each handle's secret key (hex)."""
    keys = {}
    now = int(time.time())
    for handle, role, name, about in MEMBERS:
        secret = secrets.token_hex(32)
        profile = sign_event(secret, 0, _profile(name, about), created_at=now - 24 * 60 * 60)
        store.add_member(profile["pubkey"], handle, role)
        store.add_event(profile)
        keys[handle] = secret

    for handle, minutes_ago, text, tags in POSTS:
        store.add_event(sign_event(keys[handle], 1, text, tags, now - minutes_ago * 60))

    for idx, (handle, kind, text, tags) in enumerate(sample_events()):
        store.add_event(sign_event(keys[handle], kind, text, tags, now - (idx + 1) * 60))

    lunch = sign_event(
        keys["neem-bhawan"],
        POLL,
        "What should we serve on Sunday?",
        [
            ["option", "rice", "Biryani"],
            ["option", "paneer", "Paneer"],
            ["polltype", "singlechoice"],
            ["endsAt", str(now + 86400)],
        ],
        now - 30,
    )
    store.add_event(lunch)
    quiz = sign_event(
        keys["quizclub"],
        POLL,
        "Which rounds should we include in the quiz?",
        [
            ["option", "music", "Music"],
            ["option", "sport", "Sport"],
            ["polltype", "multiplechoice"],
            ["endsAt", str(now - 60)],
        ],
        now - 300,
    )
    store.add_event(quiz)
    for handle, choices in [("meera", ["music", "sport"]), ("dev", ["music"])]:
        tags = [["e", quiz["id"]], *[["response", choice] for choice in choices]]
        store.add_event(sign_event(keys[handle], VOTE, "", tags, now - 120))

    return keys


def _profile(name: str, about: str) -> str:
    return json.dumps({"name": name, "about": about})


def main() -> None:
    parser = argparse.ArgumentParser(description="Add made-up members and posts.")
    parser.add_argument("--reset", action="store_true", help="delete the database first")
    args = parser.parse_args()

    settings = Settings.from_env()
    path = settings.db_path
    try:
        if os.path.exists(path) and os.path.getsize(path):
            with closing(sqlite3.connect(path)) as db:
                migrations.check_version(migrations.version(db))
            if args.reset:
                os.remove(path)
        if not os.path.exists(path) or not os.path.getsize(path):
            migrations.migrate(path)
        store = Store(path)
    except (migrations.SchemaError, sqlite3.Error) as error:
        raise SystemExit(str(error)) from None
    if store.members():
        raise SystemExit(
            f"{settings.db_path} already has members. Run with --reset to start again."
        )
    keys = seed(store)
    store.close()

    events = sample_events()
    print(
        f"Added {len(MEMBERS)} members, {len(POSTS)} posts, {len(events)} events and 2 polls "
        f"to {settings.db_path}."
    )
    print("To post as one of them, paste their key into the web app's 'I have a key' box:")
    for handle, secret in keys.items():
        print(f"  {handle:<12} {secret}")


if __name__ == "__main__":
    main()
