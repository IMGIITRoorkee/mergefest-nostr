"""Pytest configuration, write-probe skip logic, known-failures loader, and reporting."""

from __future__ import annotations

import json
import os
import secrets
import sys
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

import httpx
import pytest

_ROOT = str(Path(__file__).resolve().parent.parent)
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from conformance.nostr import (  # noqa: E402
    POLICY_REFUSAL_PREFIXES,
    RelayClient,
    assert_valid_ok,
    message_prefix,
    new_secret_key,
    nip98_auth_header,
    parse_secret_key,
    sign_event,
)
from conformance.spec import nip01_link  # noqa: E402


@dataclass(frozen=True)
class WriteCapability:
    secret_hex: str
    can_write: bool
    skip_reason: str = ""


@dataclass
class CaseResult:
    name: str
    status: str
    lines: list[int]
    detail: str = ""


def pytest_addoption(parser: pytest.Parser) -> None:
    group = parser.getgroup("nip01", "NIP-01 relay conformance options")
    group.addoption(
        "--relay-url",
        action="store",
        default=os.environ.get("RELAY_URL", ""),
        help="WebSocket URL of the relay to test (e.g. ws://127.0.0.1:8000)",
    )
    group.addoption(
        "--nsec",
        action="store",
        default=os.environ.get("CONFORMANCE_NSEC", ""),
        help="Optional 64-char hex or nsec1... secret key to use for write tests",
    )
    group.addoption(
        "--join-url",
        action="store",
        default="",
        help="Optional Chaupal HTTP join URL (e.g. http://127.0.0.1:8000/api/join)",
    )
    group.addoption(
        "--require-writes",
        action="store_true",
        default=False,
        help="Fail instead of skipping if the probe write or join fails",
    )
    group.addoption(
        "--known-failures",
        action="store",
        default="",
        help="Optional JSON file of known relay failures to mark strict xfail",
    )
    group.addoption(
        "--report",
        action="store",
        default="",
        help="Optional path to write a Markdown conformance report",
    )


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line(
        "markers",
        "nip01(lines=...): NIP-01 specification line numbers verified by this test",
    )
    config._conformance_results = {}  # type: ignore[attr-defined]


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    for item in items:
        if item.get_closest_marker("nip01") is None:
            raise pytest.UsageError(f"Conformance test {item.nodeid} is missing @nip01(...) marker")

    known_path = config.getoption("--known-failures")
    if not known_path:
        return

    path = Path(known_path)
    if not path.is_file():
        raise pytest.UsageError(f"Known-failures file not found: {known_path}")

    known: dict[str, dict[str, str]] = json.loads(path.read_text(encoding="utf-8"))
    matched: set[str] = set()
    for item in items:
        entry = known.get(item.name)
        if entry is None:
            continue
        matched.add(item.name)
        issue = entry.get("issue", "").strip()
        reason = entry.get("reason", "").strip()
        if not issue or not reason:
            raise pytest.UsageError(
                f"Known failure {item.name!r} in {known_path} must define 'issue' and 'reason'"
            )
        item.add_marker(pytest.mark.xfail(reason=f"{reason} ({issue})", strict=True))

    unknown = sorted(set(known) - matched)
    if unknown:
        raise pytest.UsageError(
            f"Known-failures entries did not match any test in {known_path}: {', '.join(unknown)}"
        )


@pytest.fixture(scope="session")
def relay_url(request: pytest.FixtureRequest) -> str:
    url = str(request.config.getoption("--relay-url")).strip()
    if not url:
        raise pytest.UsageError("Pass --relay-url=ws://... (or set RELAY_URL)")
    return url


