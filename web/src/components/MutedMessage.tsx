import { useEffect, useRef, useState } from "react";

const SHOW_FOR_MS = 10_000;

type Props = { name: string; onUndo: () => Promise<void>; onDone: () => void };

/** "Muted Riya. Undo", at the bottom of the screen for a few seconds. */
export function MutedMessage({ name, onUndo, onDone }: Props) {
  const undoButton = useRef<HTMLButtonElement>(null);
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // The Mute button went away with its post. If that lost your place on the page, Undo is next.
  useEffect(() => {
    if (document.activeElement === document.body)
      undoButton.current?.focus({ preventScroll: true });
  }, []);

  // Never taken away while you're on it.
  useEffect(() => {
    if (focused || busy) return;
    const timer = setTimeout(onDone, SHOW_FOR_MS);
    return () => clearTimeout(timer);
  }, [focused, busy, onDone]);

  async function undo() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onUndo();
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <div className="muted-message">
      <span>Muted {name}.</span>
      <button
        ref={undoButton}
        type="button"
        className="link"
        aria-disabled={busy}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onClick={undo}
      >
        Undo
      </button>
      {error && <span className="error">{error}</span>}
    </div>
  );
}
