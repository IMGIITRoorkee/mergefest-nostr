"""Signed enrollment and boxes, isolated from anonymous submissions."""

import asyncio
import hashlib
import json
import logging
import sqlite3
import time
from contextlib import asynccontextmanager, suppress
from pathlib import Path

from fastapi import APIRouter, Body, HTTPException

from .events import check_event

FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617
SCHEMA = """
CREATE TABLE IF NOT EXISTS registrations (
 pubkey TEXT PRIMARY KEY, commitment TEXT UNIQUE, event TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS boxes (
 id TEXT PRIMARY KEY, event TEXT, roster TEXT, root TEXT, closes INTEGER, closed INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS answers (
 box TEXT, nullifier TEXT, answer TEXT, proof TEXT, moderation TEXT,
 PRIMARY KEY(box,nullifier)) WITHOUT ROWID;
"""


def require(ok, code=400):
    if not ok:
        raise HTTPException(code, "Feedback request refused")


def field(s):
    return (
        isinstance(s, str)
        and 0 < len(s) <= 77
        and s.isascii()
        and s.isdigit()
        and 0 < int(s) < FIELD
        and str(int(s)) == s
    )


def signed(event, kind):
    require(not check_event(event) and event["kind"] == kind and not event["tags"], 403)
    try:
        data = json.loads(event["content"])
    except ValueError:
        raise HTTPException(400) from None
    require(isinstance(data, dict))
    return data


class Worker:
    def __init__(self):
        self.process = None
        self.lock = asyncio.Lock()

    async def call(self, **payload):
        async with self.lock:
            try:
                if self.process is None or self.process.returncode is not None:
                    self.process = await asyncio.create_subprocess_exec(
                        "node",
                        str(Path(__file__).resolve().parents[2] / "web" / "verifier.mjs"),
                        stdin=-1,
                        stdout=-1,
                        stderr=-3,
                    )
                self.process.stdin.write(json.dumps(payload).encode() + b"\n")
                return json.loads(await asyncio.wait_for(self.process.stdout.readline(), 30))
            except (OSError, ValueError, asyncio.TimeoutError, asyncio.CancelledError) as exc:
                if self.process and self.process.returncode is None:
                    self.process.kill()
                self.process = None
                if isinstance(exc, asyncio.CancelledError):
                    raise
                raise HTTPException(503, "Feedback verifier unavailable") from None


def private_access(record):
    # Also protect deployments started without --no-access-log.
    return (
        "/api/feedback" not in record.getMessage()
        and "/feedback" not in record.getMessage()
        and "/proofs/" not in record.getMessage()
    )


