import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Relay } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { shortKey } from "../lib/keys";
import type { MuteChange } from "../lib/muteList";
import { cleanWord, type Mutes } from "../lib/mutes";
import { parseProfile, type Profile } from "../lib/posts";
import { subscribeToPosts } from "../lib/relay";

type Props = {
  mutes: Mutes;
  loaded: boolean;
  relay: Relay;
  handles: Handles;
  onChange: (change: MuteChange) => Promise<void>;
  onClose: () => void;
};

/** See and change who and what you've muted. Each change is saved straight away. */
export function MutedSettings({ mutes, loaded, relay, handles, onChange, onClose }: Props) {
  const [word, setWord] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const heading = useRef<HTMLHeadingElement>(null);

  const peopleKey = mutes.people.join(" ");
  useEffect(() => {
    if (!peopleKey) return;
    return subscribeToPosts(relay, [{ kinds: [0], authors: peopleKey.split(" ") }], {
      onevent(event) {
        const profile = event.kind === 0 ? parseProfile(event) : null;
        if (!profile) return;
        setProfiles((current) => {
          const old = current[event.pubkey];
          if (old && old.createdAt >= profile.createdAt) return current;
          return { ...current, [event.pubkey]: profile };
        });
      },
      oneose() {},
      ontimeout() {},
    });
  }, [relay, peopleKey]);

  async function change(next: MuteChange): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      await onChange(next);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(e: FormEvent) {
    e.preventDefault();
    const clean = cleanWord(word);
    if (!clean) return setError("Type a word to mute.");
    if (mutes.words.includes(clean)) return setError("You've already muted that word.");
    if (await change({ type: "word", value: clean, mute: true })) setWord("");
  }

  async function remove(type: MuteChange["type"], value: string) {
    // The button goes away with its row, so keyboard users carry on from the top of the list.
    if (await change({ type, value, mute: false })) heading.current?.focus();
  }

  const row = (type: MuteChange["type"], value: string, name: string) => (
    <li key={value}>
      <span>{name}</span>
      <button
        type="button"
        className="link"
        aria-label={`Unmute ${name}`}
        disabled={busy}
        onClick={() => remove(type, value)}
      >
        Remove
      </button>
    </li>
  );

  return (
    <section className="relay-settings composer" aria-label="Muted">
      <div className="event-form-header">
        <h2 ref={heading} tabIndex={-1}>
          Muted
        </h2>
        <button type="button" className="link" onClick={onClose}>
          Back to posts
        </button>
      </div>
      <p className="muted">
        You don't see posts from these people or with these words. They aren't told, but your list
        is saved as a public relay event, so anyone who looks can see it.
      </p>
      {!loaded && <p className="muted">Loading your mute list…</p>}
      <h3>People</h3>
      {mutes.people.length > 0 ? (
        <ul className="relay-list" aria-label="Muted people">
          {mutes.people.map((key) =>
            row("p", key, profiles[key]?.name || handles.get(key) || shortKey(key)),
          )}
        </ul>
      ) : (
        loaded && <p className="muted">Nobody. Use “Mute” under a post to add someone.</p>
      )}
      <h3>Words</h3>
      {mutes.words.length > 0 && (
        <ul className="relay-list" aria-label="Muted words">
          {mutes.words.map((value) => row("word", value, value))}
        </ul>
      )}
      <form className="relay-add" onSubmit={add}>
        <input
          aria-label="Word to mute"
          placeholder="A word, like quiz or क्विज़"
          maxLength={100}
          value={word}
          onChange={(e) => setWord(e.target.value)}
        />
        <button type="submit" className="tab" disabled={busy}>
          Mute word
        </button>
      </form>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  );
}