@pytest.fixture(scope="session")
def write_capability(request: pytest.FixtureRequest, relay_url: str) -> WriteCapability:
    """Check once at session start whether our key can publish events to the relay."""
    raw_key = str(request.config.getoption("--nsec")).strip()
    secret_hex = parse_secret_key(raw_key) if raw_key else new_secret_key()
    require_writes = bool(request.config.getoption("--require-writes"))
    join_url = str(request.config.getoption("--join-url")).strip()

    if join_url:
        handle = f"conf_{secrets.token_hex(4)}"
        try:
            response = httpx.post(
                join_url,
                json={"handle": handle},
                headers={"Authorization": nip98_auth_header(secret_hex, join_url, "POST")},
                timeout=5.0,
            )
        except Exception as exc:
            msg = f"join request to {join_url} failed: {exc}"
            if require_writes:
                pytest.fail(msg)
            return WriteCapability(secret_hex, can_write=False, skip_reason=msg)
        if response.status_code not in (200, 201):
            msg = f"join at {join_url} returned HTTP {response.status_code}: {response.text}"
            if require_writes:
                pytest.fail(msg)
            return WriteCapability(secret_hex, can_write=False, skip_reason=msg)

    probe = sign_event(secret_hex, 1, "NIP-01 conformance write probe")
    client = RelayClient(relay_url)
    try:
        client.send_json(["EVENT", probe])
        while True:
            frame = client.recv()
            if frame[0] == "OK" and len(frame) >= 2 and frame[1] == probe["id"]:
                accepted, reason = assert_valid_ok(frame, probe["id"])
                break
    finally:
        client.close()

    if accepted:
        return WriteCapability(secret_hex, can_write=True)

    prefix = message_prefix(reason)
    if prefix in ("invalid", "error") or not prefix:
        pytest.fail(
            f"Probe write of a valid signed event was rejected with {reason!r} "
            "(invalid:/error: on a valid event is a relay bug, not a write-policy skip)"
        )

    skip_reason = f"relay refused write ({reason})"
    if prefix in POLICY_REFUSAL_PREFIXES:
        if require_writes:
            pytest.fail(f"--require-writes is set, but {skip_reason}")
        return WriteCapability(secret_hex, can_write=False, skip_reason=skip_reason)

    if require_writes:
        pytest.fail(f"--require-writes is set, but {skip_reason}")
    return WriteCapability(secret_hex, can_write=False, skip_reason=skip_reason)


@pytest.fixture
def writer_key(write_capability: WriteCapability) -> str:
    if not write_capability.can_write:
        pytest.skip(write_capability.skip_reason)
    return write_capability.secret_hex


@pytest.fixture
def relay(relay_url: str, request: pytest.FixtureRequest):
    client = RelayClient(relay_url)
    yield client
    client.close()


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item: pytest.Item, call: pytest.CallInfo):
    outcome = yield
    report: pytest.TestReport = outcome.get_result()

    # Attach WebSocket transcript when a test fails so sent/received frames are visible.
    if report.failed and "relay" in getattr(item, "funcargs", {}):
        client = item.funcargs.get("relay")
        if isinstance(client, RelayClient) and client.transcript:
            report.sections.append(("WebSocket transcript", "\n".join(client.transcript)))

    marker = item.get_closest_marker("nip01")
    lines = list(marker.kwargs["lines"]) if marker else []
    results: dict[str, CaseResult] = item.config._conformance_results  # type: ignore[attr-defined]

    if report.when == "setup":
        if report.skipped:
            if hasattr(report, "wasxfail"):
                results[item.name] = CaseResult(item.name, "XFAIL", lines, str(report.wasxfail))
            else:
                reason = _extract_skip_reason(report)
                results[item.name] = CaseResult(item.name, "SKIP", lines, reason)
        elif report.failed:
            results[item.name] = CaseResult(
                item.name, "FAIL", lines, _extract_failure_summary(report.longreprtext)
            )
    elif report.when == "call":
        if hasattr(report, "wasxfail") and report.skipped:
            results[item.name] = CaseResult(item.name, "XFAIL", lines, str(report.wasxfail))
        elif hasattr(report, "wasxfail") and report.failed:
            results[item.name] = CaseResult(item.name, "XPASS", lines, str(report.wasxfail))
        elif report.skipped:
            results[item.name] = CaseResult(item.name, "SKIP", lines, _extract_skip_reason(report))
        elif report.failed:
            results[item.name] = CaseResult(
                item.name, "FAIL", lines, _extract_failure_summary(report.longreprtext)
            )
        elif report.passed:
            results[item.name] = CaseResult(item.name, "PASS", lines)


