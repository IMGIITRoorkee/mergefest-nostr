"""NIP-88 polls and public responses."""

import re
import time
from collections.abc import Iterable
from dataclasses import dataclass

POLL = 1068
VOTE = 1018


def tags(event: dict, name: str) -> list[list[str]]:
    return [tag for tag in event["tags"] if tag and tag[0] == name]


def referenced_poll(vote: dict) -> str | None:
    # NIP-01 allows a relay hint and author after the event id.
    refs = tags(vote, "e")
    if len(refs) != 1 or len(refs[0]) < 2:
        return None
    return refs[0][1]


@dataclass
class Poll:
    id: str
    options: list[str]
    multiple: bool
    start: int
    end: int

    @classmethod
    def parse(cls, event: dict) -> "Poll":
        options = tags(event, "option")
        if not event["content"].strip() or not 2 <= len(options) <= 10:
            raise ValueError("a poll needs a question and 2 to 10 options")
        ids = []
        for option in options:
            if (
                len(option) < 3
                or not re.fullmatch("[a-zA-Z0-9]+", option[1])
                or not option[2].strip()
            ):
                raise ValueError("each option needs an alphanumeric id and a label")
            if option[1] in ids:
                raise ValueError("duplicate option id")
            ids.append(option[1])
        types = tags(event, "polltype")
        if types and types not in (
            [["polltype", "singlechoice"]],
            [["polltype", "multiplechoice"]],
        ):
            raise ValueError("invalid poll type")
        ends = tags(event, "endsAt")
        if len(ends) != 1 or len(ends[0]) != 2 or not re.fullmatch("[0-9]{1,12}", ends[0][1]):
            raise ValueError("invalid closing time")
        end = int(ends[0][1])
        if end <= event["created_at"]:
            raise ValueError("poll must close after creation")
        return cls(
            event["id"], ids, types == [["polltype", "multiplechoice"]], event["created_at"], end
        )

    def choices(self, vote: dict) -> set[str]:
        if referenced_poll(vote) != self.id:
            return set()
        if not self.start <= vote["created_at"] < self.end:
            return set()
        responses = tags(vote, "response")
        if not self.multiple:
            responses = responses[:1]
        return {r[1] for r in responses if len(r) >= 2 and r[1] in self.options}

    def results(self, votes: Iterable[dict], pubkey: str | None) -> dict:
        # Store yields newest first, with the lowest event id winning equal timestamps.
        latest = {}
        for vote in votes:
            author = vote["pubkey"]
            if author not in latest and (choices := self.choices(vote)):
                latest[author] = choices
        counts = dict.fromkeys(self.options, 0)
        for choices in latest.values():
            for choice in choices:
                counts[choice] += 1
        return {"counts": counts, "voters": len(latest), "selected": sorted(latest.get(pubkey, []))}


def validate(event: dict, store) -> None:
    if event["kind"] == POLL:
        poll = Poll.parse(event)
        if time.time() >= poll.end:
            raise ValueError("poll already closed")
    elif event["kind"] == VOTE:
        poll_id = referenced_poll(event)
        if not poll_id:
            raise ValueError("vote must reference one poll")
        poll = store.poll(poll_id, member=True)
        if poll is None:
            raise ValueError("unknown poll")
        # The signer controls created_at, so check receipt time independently.
        if time.time() >= poll.end:
            raise ValueError("poll closed")
        if not poll.choices(event):
            raise ValueError("no valid choice within the poll window")
