"""A small made-up noticeboard, so the bridge has something to read.

Run it from this folder, in the server's environment:

    uvicorn noticeboard:create_app --factory --port 8001

Notices live in memory, so a restart brings back the samples and forgets everything else.
Everything here is invented. Never point the bridge at a real noticeboard.
"""

import secrets
from datetime import datetime, timezone
from typing import Annotated

from fastapi import FastAPI, HTTPException
from pydantic import AwareDatetime, BaseModel, ConfigDict, HttpUrl, StringConstraints

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class NoticeIn(BaseModel):
    """What you send to add or edit a notice."""

    model_config = ConfigDict(extra="forbid")

    department: Text
    title: Text
    text: Text
    pdf: HttpUrl | None = None
    # Left out: now for a new notice, unchanged for an edit.
    time: AwareDatetime | None = None


class Notice(NoticeIn):
    id: str


# The times are fixed: if they moved at each restart, every sample would look edited.
SAMPLES = [
    {
        "id": "sample-1",
        "department": "maths-dept",
        "title": "Mid-sem seating plan",
        "text": "The seating plan for the mid-sem is out. Check your room before you come.",
        "pdf": "https://notices.example/maths/seating-plan.pdf",
        "time": "2026-12-14T10:00:00+05:30",
    },
    {
        "id": "sample-2",
        "department": "physics-dept",
        "title": "Lab closed on Friday",
        "text": "The first-year lab is closed this Friday for repairs. Come on Monday instead.",
        "time": "2026-12-14T15:30:00+05:30",
    },
    {
        "id": "sample-3",
        "department": "maths-dept",
        "title": "Extra office hours",
        "text": "Extra office hours on Thursday, 4 to 6 pm, for doubts before the mid-sem.",
        "time": "2026-12-15T09:00:00+05:30",
    },
]


def create_app() -> FastAPI:
    app = FastAPI(title="Made-up noticeboard")
    notices = {sample["id"]: Notice(**sample) for sample in SAMPLES}

    @app.get("/notices")
    async def list_notices() -> dict[str, list[Notice]]:
        return {"notices": list(notices.values())}

    @app.post("/notices", status_code=201)
    async def add_notice(new: NoticeIn) -> Notice:
        # Random, so an id from before a restart is never given to a different notice.
        id_ = secrets.token_hex(8)
        fields = new.model_dump()
        fields["time"] = new.time or datetime.now(timezone.utc).replace(microsecond=0)
        notices[id_] = Notice(id=id_, **fields)
        return notices[id_]

    @app.put("/notices/{id_}")
    async def edit_notice(id_: str, edit: NoticeIn) -> Notice:
        if id_ not in notices:
            raise HTTPException(404, "no notice has that id")
        fields = edit.model_dump()
        fields["time"] = edit.time or notices[id_].time
        notices[id_] = Notice(id=id_, **fields)
        return notices[id_]

    return app