def _extract_failure_summary(longreprtext: str) -> str:
    for line in longreprtext.splitlines():
        if line.startswith("E "):
            return line[2:].strip()
    lines = [line.strip() for line in longreprtext.splitlines() if line.strip()]
    return lines[-1] if lines else ""


def _extract_skip_reason(report: pytest.TestReport) -> str:
    if isinstance(report.longrepr, tuple) and len(report.longrepr) == 3:
        text = str(report.longrepr[2])
        return text.removeprefix("Skipped: ").strip()
    return str(report.longrepr)


def _format_markdown_report(relay_url: str, cases: list[CaseResult]) -> str:
    counts = Counter(case.status for case in cases)
    lines_out = [
        f"# NIP-01 Conformance Report — `{relay_url}`",
        "",
        (
            f"- **Passed:** {counts['PASS']}  "
            f"- **Failed:** {counts['FAIL']}  "
            f"- **Skipped:** {counts['SKIP']}  "
            f"- **Known Failures (XFAIL):** {counts['XFAIL']}  "
            f"- **Unexpected Passes (XPASS):** {counts['XPASS']}"
        ),
        "",
    ]

    skipped = [c for c in cases if c.status == "SKIP"]
    if skipped:
        reason_counts = Counter(c.detail or "unspecified" for c in skipped)
        lines_out.append(f"## Skipped ({len(skipped)})")
        lines_out.append("")
        for reason, count in sorted(reason_counts.items()):
            lines_out.append(f"- `{count}` test(s): {reason}")
        lines_out.append("")

    lines_out.extend(
        [
            "## Cases",
            "",
            "| Status | Case | NIP-01 | Notes |",
            "| --- | --- | --- | --- |",
        ]
    )
    for case in cases:
        refs = ", ".join(f"[L{line}]({nip01_link(line)})" for line in case.lines)
        note = case.detail.splitlines()[0] if case.detail else ""
        note = note.replace("|", "\\|")
        lines_out.append(f"| {case.status} | `{case.name}` | {refs} | {note} |")

    return "\n".join(lines_out) + "\n"


def pytest_terminal_summary(terminalreporter, exitstatus: int, config: pytest.Config) -> None:
    results: dict[str, CaseResult] = getattr(config, "_conformance_results", {})
    if not results:
        return

    cases = list(results.values())
    counts = Counter(case.status for case in cases)
    relay_url = str(config.getoption("--relay-url")).strip()

    terminalreporter.section("NIP-01 Conformance Report")
    terminalreporter.line(f"Relay: {relay_url}")
    terminalreporter.line(
        f"Passed: {counts['PASS']} | Failed: {counts['FAIL']} | "
        f"Skipped: {counts['SKIP']} | XFail: {counts['XFAIL']} | XPass: {counts['XPASS']}"
    )

    skipped = [c for c in cases if c.status == "SKIP"]
    if skipped:
        reason_counts = Counter(c.detail or "unspecified" for c in skipped)
        terminalreporter.line(f"Skip count: {len(skipped)}")
        for reason, count in sorted(reason_counts.items()):
            terminalreporter.line(f"  - {count}x {reason}")

    for case in cases:
        refs = ", ".join(f"L{line}" for line in case.lines)
        suffix = f" — {case.detail.splitlines()[0]}" if case.detail else ""
        terminalreporter.line(f"  [{case.status}] {case.name} ({refs}){suffix}")

    report_path = str(config.getoption("--report")).strip()
    if report_path:
        out = Path(report_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(_format_markdown_report(relay_url, cases), encoding="utf-8")
        terminalreporter.line(f"Report written to {report_path}")