def router(store, settings):
    async def sweep():
        while True:
            await store.write(close_due)
            await asyncio.sleep(30)

    @asynccontextmanager
    async def lifespan(app):
        task = asyncio.create_task(sweep())
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
            if worker.process and worker.process.returncode is None:
                worker.process.kill()
                await worker.process.wait()

    logging.getLogger("uvicorn.access").addFilter(private_access)
    api = APIRouter(prefix="/api/feedback", lifespan=lifespan)
    store.db.executescript(SCHEMA)
    worker = Worker()

    def roster():
        return [
            json.loads(r[0])
            for r in store.db.execute(
                "SELECT event FROM registrations JOIN members USING(pubkey) ORDER BY pubkey"
            )
        ]

    @api.get("/roster")
    async def enrolled():
        return roster()

    @api.post("/register")
    async def register(event: dict):
        data = signed(event, 28701)
        key = event["pubkey"]
        require(store.member(key), 403)
        require(field(data.get("commitment")))
        await store.write(save_registration, event, data, key)
        return True

    def save_registration(event, data, key):
        db = store.db
        with db:
            db.execute("BEGIN IMMEDIATE")
            old = db.execute("SELECT event FROM registrations WHERE pubkey=?", (key,)).fetchone()
            require(data.get("previous") == (json.loads(old[0])["id"] if old else None), 409)
            try:
                with db:
                    db.execute(
                        """INSERT INTO registrations VALUES(?,?,?) ON CONFLICT(pubkey)
        DO UPDATE SET commitment=excluded.commitment,event=excluded.event""",
                        (key, data["commitment"], json.dumps(event)),
                    )
            except sqlite3.IntegrityError:
                raise HTTPException(409) from None

    @api.post("/open")
    async def open_box(event: dict):
        data = signed(event, 28702)
        member = store.member(event["pubkey"])
        require(
            member
            and member["role"] in ("club", "bhawan", "department")
            and event["pubkey"] not in settings.admins,
            403,
        )
        require(isinstance(data.get("question"), str) and 0 < len(data["question"].strip()) <= 500)
        require(type(data.get("closes")) is int and time.time() < data["closes"] < 2**53)
        rows = roster()
        require(0 < len(rows) <= 65536 and data.get("ids") == [r["id"] for r in rows], 409)
        root = await worker.call(members=[json.loads(r["content"])["commitment"] for r in rows])
        require(field(root) and root == data.get("root") and rows == roster())
        await store.write(save_box, event, data, rows, root)
        return True

    def save_box(event, data, rows, root):
        db = store.db
        with db:
            db.execute("BEGIN IMMEDIATE")
            require(rows == roster(), 409)
            require(
                db.execute(
                    "INSERT OR IGNORE INTO boxes(id,event,roster,root,closes) VALUES(?,?,?,?,?)",
                    (event["id"], json.dumps(event), json.dumps(rows), root, data["closes"]),
                ).rowcount,
                409,
            )

    def close_due():
        db = store.db
        now = time.time()
        with db:
            db.execute(
                """DELETE FROM answers WHERE box IN (
   SELECT id FROM boxes WHERE closed=0 AND closes<=?
   AND (SELECT COUNT(*) FROM answers WHERE box=boxes.id)<5)""",
                (now,),
            )
            db.execute("UPDATE boxes SET closed=1 WHERE closed=0 AND closes<=?", (now,))

    @api.get("")
    async def boxes():
        await store.write(close_due)
        # The signed event itself embeds every registration ID. Omit it too.
        return [
            dict(id=row["id"], question=row["question"], closed=bool(row["closed"]))
            for row in store.db.execute(
                """SELECT id, closed,
                json_extract(json_extract(event, '$.content'), '$.question') AS question
                FROM boxes"""
            )
        ]

    @api.get("/boxes/{box_id}")
    async def snapshot(box_id: str):
        await store.write(close_due)
        db = store.db
        box = db.execute("SELECT * FROM boxes WHERE id=?", (box_id,)).fetchone()
        require(box, 404)
        answers = []
        if box["closed"]:
            for row in db.execute("SELECT * FROM answers WHERE box=? ORDER BY random()", (box_id,)):
                answers.append(
                    dict(
                        answer=row["answer"],
                        proof=json.loads(row["proof"]),
                        moderation=json.loads(row["moderation"] or "null"),
                    )
                )
        return dict(
            event=json.loads(box["event"]),
            roster=json.loads(box["roster"]),
            closed=bool(box["closed"]),
            answers=answers,
        )

    @api.post("/answer")
    async def answer(proof: dict, box: str = Body(), answer: str = Body()):
        require(answer.strip() and len(answer) <= 2000)
        row = store.db.execute("SELECT * FROM boxes WHERE id=?", (box,)).fetchone()
        require(row and not row["closed"] and row["closes"] > time.time(), 409)
        require(
            set(proof)
            == {"scope", "message", "nullifier", "points", "merkleTreeRoot", "merkleTreeDepth"}
        )
        require(
            proof["scope"] == str(int(box, 16))
            and proof["merkleTreeRoot"] == row["root"]
            and proof["merkleTreeDepth"] == 16
        )
        require(
            field(proof["nullifier"])
            and isinstance(proof["points"], list)
            and len(proof["points"]) == 8
            and all(
                isinstance(x, str) and len(x) <= 78 and x.isascii() and x.isdigit()
                for x in proof["points"]
            )
        )
        require(
            proof["message"] == str(int.from_bytes(hashlib.sha256(answer.encode()).digest(), "big"))
        )
        require(await worker.call(proof=proof) is True, 403)
        await store.write(save_answer, proof, box, answer)
        return True

    def save_answer(proof, box, answer):
        db = store.db
        with db:
            require(
                db.execute(
                    """INSERT OR IGNORE INTO answers(box,nullifier,answer,proof)
   SELECT id,?,?,? FROM boxes WHERE id=? AND closed=0 AND closes>?""",
                    (proof["nullifier"], answer, json.dumps(proof), box, time.time()),
                ).rowcount,
                409,
            )

    @api.post("/hide")
    async def hide(event: dict):
        data = signed(event, 28703)
        require(event["pubkey"] in settings.admins, 403)
        require(
            all(
                isinstance(data.get(k), str) and data[k].strip()
                for k in ("box", "nullifier", "reason")
            )
        )
        await store.write(hide_answer, event, data)
        return True

    def hide_answer(event, data):
        db = store.db
        with db:
            require(
                db.execute(
                    """UPDATE answers SET answer=NULL, moderation=? WHERE box=? AND nullifier=?
   AND box IN (SELECT id FROM boxes WHERE closed=1)""",
                    (json.dumps(event), data["box"], data["nullifier"]),
                ).rowcount,
                404,
            )

    return api
