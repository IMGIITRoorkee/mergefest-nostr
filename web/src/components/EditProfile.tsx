import { useEffect, useRef, useState, type FormEvent } from "react";
import { finalizeEvent, type Event, type Relay } from "nostr-tools";
import {
  MAX_ABOUT_LENGTH,
  MAX_NAME_LENGTH,
  buildProfileContent,
  countGraphemes,
  draftFromRaw,
  isNewerProfileEvent,
  isValidHttpsUrl,
  nextProfileTimestamp,
  parseRawProfile,
  validateProfileDraft,
  type ProfileDraft,
} from "../lib/profile";

type Props = {
  relay: Relay;
  secretKey: Uint8Array;
  pubkey: string;
  connected: boolean;
  onClose: () => void;
};

const EMPTY_DRAFT: ProfileDraft = { name: "", about: "", picture: "" };
const EOSE_TIMEOUT_MS = 60_000;

export function EditProfile({ relay, secretKey, pubkey, connected, onClose }: Props) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [draft, setDraft] = useState<ProfileDraft>(EMPTY_DRAFT);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saved, setSaved] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);

  const latestEventRef = useRef<Event | null>(null);
  const rawRef = useRef<Record<string, unknown>>({});
  const dirtyRef = useRef(false);
  const eoseRef = useRef(false);

  useEffect(() => {
    let active = true;
    eoseRef.current = false;

    const sub = relay.subscribe([{ kinds: [0], authors: [pubkey] }], {
      label: "chaupal-edit-profile",
      eoseTimeout: EOSE_TIMEOUT_MS,
      onevent(event) {
        if (!active) return;
        if (!isNewerProfileEvent(event, latestEventRef.current)) return;

        const raw = parseRawProfile(event);
        if (!raw) {
          setStatus("error");
          return;
        }

        const isSubsequentUpdate = latestEventRef.current !== null && eoseRef.current;
        latestEventRef.current = event;
        rawRef.current = raw;

        if (isSubsequentUpdate && dirtyRef.current) {
          setConflict(true);
        } else {
          setDraft(draftFromRaw(raw));
          dirtyRef.current = false;
          setConflict(false);
        }
      },
      oneose() {
        if (!active) return;
        if (!relay.connected) {
          setStatus("error");
          return;
        }
        eoseRef.current = true;
        setStatus((current) => (current === "error" ? "error" : "ready"));
      },
    });

    return () => {
      active = false;
      sub.close();
    };
  }, [relay, pubkey]);

  function updateField<K extends keyof ProfileDraft>(field: K, value: ProfileDraft[K]) {
    dirtyRef.current = true;
    setSaved(false);
    setSaveError("");
    if (field === "picture") setPreviewFailed(false);
    setDraft((prev) => ({ ...prev, [field]: value }));
  }

  function loadLatestFromRelay() {
    setDraft(draftFromRaw(rawRef.current));
    dirtyRef.current = false;
    setConflict(false);
    setSaveError("");
    setPreviewFailed(false);
  }

  const errors = validateProfileDraft(draft);
  const hasErrors = Boolean(errors.name || errors.about || errors.picture);
  const pictureTrimmed = draft.picture.trim();
  const canPreview = pictureTrimmed.length > 0 && isValidHttpsUrl(pictureTrimmed);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (status !== "ready" || !connected || hasErrors || saving) return;

    setSaving(true);
    setSaveError("");
    setSaved(false);

    try {
      const createdAt = nextProfileTimestamp(latestEventRef.current?.created_at ?? null);
      const content = buildProfileContent(rawRef.current, draft);
      const signed = finalizeEvent(
        {
          kind: 0,
          created_at: createdAt,
          tags: latestEventRef.current?.tags ?? [],
          content,
        },
        secretKey,
      );

      await relay.publish(signed);

      latestEventRef.current = signed;
      rawRef.current = parseRawProfile(signed) ?? {};
      dirtyRef.current = false;
      setConflict(false);
      setSaved(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not save profile.";
      setSaveError(message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel" aria-label="Edit profile">
      <div className="panel-header" style={{ display: "flex", justifyContent: "space-between" }}>
        <h2>Edit profile</h2>
        <button type="button" className="link" onClick={onClose}>
          Close
        </button>
      </div>

      {status === "loading" && <p className="muted">Loading your current profile…</p>}
      {status === "error" && (
        <p className="error">
          Could not load your existing profile. Saving is disabled so nothing is overwritten.
        </p>
      )}

      {conflict && (
        <div className="warning" role="alert">
          <p>
            Your profile was updated in another tab. Saving now will keep unknown fields, or you can
            load the latest version first.
          </p>
          <button type="button" className="link" onClick={loadLatestFromRelay}>
            Load latest
          </button>
        </div>
      )}

      <form onSubmit={handleSubmit}>
        <label htmlFor="profile-name">
          Display name ({countGraphemes(draft.name.trim())}/{MAX_NAME_LENGTH})
        </label>
        <input
          id="profile-name"
          type="text"
          value={draft.name}
          disabled={status !== "ready" || saving}
          onChange={(e) => updateField("name", e.target.value)}
        />
        {errors.name && <p className="error">{errors.name}</p>}

        <label htmlFor="profile-about">
          About ({countGraphemes(draft.about.trim())}/{MAX_ABOUT_LENGTH})
        </label>
        <textarea
          id="profile-about"
          rows={3}
          value={draft.about}
          disabled={status !== "ready" || saving}
          onChange={(e) => updateField("about", e.target.value)}
        />
        {errors.about && <p className="error">{errors.about}</p>}

        <label htmlFor="profile-picture">Picture URL (https://)</label>
        <input
          id="profile-picture"
          type="url"
          placeholder="https://example.com/avatar.png"
          value={draft.picture}
          disabled={status !== "ready" || saving}
          onChange={(e) => updateField("picture", e.target.value)}
        />
        {errors.picture && <p className="error">{errors.picture}</p>}

        {canPreview && (
          <div style={{ marginTop: "0.5rem" }}>
            {previewFailed ? (
              <p className="muted">Could not load preview image.</p>
            ) : (
              <img
                src={pictureTrimmed}
                alt="Profile preview"
                width={64}
                height={64}
                style={{ borderRadius: "50%", objectFit: "cover" }}
                onError={() => setPreviewFailed(true)}
              />
            )}
          </div>
        )}

        {saveError && (
          <p className="error" role="alert">
            {saveError}
          </p>
        )}
        {saved && <p className="muted">Profile saved.</p>}

        <div style={{ marginTop: "0.75rem", display: "flex", gap: "0.5rem" }}>
          <button type="submit" disabled={status !== "ready" || !connected || hasErrors || saving}>
            {saving ? "Saving…" : "Save profile"}
          </button>
          <button type="button" className="link" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </section>
  );
}
