import { useState, type FormEvent } from "react";
import {
  normalizeRelayUrl,
  relayUrlProblem,
  withOurRelay,
  type RelayEntry,
} from "../lib/relayList";

type Props = {
  relays: RelayEntry[];
  ourUrl: string;
  /** Other people's relays you allowed the Following feed to read from. */
  allowed?: string[];
  onForget?: (url: string) => void;
  onSave: (relays: RelayEntry[]) => Promise<void>;
  onClose: () => void;
};

/** Manage your NIP-65 relay list. Our relay is always in it, for reading and writing. */
export function RelaySettings({ relays, ourUrl, allowed = [], onForget, onSave, onClose }: Props) {
  const [draft, setDraft] = useState<RelayEntry[]>(relays);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [state, setState] = useState<"editing" | "saving" | "saved">("editing");
  const our = normalizeRelayUrl(ourUrl) ?? ourUrl;
  const list = withOurRelay(draft, ourUrl);

  function change(next: RelayEntry[]) {
    setDraft(next);
    setState("editing");
  }

  function add(e: FormEvent) {
    e.preventDefault();
    const problem = relayUrlProblem(url);
    const clean = normalizeRelayUrl(url);
    if (problem || !clean) {
      setError(problem ?? "That isn't a relay address.");
      return;
    }
    if (list.some((entry) => entry.url === clean)) {
      setError("That relay is already in your list.");
      return;
    }
    setError("");
    setUrl("");
    change([...draft, { url: clean, read: true, write: true }]);
  }

  function toggle(target: string, field: "read" | "write") {
    const next = list.map((entry) =>
      entry.url === target ? { ...entry, [field]: !entry[field] } : entry,
    );
    // A relay that's neither read nor write would vanish from the list: use Remove for that.
    if (next.some((entry) => !entry.read && !entry.write)) return;
    change(next);
  }

  async function save() {
    setState("saving");
    setError("");
    try {
      await onSave(list);
      setState("saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setState("editing");
    }
  }

  return (
    <section className="relay-settings composer" aria-label="Relays">
      <div className="event-form-header">
        <h2>Your relays</h2>
        <button type="button" className="link" onClick={onClose}>
          Back to posts
        </button>
      </div>
      <p className="muted">
        Your posts go to every relay marked “write”, and people who follow you look for them there.
        Others see this list, so they know where to find you.
      </p>
      <ul className="relay-list">
        {list.map((entry) => {
          const isOurs = entry.url === our;
          return (
            <li key={entry.url}>
              <code>{entry.url}</code>
              {isOurs ? (
                <span className="muted">Campus relay, always read and write</span>
              ) : (
                <span className="relay-controls">
                  <label>
                    <input
                      type="checkbox"
                      checked={entry.read}
                      onChange={() => toggle(entry.url, "read")}
                    />{" "}
                    read
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={entry.write}
                      onChange={() => toggle(entry.url, "write")}
                    />{" "}
                    write
                  </label>
                  <button
                    type="button"
                    className="link"
                    aria-label={`Remove ${entry.url}`}
                    onClick={() => change(draft.filter((other) => other.url !== entry.url))}
                  >
                    Remove
                  </button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <form className="relay-add" onSubmit={add}>
        <input
          aria-label="Relay address"
          placeholder="wss://relay.example.com"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <button type="submit" className="tab">
          Add
        </button>
      </form>
      {allowed.length > 0 && (
        <>
          <h3>Other relays you allowed</h3>
          <p className="muted">
            The Following feed reads people you follow from these. They aren't in your list, and
            nothing is posted to them.
          </p>
          <ul className="relay-list">
            {allowed.map((url) => (
              <li key={url}>
                <code>{url}</code>
                <button
                  type="button"
                  className="link"
                  aria-label={`Stop using ${url}`}
                  onClick={() => onForget?.(url)}
                >
                  Stop using
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="composer-footer">
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {state === "saved" && <span role="status">Saved</span>}
        <button type="button" onClick={save} disabled={state === "saving"}>
          {state === "saving" ? "Saving…" : "Save"}
        </button>
      </div>
    </section>
  );
}
