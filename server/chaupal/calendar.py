"""Build RFC 5545 iCalendar (.ics) feeds from NIP-52 calendar events (kinds 31922 and 31923)."""

from datetime import date, datetime, timedelta, timezone

CALENDAR_KINDS = (31922, 31923)
# 9999-12-31T23:59:59Z — upper bound so RFC 5545 4-digit years
# and datetime.fromtimestamp never overflow.
MAX_UNIX_TIMESTAMP = 253402300799


def build_ics(events: list[dict], calendar_name: str = "Chaupal") -> str:
    """Serialize NIP-52 calendar events into an RFC 5545 VCALENDAR string."""
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Chaupal//Campus Calendar//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        f"X-WR-CALNAME:{escape_text(calendar_name)}",
    ]

    for event in events:
        vevent = _event_to_vevent(event)
        if vevent is not None:
            lines.extend(vevent)

    lines.append("END:VCALENDAR")
    folded = [fold_line(line) for line in lines]
    return "\r\n".join(folded) + "\r\n"


def escape_text(value: str) -> str:
    """Escape text values according to RFC 5545 Section 3.3.11."""
    normalized = value.replace("\r\n", "\n").replace("\r", "\n")
    return (
        normalized.replace("\\", "\\\\")
        .replace(";", "\\;")
        .replace(",", "\\,")
        .replace("\n", "\\n")
    )


def fold_line(line: str, max_bytes: int = 75) -> str:
    """Fold a content line at max_bytes UTF-8 octets using CRLF + single space."""
    encoded = line.encode("utf-8")
    if len(encoded) <= max_bytes:
        return line

    chunks: list[str] = []
    current_chars: list[str] = []
    current_bytes = 0
    limit = max_bytes

    for ch in line:
        ch_bytes = len(ch.encode("utf-8"))
        if current_bytes + ch_bytes > limit and current_chars:
            chunks.append("".join(current_chars))
            current_chars = [ch]
            current_bytes = ch_bytes
            # Continuation lines start with a single space (1 byte).
            limit = max_bytes - 1
        else:
            current_chars.append(ch)
            current_bytes += ch_bytes

    if current_chars:
        chunks.append("".join(current_chars))

    return "\r\n ".join(chunks)


def _tag_value(event: dict, name: str) -> str | None:
    for tag in event.get("tags", []):
        if isinstance(tag, list) and len(tag) >= 2 and tag[0] == name and isinstance(tag[1], str):
            return tag[1]
    return None


def _parse_iso_date(raw: str | None) -> date | None:
    if not raw or len(raw) != 10:
        return None
    try:
        parsed = date.fromisoformat(raw)
    except ValueError:
        return None
    # Keep year <= 9998 so +1 day for exclusive DTEND never overflows date.max (9999-12-31).
    if parsed.year < 1 or parsed.year > 9998:
        return None
    return parsed


def _parse_unix_timestamp(raw: str | None) -> int | None:
    if not raw:
        return None
    try:
        value = int(raw)
    except ValueError:
        return None
    if value <= 0 or value > MAX_UNIX_TIMESTAMP:
        return None
    try:
        datetime.fromtimestamp(value, tz=timezone.utc)
    except (ValueError, OverflowError, OSError):
        return None
    return value


def _format_utc(timestamp: int) -> str:
    dt = datetime.fromtimestamp(timestamp, tz=timezone.utc)
    return dt.strftime("%Y%m%dT%H%M%SZ")


def _event_to_vevent(event: dict) -> list[str] | None:
    kind = event.get("kind")
    if kind not in CALENDAR_KINDS:
        return None

    start_raw = _tag_value(event, "start")
    end_raw = _tag_value(event, "end")
    title = (_tag_value(event, "title") or _tag_value(event, "name") or "").strip()
    if not title:
        first_line = (event.get("content") or "").strip().splitlines()
        title = first_line[0] if first_line else "Untitled event"

    d_tag = _tag_value(event, "d") or event.get("id", "")
    pubkey = event.get("pubkey", "unknown")
    uid = f"{kind}-{pubkey}-{d_tag}@chaupal"

    created_at = event.get("created_at")
    dtstamp = _format_utc(
        created_at if isinstance(created_at, int) and 0 < created_at <= MAX_UNIX_TIMESTAMP else 0
    )

    if kind == 31922:
        start_date = _parse_iso_date(start_raw)
        if start_date is None:
            return None
        end_date: date | None = None
        if end_raw is not None and end_raw.strip() != "":
            end_date = _parse_iso_date(end_raw.strip())
            if end_date is None:
                return None
        # RFC 5545 DTEND;VALUE=DATE is non-inclusive, so whole-day events end at least +1 day.
        if end_date is None or end_date <= start_date:
            end_date = start_date + timedelta(days=1)
        dtstart_line = f"DTSTART;VALUE=DATE:{start_date.strftime('%Y%m%d')}"
        dtend_line = f"DTEND;VALUE=DATE:{end_date.strftime('%Y%m%d')}"
    else:
        start_ts = _parse_unix_timestamp(start_raw)
        if start_ts is None:
            return None
        end_ts: int | None = None
        if end_raw is not None and end_raw.strip() != "":
            end_ts = _parse_unix_timestamp(end_raw.strip())
            if end_ts is None:
                return None
        if end_ts is None or end_ts <= start_ts:
            end_ts = start_ts + 3600
            if end_ts > MAX_UNIX_TIMESTAMP:
                return None
        dtstart_line = f"DTSTART:{_format_utc(start_ts)}"
        dtend_line = f"DTEND:{_format_utc(end_ts)}"

    vevent = [
        "BEGIN:VEVENT",
        f"UID:{escape_text(uid)}",
        f"DTSTAMP:{dtstamp}",
        dtstart_line,
        dtend_line,
        f"SUMMARY:{escape_text(title)}",
    ]

    if isinstance(created_at, int) and created_at > 0:
        vevent.append(f"SEQUENCE:{created_at}")

    description = (event.get("content") or _tag_value(event, "summary") or "").strip()
    if description:
        vevent.append(f"DESCRIPTION:{escape_text(description)}")

    location = (_tag_value(event, "location") or "").strip()
    if location:
        vevent.append(f"LOCATION:{escape_text(location)}")

    vevent.append("END:VEVENT")
    return vevent
