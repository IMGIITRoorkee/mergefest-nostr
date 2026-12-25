"""Make the .sql files in this folder: databases as old commits of main left them.

    python tests/old_databases/make.py    # in server/, needs the repo's full history

Each file is what that commit's own code wrote, dumped as SQL. They only need making again to
add one: after a migration is merged, add a commit from just before it to COMMITS.
The keys, IDs and signatures are made up, so nothing here can sign anything.
"""

import io
import json
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
from contextlib import closing
from pathlib import Path

HERE = Path(__file__).resolve().parent
# The version each commit's databases are at. No commit on main stopped at 2.
COMMITS = {0: "148622a", 1: "2ad81ff", 3: "121faf9", 4: "ab846a6"}

MEERA, CLUB = "a1" * 32, "b2" * 32


def event(number: int, pubkey: str, kind: int, tags: list, content: str = "") -> dict:
    return {
        "id": f"{number:02x}" * 32,
        "pubkey": pubkey,
        "created_at": 1_766_000_000 + number,
        "kind": kind,
        "tags": tags,
        "content": content,
        "sig": "00" * 64,
    }


EVENTS = [
    event(1, MEERA, 0, [], '{"name": "Meera"}'),
    event(2, MEERA, 0, [], '{"name": "Meera R"}'),  # replaces 1
    event(3, MEERA, 1, [["t", "quiz"]], "Anyone up for the quiz?"),
    event(4, MEERA, 1, [["t", "lost"], ["expiration", "4000000000"]], "Lost a blue bottle"),
    event(5, CLUB, 30023, [["d", "rules"], ["t", "quiz"]], "Old rules"),
    event(6, CLUB, 30023, [["d", "rules"], ["t", "rules"]], "New rules"),  # replaces 5
    event(7, CLUB, 20001, [], "typing"),  # ephemeral, but the first version kept it
    event(8, MEERA, 1984, [["e", "03" * 32, "spam"], ["p", MEERA]], "A report"),
    event(9, CLUB, 1, [], 'No tags, but the text says "tags": [["t", "quiz"]] and "expiration"'),
]


OLD_DATABASES = sorted(HERE.glob("*.sql"))


def load(old: Path, path: str) -> None:
    """Make the database that an old commit left, at `path`."""
    with closing(sqlite3.connect(path)) as db:
        db.executescript(old.read_text())


def write_with_this_code(path: str) -> None:
    """Runs in a subprocess, with an old commit's `chaupal` first on the path."""
    from chaupal.store import Store

    store = Store(path)
    store.add_member(MEERA, "meera")
    store.add_member(CLUB, "quizclub", "club")
    for item in EVENTS:
        store.add_event(item)
    if hasattr(store, "set_hidden"):
        store.set_hidden(EVENTS[8]["id"], True)
    if hasattr(store, "reserve_handle"):
        store.reserve_handle("director")
    if hasattr(store, "ban_key"):
        store.ban_key("c3" * 32)
    store.close()


def extract(commit: str, folder: Path) -> Path:
    """Put that commit's server/ in `folder`, and return where it is."""
    archive = subprocess.run(
        ["git", "archive", commit, "server"],
        cwd=HERE.parents[2],
        capture_output=True,
        check=True,
    ).stdout
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        tar.extractall(folder, filter="data")
    return folder / "server"


def main() -> None:
    for version, commit in COMMITS.items():
        with tempfile.TemporaryDirectory() as tmp:
            server = extract(commit, Path(tmp))
            path = Path(tmp) / "old.db"
            subprocess.run(
                [sys.executable, __file__, "--write", str(path)],
                env={"PYTHONPATH": str(server)},
                check=True,
            )
            with closing(sqlite3.connect(path)) as db:
                assert db.execute("PRAGMA user_version").fetchone()[0] == version
                # The feed only matters to processes that were running at the time.
                if version:
                    db.execute("DELETE FROM feed")
                dump = "\n".join(db.iterdump())
            target = HERE / f"v{version}-{commit}.sql"
            target.write_text(f"{dump}\nPRAGMA user_version = {version};\n")
            print(json.dumps({"file": target.name, "bytes": target.stat().st_size}))


if __name__ == "__main__":
    if sys.argv[1:2] == ["--write"]:
        write_with_this_code(sys.argv[2])
    else:
        main()
