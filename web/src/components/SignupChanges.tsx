import { useEffect, useState } from "react";
import {
  describeChange,
  describeDetails,
  onSignupsChanged,
  signupRequest,
  signupsChanged,
  type SignupChange,
} from "../lib/signups";

type Props = { secret: Uint8Array; handles: Map<string, string> };

/** Says when an event you signed up for has moved or is gone. Checked when the app is opened. */
export function SignupChanges({ secret, handles }: Props) {
  const [changes, setChanges] = useState<SignupChange[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let latest = 0;
    async function check() {
      if (document.visibilityState === "hidden") return;
      const request = ++latest;
      try {
        const reply = await signupRequest(secret, { action: "changes" });
        if (request === latest) setChanges(reply?.changes ?? []);
      } catch {
        // Offline, or the relay is down. It's checked again when the app comes back into view.
      }
    }
    void check();
    const stop = onSignupsChanged(check);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    return () => {
      latest = -1;
      stop();
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
    };
  }, [secret]);

  async function send(payload: Parameters<typeof signupRequest>[1]) {
    setBusy(true);
    setError("");
    try {
      await signupRequest(secret, payload);
    } catch {
      setError("That didn't go through. Try again.");
    } finally {
      setBusy(false);
      // Also after an error: a lost reply can still mean it worked.
      signupsChanged();
    }
  }

  if (!changes.length) return null;
  return (
    <section className="signup-changes" aria-label="Changes to your events" role="status">
      {changes.map((change) => {
        const { workshop } = change;
        const handle = handles.get(workshop.split(":")[1]);
        return (
          <div key={workshop}>
            <p>
              {change.removed
                ? `This event was removed: ${[handle && `@${handle}`, describeDetails(change.old)].filter(Boolean).join(", ")}`
                : describeChange(change.changed)}
            </p>
            <button
              type="button"
              className="event-btn"
              disabled={busy}
              onClick={() =>
                send({
                  action: "seen",
                  workshop,
                  seen: change.removed ? null : change.changed.new,
                })
              }
            >
              Got it
            </button>
            {!change.removed && (
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => send({ action: "leave", workshop, revision: change.revision })}
              >
                {change.seated ? "Give up seat" : "Leave waitlist"}
              </button>
            )}
          </div>
        );
      })}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
