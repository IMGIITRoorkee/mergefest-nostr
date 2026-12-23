from chaupal.events import sign_event

DAY = 24 * 60 * 60


def test_trending_ranks_by_distinct_authors(store, new_key, monkeypatch):
    monkeypatch.setattr(store, "now", lambda: 10_000_000)
    spammer = new_key()
    alice = new_key()
    bob = new_key()

    for i in range(10):
        store.add_event(
            sign_event(spammer, 1, f"spam {i}", [["t", "freefood"]], created_at=9_999_000 + i)
        )
    store.add_event(sign_event(alice, 1, "quiz 1", [["t", "quiz"]], created_at=9_999_100))
    store.add_event(sign_event(bob, 1, "quiz 2", [["t", "quiz"]], created_at=9_999_200))

    assert store.trending_tags() == [
        {"tag": "quiz", "count": 2},
        {"tag": "freefood", "count": 1},
    ]


def test_trending_excludes_hidden_reports_and_banned_keys(store, new_key, monkeypatch):
    monkeypatch.setattr(store, "now", lambda: 10_000_000)
    alice = new_key()
    bob = new_key()
    carol = new_key()

    hidden = sign_event(alice, 1, "hidden post", [["t", "secret"]], created_at=9_999_000)
    store.add_event(hidden)
    store.set_hidden(hidden["id"], True)

    report = sign_event(
        bob,
        1984,
        "report",
        [["e", hidden["id"], "spam"], ["p", hidden["pubkey"]], ["t", "reporttag"]],
        created_at=9_999_100,
    )
    store.add_event(report)

    banned = sign_event(carol, 1, "banned post", [["t", "bannedtag"]], created_at=9_999_200)
    store.add_event(banned)
    store.add_member(banned["pubkey"], "carol")
    store.ban_member("carol")

    visible = sign_event(alice, 1, "visible", [["t", "campus"]], created_at=9_999_300)
    store.add_event(visible)

    assert store.trending_tags() == [{"tag": "campus", "count": 1}]


def test_trending_merges_case_insensitively(store, new_key, monkeypatch):
    monkeypatch.setattr(store, "now", lambda: 10_000_000)
    alice = new_key()
    bob = new_key()

    store.add_event(sign_event(alice, 1, "upper", [["t", "Quiz"]], created_at=9_999_000))
    store.add_event(sign_event(bob, 1, "lower", [["t", "quiz"]], created_at=9_999_100))

    assert store.trending_tags() == [{"tag": "quiz", "count": 2}]


def test_trending_seven_day_boundary(store, new_key, monkeypatch):
    now = 10_000_000
    monkeypatch.setattr(store, "now", lambda: now)
    alice = new_key()
    bob = new_key()

    too_old = sign_event(alice, 1, "old", [["t", "tooold"]], created_at=now - 7 * DAY - 1)
    on_edge = sign_event(bob, 1, "edge", [["t", "onedge"]], created_at=now - 7 * DAY)
    store.add_event(too_old)
    store.add_event(on_edge)

    assert store.trending_tags() == [{"tag": "onedge", "count": 1}]


def test_trending_endpoint_and_cache(client, store, new_key, monkeypatch):
    now = 10_000_000
    monkeypatch.setattr(store, "now", lambda: now)
    alice = new_key()

    store.add_event(sign_event(alice, 1, "first", [["t", "first"]], created_at=now - 10))
    resp1 = client.get("/api/trending")
    assert resp1.status_code == 200
    assert resp1.json() == {"tags": [{"tag": "first", "count": 1}]}

    # Within the cache window, new posts don't invalidate immediately.
    store.add_event(sign_event(new_key(), 1, "second", [["t", "second"]], created_at=now - 5))
    resp2 = client.get("/api/trending")
    assert resp2.json() == {"tags": [{"tag": "first", "count": 1}]}

    # After cache TTL expires, the new tag appears.
    now += 61
    resp3 = client.get("/api/trending")
    assert resp3.json() == {
        "tags": [
            {"tag": "first", "count": 1},
            {"tag": "second", "count": 1},
        ]
    }


def test_trending_counts_only_posts_and_calendar_events(store, new_key, monkeypatch):
    monkeypatch.setattr(store, "now", lambda: 10_000_000)
    alice = new_key()
    bob = new_key()

    # Profile (0), reaction (7), and bookmark list (10003) should not trend.
    store.add_event(
        sign_event(alice, 0, '{"name":"alice"}', [["t", "profileonly"]], created_at=9_999_000)
    )
    store.add_event(sign_event(alice, 7, "+", [["t", "likeonly"]], created_at=9_999_100))
    store.add_event(sign_event(alice, 10003, "", [["t", "bookmarkonly"]], created_at=9_999_200))

    # Kind 1 posts, kind 1068 polls, and kind 31922/31923 calendar events should count.
    carol = new_key()
    store.add_event(sign_event(alice, 1, "post", [["t", "campus"]], created_at=9_999_300))
    store.add_event(
        sign_event(
            bob,
            31923,
            "quiz",
            [["d", "quiz-1"], ["title", "Quiz"], ["start", "10000100"], ["t", "campus"]],
            created_at=9_999_400,
        )
    )
    store.add_event(
        sign_event(
            carol,
            1068,
            "Best mess?",
            [["option", "a", "Rajma"], ["option", "b", "Chole"], ["t", "polltag"]],
            created_at=9_999_500,
        )
    )

    assert store.trending_tags() == [
        {"tag": "campus", "count": 2},
        {"tag": "polltag", "count": 1},
    ]


def test_trending_excludes_hidden_calendar_slots(store, new_key, monkeypatch):
    monkeypatch.setattr(store, "now", lambda: 10_000_000)
    club = new_key()

    cal = sign_event(
        club,
        31923,
        "hidden event",
        [["d", "fest-1"], ["title", "Fest"], ["start", "10000100"], ["t", "fest"]],
        created_at=9_999_000,
    )
    store.add_event(cal)
    assert store.trending_tags() == [{"tag": "fest", "count": 1}]

    assert store.set_hidden(cal["id"], True)
    assert store.trending_tags() == []

    # Replacing the calendar event keeps the slot hidden, so it still must not count.
    cal_v2 = sign_event(
        club,
        31923,
        "updated hidden event",
        [["d", "fest-1"], ["title", "Fest v2"], ["start", "10000100"], ["t", "fest"]],
        created_at=9_999_100,
    )
    store.add_event(cal_v2)
    assert store.trending_tags() == []

    assert store.set_hidden(cal_v2["id"], False)
    assert store.trending_tags() == [{"tag": "fest", "count": 1}]
