"""Manage relay members and reserved names in the SQLite file set by CHAUPAL_DB."""

import argparse
import sqlite3
import sys
from contextlib import closing

from .config import Settings
from .events import HEX_64
from .store import OFFICIAL_ROLES, ROLES, Store

_BECH32_ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
_BECH32_GENERATORS = (0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)


def _public_key(value: str) -> str:
    if not value.isascii():
        raise ValueError("public key must contain only ASCII characters")
    key = value.lower()
    if HEX_64.fullmatch(key):
        return key
    if not key.startswith("npub1"):
        raise ValueError("public key must be an npub or 64 hex characters")
    if value != key and value != value.upper():
        raise ValueError("npub must use one letter case")
    # NIP-19 encodes 32 bytes as 52 five-bit words with four zero padding bits.
    # An npub has six additional Bech32 checksum words.
    if len(key) != 63:
        raise ValueError("npub must encode a 32-byte public key")
    try:
        words = [_BECH32_ALPHABET.index(char) for char in key[5:]]
    except ValueError:
        raise ValueError("npub contains a character outside the Bech32 alphabet") from None

    prefix = "npub"
    values = [ord(char) >> 5 for char in prefix] + [0]
    values += [ord(char) & 31 for char in prefix] + words
    checksum = 1
    for word in values:
        top = checksum >> 25
        checksum = ((checksum & 0x1FFFFFF) << 5) ^ word
        for bit, generator in enumerate(_BECH32_GENERATORS):
            if (top >> bit) & 1:
                checksum ^= generator
    if checksum != 1:
        raise ValueError("npub has an invalid Bech32 checksum")

    payload = 0
    for word in words[:-6]:
        payload = (payload << 5) | word
    if payload & 0xF:
        raise ValueError("npub has invalid padding")
    return (payload >> 4).to_bytes(32, "big").hex()


def _print_if_reserved(handle: str, role: str) -> None:
    if role in OFFICIAL_ROLES:
        print(
            f"{handle} is now reserved, because it was a {role}. An admin can still add it "
            f"with a new key, or release it with `members unreserve {handle}`."
        )


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        self.print_usage(sys.stderr)
        self.exit(1, f"{self.prog}: error: {message}\n")


def main() -> int:
    parser = _ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    add = commands.add_parser("add", help="register a member")
    add.add_argument("handle")
    add.add_argument("--role", choices=ROLES, required=True)
    add.add_argument("--pubkey", required=True, help="npub or 64 hex characters")
    commands.add_parser("remove", help="remove a member").add_argument("handle")
    rename = commands.add_parser("rename", help="change a member's handle and reserve the old one")
    rename.add_argument("old")
    rename.add_argument("new")
    commands.add_parser(
        "ban", help="ban a member's key: it's removed, and can't join or post again"
    ).add_argument("handle")
    commands.add_parser("unban", help="let a banned key join again").add_argument("handle")
    commands.add_parser(
        "unlink",
        help="free the institute account linked to a member's key, for someone who lost their "
        "key (check who's asking first). Refused for a banned key.",
    ).add_argument("member", help="the member's handle, or their npub or 64 hex characters")
    commands.add_parser("reserve", help="protect a handle from signup").add_argument("handle")
    commands.add_parser("unreserve", help="release a reserved handle").add_argument("handle")
    commands.add_parser("list", help="show members and reservations")
    args = parser.parse_args()

    try:
        with closing(Store(Settings.from_env().db_path)) as store:
            if args.command == "add":
                store.add_member(_public_key(args.pubkey), args.handle, args.role)
                print(f"Added {args.handle} ({args.role}).")
            elif args.command == "remove":
                role = store.remove_member(args.handle)
                print(f"Removed {args.handle}.")
                _print_if_reserved(args.handle, role)
            elif args.command == "rename":
                store.rename_member(args.old, args.new)
                print(f"Renamed {args.old} to {args.new} ({args.old} is now reserved).")
            elif args.command == "ban":
                role = store.ban_member(args.handle)
                print(f"Banned {args.handle}. Their old posts stay until they're hidden.")
                _print_if_reserved(args.handle, role)
            elif args.command == "unban":
                role = store.unban_handle(args.handle)
                print(f"Unbanned {args.handle}. They can join again as a student.")
                if role and role != "student":
                    print(
                        f"They were a {role} before the ban. An admin has to add them again "
                        f"with --role {role}, using their public key from `members list`."
                    )
            elif args.command == "unlink":
                # A key also works, for someone whose member row is gone (e.g. banned, unbanned).
                if args.member.startswith("npub1") or len(args.member) == 64:
                    store.unlink_key(_public_key(args.member))
                else:
                    store.unlink_handle(args.member)
                print(
                    f"Unlinked {args.member}. They can sign in with their institute account "
                    "and join again with a new key."
                )
            elif args.command == "reserve":
                store.reserve_handle(args.handle)
                print(f"Reserved {args.handle}.")
            elif args.command == "unreserve":
                store.unreserve_handle(args.handle)
                print(f"Unreserved {args.handle}.")
            else:
                print("Members (handle, role, pubkey):")
                for member in store.members():
                    print(f"  {member['handle']}\t{member['role']}\t{member['pubkey']}")
                print("Reserved handles:")
                for handle in store.reserved_handles():
                    print(f"  {handle}")
                print("Banned (handle, pubkey):")
                for banned in store.banned():
                    print(f"  {banned['handle']}\t{banned['pubkey']}")
    except (ValueError, sqlite3.Error) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
