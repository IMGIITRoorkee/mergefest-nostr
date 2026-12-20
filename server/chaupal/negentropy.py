"""Negentropy v1 (NIP-77). Only the initiator learns which IDs each side lacks."""

from bisect import bisect_left
from collections.abc import Iterable
from hashlib import sha256

VERSION = 0x61
SKIP, FINGERPRINT, IDS = 0, 1, 2
FRAME_SIZE = 24 * 1024
INFINITY = (1 << 64) - 1
END = (INFINITY, b"")
Bound = tuple[int, bytes]


def _varint(number: int) -> bytes:
    digits = bytearray([number & 127])
    while number >= 128:
        number >>= 7
        digits.append(128 | (number & 127))
    return bytes(reversed(digits))


def _bound(previous: int, upper: Bound) -> bytes:
    timestamp, prefix = upper
    delta = 0 if timestamp == INFINITY else timestamp - previous + 1
    return _varint(delta) + bytes([len(prefix)]) + prefix


class _Reader:
    def __init__(self, data: bytes):
        self.data = data
        self.pos = 0

    def take(self, size: int) -> bytes:
        start = self.pos
        self.pos += size
        if self.pos > len(self.data):
            raise ValueError("truncated frame")
        return self.data[start : self.pos]

    def number(self) -> int:
        value = 0
        while True:
            digit = self.take(1)[0]
            if value == 0 and digit == 128:
                raise ValueError("non-minimal varint")
            value = (value << 7) | (digit & 127)
            if value > INFINITY:
                raise ValueError("varint overflow")
            if digit < 128:
                return value

    def ranges(self):
        previous = (0, b"")
        while self.pos < len(self.data):
            delta = self.number()
            timestamp = previous[0] + delta - 1 if delta else INFINITY
            size = self.number()
            if size > 32 or (delta and timestamp >= INFINITY) or (not delta and size):
                raise ValueError("invalid bound")
            upper = timestamp, self.take(size)
            if upper <= previous:
                raise ValueError("unordered ranges")
            mode = self.number()
            if mode == SKIP:
                payload = b""
            elif mode == FINGERPRINT:
                payload = self.take(16)
            elif mode == IDS:
                payload = self.take(32 * self.number())
            else:
                raise ValueError("unknown range mode")
            yield upper, mode, payload
            previous = upper


class Negentropy:
    def __init__(self, records: Iterable[tuple[int, bytes]]):
        self.items = sorted(records)
        self.sums = [0]
        for timestamp, event_id in self.items:
            if not 0 <= timestamp < INFINITY or len(event_id) != 32:
                raise ValueError("invalid record")
            self.sums.append(self.sums[-1] + int.from_bytes(event_id, "little"))
        self.initiator = False

    def _fingerprint(self, start: int, stop: int) -> bytes:
        total = (self.sums[stop] - self.sums[start]) % (1 << 256)
        return sha256(total.to_bytes(32, "little") + _varint(stop - start)).digest()[:16]

    def _separator(self, index: int) -> Bound:
        timestamp, key = self.items[index]
        before, prior = self.items[index - 1]
        if before != timestamp:
            return timestamp, b""
        for i in range(32):
            if key[i] != prior[i]:
                return timestamp, key[: i + 1]
        raise ValueError("duplicate record")

    def _ids(self, start: int, stop: int) -> bytes:
        return (
            bytes([IDS])
            + _varint(stop - start)
            + b"".join(key for _, key in self.items[start:stop])
        )

    def _split(self, start: int, stop: int, lower: Bound, upper: Bound) -> bytes:
        if stop - start < 32:
            return _bound(lower[0], upper) + self._ids(start, stop)
        size, extra = divmod(stop - start, 16)
        output = bytearray()
        for i in range(16):
            end = start + size + (i < extra)
            bound = upper if end == stop else self._separator(end)
            output.extend(_bound(lower[0], bound))
            output.append(FINGERPRINT)
            output.extend(self._fingerprint(start, end))
            start, lower = end, bound
        return bytes(output)

    def initiate(self) -> bytes:
        self.initiator = True
        if not self.items:
            return bytes([VERSION, 0, 0, IDS, 0])
        return bytes([VERSION, 0, 0, FINGERPRINT]) + self._fingerprint(0, len(self.items))

    def reconcile(self, frame: bytes) -> tuple[bytes | None, set[bytes], set[bytes]]:
        if not frame or len(frame) > FRAME_SIZE or not 0x60 <= frame[0] <= 0x6F:
            raise ValueError("invalid frame")
        if frame[0] != VERSION:
            if self.initiator:
                raise ValueError("unsupported version")
            return bytes([VERSION]), set(), set()

        have, need = set(), set()
        reply = bytearray([VERSION])
        lower = emitted = (0, b"")
        start = 0
        ranges = list(_Reader(frame[1:]).ranges())
        for upper, mode, payload in ranges:
            stop = bisect_left(self.items, upper, start)
            if mode == IDS and self.initiator:
                remote = {payload[i : i + 32] for i in range(0, len(payload), 32)}
                local = {key for _, key in self.items[start:stop]}
                have.update(local - remote)
                need.update(remote - local)
            elif mode == IDS or (mode == FINGERPRINT and payload != self._fingerprint(start, stop)):
                if emitted != lower:
                    reply.extend(_bound(emitted[0], lower))
                    reply.append(SKIP)
                if mode == IDS:
                    # Reserve room for both bounds and a fingerprint of the unprocessed tail.
                    capacity = (FRAME_SIZE - len(reply) - 80) // 32
                    if stop - start > capacity:
                        stop = start + capacity
                        upper = self._separator(stop)
                    reply.extend(_bound(lower[0], upper))
                    reply.extend(self._ids(start, stop))
                else:
                    reply.extend(self._split(start, stop, lower, upper))
                emitted = upper
                # The next split can contain 31 full IDs or 16 fingerprints.
                if len(reply) > FRAME_SIZE - 1200 and upper != END:
                    reply.extend(bytes([0, 0, FINGERPRINT]))
                    reply.extend(self._fingerprint(stop, len(self.items)))
                    break
            start, lower = stop, upper
        return (None if self.initiator and len(reply) == 1 else bytes(reply)), have, need
