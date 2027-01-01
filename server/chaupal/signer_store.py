"""Encrypted SQLite store for club secret keys, club memberships, and signing audit logs.

Kept in its own SQLite file (CHAUPAL_SIGNER_DB), completely separate from the relay's
chaupal.db so club secret keys can never leak through relay backups or peer sync.
"""

from __future__ import annotations

import hashlib
import os
import secrets
import sqlite3
import time

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .events import HEX_64, public_key

VALID_ROLES = frozenset({"member", "admin"})


class SignerStore:
    def __init__(self, db_path: str, master_secret: str) -> None:
        if len(master_secret) < 32:
            raise ValueError("CHAUPAL_SIGNER_KEY must be at least 32 characters")
        self.db_path = db_path
        self._aes_key = hashlib.sha256(master_secret.encode("utf-8")).digest()
        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self._init_schema()
        self.verify_master_key()
        if os.name != "nt" and db_path != ":memory:":
            os.chmod(db_path, 0o600)

    def _init_schema(self) -> None:
        with self.conn:
            self.conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS clubs (
                    pubkey TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    encrypted_secret BLOB NOT NULL,
                    nonce BLOB NOT NULL,
                    created_at INTEGER NOT NULL,
                    created_by TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS club_members (
                    club_pubkey TEXT NOT NULL,
                    member_pubkey TEXT NOT NULL,
                    role TEXT NOT NULL CHECK (role IN ('member', 'admin')),
                    added_by TEXT NOT NULL,
                    added_at INTEGER NOT NULL,
                    PRIMARY KEY (club_pubkey, member_pubkey),
                    FOREIGN KEY (club_pubkey) REFERENCES clubs(pubkey) ON DELETE CASCADE
                );
                CREATE TABLE IF NOT EXISTS audit_log (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_id TEXT NOT NULL,
                    club_pubkey TEXT NOT NULL,
                    member_pubkey TEXT NOT NULL,
                    kind INTEGER NOT NULL,
                    signed_at INTEGER NOT NULL
                );
                """
            )

    def verify_master_key(self) -> None:
        """Refuse to open an existing DB if CHAUPAL_SIGNER_KEY cannot decrypt its clubs."""
        rows = self.conn.execute("SELECT pubkey, encrypted_secret, nonce FROM clubs").fetchall()
        aes = AESGCM(self._aes_key)
        for row in rows:
            try:
                aes.decrypt(row["nonce"], row["encrypted_secret"], row["pubkey"].encode("ascii"))
            except InvalidTag as exc:
                self.conn.close()
                raise ValueError(
                    "CHAUPAL_SIGNER_KEY does not match the existing signer database "
                    f"({self.db_path}); restore the original key before starting the signer"
                ) from exc

    def close(self) -> None:
        self.conn.close()

    def create_club(
        self, name: str, created_by: str, initial_admins: list[str] | tuple[str, ...] = ()
    ) -> dict:
        """Generate a fresh club keypair inside the signer and store the secret encrypted."""
        clean_name = name.strip()
        if not clean_name:
            raise ValueError("club name must not be empty")
        admins = [pk.strip().lower() for pk in initial_admins if pk.strip()]
        for pk in admins:
            if not HEX_64.match(pk):
                raise ValueError(f"invalid admin pubkey: {pk}")

        secret_bytes = secrets.token_bytes(32)
        club_pubkey = public_key(secret_bytes.hex())
        nonce = os.urandom(12)
        encrypted = AESGCM(self._aes_key).encrypt(nonce, secret_bytes, club_pubkey.encode("ascii"))
        now = int(time.time())
        with self.conn:
            self.conn.execute(
                """
                INSERT INTO clubs (pubkey, name, encrypted_secret, nonce, created_at, created_by)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (club_pubkey, clean_name, encrypted, nonce, now, created_by.lower()),
            )
            for admin_pk in admins:
                self.conn.execute(
                    """
                    INSERT OR REPLACE INTO club_members
                        (club_pubkey, member_pubkey, role, added_by, added_at)
                    VALUES (?, ?, 'admin', ?, ?)
                    """,
                    (club_pubkey, admin_pk, created_by.lower(), now),
                )
        return {"pubkey": club_pubkey, "name": clean_name, "admins": admins}

    def get_club(self, club_pubkey: str) -> dict | None:
        row = self.conn.execute(
            "SELECT pubkey, name, created_at, created_by FROM clubs WHERE pubkey = ?",
            (club_pubkey.lower(),),
        ).fetchone()
        return dict(row) if row else None

    def list_clubs(self) -> list[dict]:
        rows = self.conn.execute(
            "SELECT pubkey, name, created_at, created_by FROM clubs ORDER BY created_at ASC"
        ).fetchall()
        return [dict(row) for row in rows]

    def get_secret_hex(self, club_pubkey: str) -> str | None:
        """Decrypt and return the club secret key hex in memory only for signing."""
        row = self.conn.execute(
            "SELECT encrypted_secret, nonce FROM clubs WHERE pubkey = ?",
            (club_pubkey.lower(),),
        ).fetchone()
        if not row:
            return None
        secret_bytes = AESGCM(self._aes_key).decrypt(
            row["nonce"], row["encrypted_secret"], club_pubkey.lower().encode("ascii")
        )
        return secret_bytes.hex()

    def member_role(self, club_pubkey: str, member_pubkey: str) -> str | None:
        row = self.conn.execute(
            "SELECT role FROM club_members WHERE club_pubkey = ? AND member_pubkey = ?",
            (club_pubkey.lower(), member_pubkey.lower()),
        ).fetchone()
        return row["role"] if row else None

    def clubs_for_member(self, member_pubkey: str) -> list[dict]:
        rows = self.conn.execute(
            """
            SELECT c.pubkey, c.name, m.role
            FROM club_members m
            JOIN clubs c ON c.pubkey = m.club_pubkey
            WHERE m.member_pubkey = ?
            ORDER BY c.name ASC
            """,
            (member_pubkey.lower(),),
        ).fetchall()
        return [dict(row) for row in rows]

    def list_members(self, club_pubkey: str) -> list[dict]:
        rows = self.conn.execute(
            """
            SELECT member_pubkey AS pubkey, role, added_by, added_at
            FROM club_members
            WHERE club_pubkey = ?
            ORDER BY role ASC, added_at ASC
            """,
            (club_pubkey.lower(),),
        ).fetchall()
        return [dict(row) for row in rows]

    def add_member(
        self,
        club_pubkey: str,
        member_pubkey: str,
        role: str,
        added_by: str,
        *,
        is_relay_admin: bool = False,
    ) -> dict:
        club_pk = club_pubkey.lower()
        member_pk = member_pubkey.lower()
        actor_pk = added_by.lower()
        if role not in VALID_ROLES:
            raise ValueError(f"role must be one of {sorted(VALID_ROLES)}")
        if not HEX_64.match(member_pk):
            raise ValueError("member pubkey must be 64 lowercase hex characters")
        if not self.get_club(club_pk):
            raise KeyError("club not found")
        existing_role = self.member_role(club_pk, member_pk)
        if existing_role == "admin" and role != "admin":
            admin_count = self.conn.execute(
                "SELECT COUNT(*) FROM club_members WHERE club_pubkey = ? AND role = 'admin'",
                (club_pk,),
            ).fetchone()[0]
            if admin_count <= 1:
                raise ValueError("cannot demote the last remaining admin of a club")
            if not is_relay_admin and actor_pk != member_pk:
                raise PermissionError("only a relay admin can demote another club admin")
        now = int(time.time())
        with self.conn:
            self.conn.execute(
                """
                INSERT INTO club_members (club_pubkey, member_pubkey, role, added_by, added_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(club_pubkey, member_pubkey)
                DO UPDATE SET role = excluded.role, added_by = excluded.added_by,
                              added_at = excluded.added_at
                """,
                (club_pk, member_pk, role, actor_pk, now),
            )
        return {"pubkey": member_pk, "role": role, "added_by": actor_pk, "added_at": now}

    def remove_member(
        self,
        club_pubkey: str,
        member_pubkey: str,
        actor_pubkey: str,
        *,
        is_relay_admin: bool = False,
    ) -> None:
        club_pk = club_pubkey.lower()
        target_pk = member_pubkey.lower()
        actor_pk = actor_pubkey.lower()
        if not self.get_club(club_pk):
            raise KeyError("club not found")
        target_role = self.member_role(club_pk, target_pk)
        if target_role is None:
            raise KeyError("member not found")
        if target_role == "admin":
            admin_count = self.conn.execute(
                "SELECT COUNT(*) FROM club_members WHERE club_pubkey = ? AND role = 'admin'",
                (club_pk,),
            ).fetchone()[0]
            if admin_count <= 1:
                raise ValueError("cannot remove the last remaining admin of a club")
            if not is_relay_admin and actor_pk != target_pk:
                raise PermissionError("only a relay admin can remove another club admin")
        with self.conn:
            self.conn.execute(
                "DELETE FROM club_members WHERE club_pubkey = ? AND member_pubkey = ?",
                (club_pk, target_pk),
            )

    def record_audit(
        self, event_id: str, club_pubkey: str, member_pubkey: str, kind: int, signed_at: int
    ) -> None:
        with self.conn:
            self.conn.execute(
                """
                INSERT INTO audit_log (event_id, club_pubkey, member_pubkey, kind, signed_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (event_id, club_pubkey.lower(), member_pubkey.lower(), kind, signed_at),
            )

    def list_audit(self, club_pubkey: str) -> list[dict]:
        rows = self.conn.execute(
            """
            SELECT event_id, club_pubkey, member_pubkey, kind, signed_at
            FROM audit_log
            WHERE club_pubkey = ?
            ORDER BY id ASC
            """,
            (club_pubkey.lower(),),
        ).fetchall()
        return [dict(row) for row in rows]
