"""One relay worker's counters. Only a scrape needs to format them or count subscriptions."""


class Metrics:
    def __init__(self):
        self.accepted = 0
        self.refused = dict.fromkeys(
            ("invalid", "restricted", "duplicate", "rate-limited", "other"), 0
        )
        self.slow_drops = 0
        self.req_count = 0
        self.req_seconds = 0.0

    def event(self, accepted: bool, message: str) -> None:
        # A duplicate gets OK true, but it didn't add an event. Never label by free text.
        reason = message.partition(":")[0]
        if accepted and reason != "duplicate":
            self.accepted += 1
        else:
            self.refused[reason if reason in self.refused else "other"] += 1

    def req_finished(self, seconds: float) -> None:
        self.req_count += 1
        self.req_seconds += seconds

    def render(self, connections: int, subscriptions: int) -> str:
        refused = "\n".join(
            f'chaupal_events_refused_total{{reason="{reason}"}} {count}'
            for reason, count in self.refused.items()
        )
        return f"""# HELP chaupal_connections Open WebSocket connections.
# TYPE chaupal_connections gauge
chaupal_connections {connections}
# HELP chaupal_subscriptions Open REQ subscriptions.
# TYPE chaupal_subscriptions gauge
chaupal_subscriptions {subscriptions}
# HELP chaupal_events_accepted_total New events accepted by this worker.
# TYPE chaupal_events_accepted_total counter
chaupal_events_accepted_total {self.accepted}
# HELP chaupal_events_refused_total Events refused or already stored.
# TYPE chaupal_events_refused_total counter
{refused}
# HELP chaupal_slow_clients_dropped_total Clients dropped for reading too slowly.
# TYPE chaupal_slow_clients_dropped_total counter
chaupal_slow_clients_dropped_total {self.slow_drops}
# HELP chaupal_req_duration_seconds Time from handling a REQ to sending its EOSE.
# TYPE chaupal_req_duration_seconds summary
chaupal_req_duration_seconds_count {self.req_count}
chaupal_req_duration_seconds_sum {self.req_seconds}
"""
