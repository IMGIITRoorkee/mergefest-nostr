from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from noticeboard import create_app

NOTICE = {
    "department": "maths-dept",
    "title": "Tutorial moved",
    "text": "Tutorial 5 is in room 102.",
    "pdf": "https://notices.example/tutorial-5.pdf",
    "time": "2026-12-14T10:00:00+05:30",
}


@pytest.fixture
def board():
    return TestClient(create_app())


def notices(board):
    return board.get("/notices").json()["notices"]


def test_samples_are_complete_and_have_unique_ids(board):
    samples = notices(board)
    assert samples
    assert all(set(n) == {"id", "department", "title", "text", "pdf", "time"} for n in samples)
    assert len({n["id"] for n in samples}) == len(samples)


def test_samples_are_the_same_after_a_restart(board):
    # A sample that changed by itself would look like an edit to the bridge.
    assert notices(board) == notices(TestClient(create_app()))


def test_added_notice_is_served(board):
    response = board.post("/notices", json=NOTICE)
    assert response.status_code == 201
    added = response.json()
    assert added == {**NOTICE, "id": added["id"]}
    assert notices(board)[-1] == added


def test_added_notices_get_different_ids(board):
    first = board.post("/notices", json=NOTICE).json()
    second = board.post("/notices", json=NOTICE).json()
    assert first["id"] != second["id"]


def test_time_defaults_to_now_and_pdf_to_none(board):
    short = {key: NOTICE[key] for key in ("department", "title", "text")}
    added = board.post("/notices", json=short).json()
    assert added["pdf"] is None
    posted = datetime.fromisoformat(added["time"].replace("Z", "+00:00"))
    assert abs((datetime.now(posted.tzinfo) - posted).total_seconds()) < 60


def test_edit_replaces_the_notice_in_place(board):
    before = notices(board)
    edited = {**NOTICE, "title": "Tutorial cancelled"}
    response = board.put(f"/notices/{before[0]['id']}", json=edited)
    assert response.status_code == 200
    assert notices(board) == [{**edited, "id": before[0]["id"]}, *before[1:]]


def test_edit_without_a_time_keeps_the_old_one(board):
    added = board.post("/notices", json=NOTICE).json()
    edit = {key: NOTICE[key] for key in ("department", "title", "text")}
    assert board.put(f"/notices/{added['id']}", json=edit).json()["time"] == NOTICE["time"]


def test_editing_an_unknown_notice_is_refused(board):
    before = notices(board)
    assert board.put("/notices/nope", json=NOTICE).status_code == 404
    assert notices(board) == before


@pytest.mark.parametrize(
    "change",
    [
        {"department": ""},
        {"title": "  "},
        {"text": None},
        {"pdf": "javascript:alert(1)"},
        {"time": "yesterday"},
        {"time": "2026-12-14T10:00:00"},  # no timezone
        {"id": "chosen-by-hand"},
    ],
)
def test_bad_notices_are_refused(board, change):
    before = notices(board)
    bad = {**NOTICE, **change}
    assert board.post("/notices", json=bad).status_code == 422
    assert board.put(f"/notices/{before[0]['id']}", json=bad).status_code == 422
    assert notices(board) == before


def test_malformed_json_is_refused(board):
    headers = {"content-type": "application/json"}
    assert board.post("/notices", content="{not json", headers=headers).status_code == 422
