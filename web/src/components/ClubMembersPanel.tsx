import { useCallback, useEffect, useState, type FormEvent } from "react";
import { nip19 } from "nostr-tools";
import {
  addClubMember,
  listClubMembers,
  removeClubMember,
  type ClubMember,
  type ClubRole,
  type ManagedClub,
} from "../lib/clubSigner";
import type { Handles } from "../lib/handles";
import { shortKey } from "../lib/keys";

const HEX_64 = /^[0-9a-f]{64}$/;

type Props = {
  secretKey: Uint8Array;
  myPubkey: string;
  clubs: ManagedClub[];
  handles: Handles;
  onClubsChanged?: () => void;
  onClose: () => void;
};

function resolvePubkey(raw: string, handles: Handles): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (HEX_64.test(lower)) return lower;
  if (lower.startsWith("npub1")) {
    try {
      const decoded = nip19.decode(lower);
      if (decoded.type === "npub") return decoded.data;
    } catch {
      return null;
    }
  }
  const needle = lower.startsWith("@") ? lower.slice(1) : lower;
  for (const [pk, handle] of handles.entries()) {
    if (handle.toLowerCase() === needle) return pk;
  }
  return null;
}

export function ClubMembersPanel({
  secretKey,
  myPubkey,
  clubs,
  handles,
  onClubsChanged,
  onClose,
}: Props) {
  const [selectedPubkey, setSelectedPubkey] = useState<string>(clubs[0]?.pubkey ?? "");
  const activeClub = clubs.find((c) => c.pubkey === selectedPubkey) ?? clubs[0] ?? null;
  const activeClubPubkey = activeClub?.pubkey ?? "";

  const [members, setMembers] = useState<ClubMember[]>([]);
  const [loadedClub, setLoadedClub] = useState<string>("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const [input, setInput] = useState("");
  const [role, setRole] = useState<ClubRole>("member");

  const loadMembers = useCallback(
    async (clubPk: string, signal?: AbortSignal) => {
      if (!clubPk) return;
      try {
        const list = await listClubMembers(secretKey, clubPk, signal);
        if (signal?.aborted) return;
        setMembers(list);
        setLoadedClub(clubPk);
        setError("");
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoadedClub(clubPk);
      }
    },
    [secretKey],
  );

  useEffect(() => {
    if (!activeClubPubkey) return;
    const controller = new AbortController();
    listClubMembers(secretKey, activeClubPubkey, controller.signal).then(
      (list) => {
        if (controller.signal.aborted) return;
        setMembers(list);
        setLoadedClub(activeClubPubkey);
        setError("");
      },
      (err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoadedClub(activeClubPubkey);
      },
    );
    return () => controller.abort();
  }, [activeClubPubkey, secretKey]);

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    if (!activeClubPubkey || busy) return;
    const target = resolvePubkey(input, handles);
    if (!target) {
      setError("Enter a member's @handle, npub, or 64-character hex key.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await addClubMember(secretKey, activeClubPubkey, target, role);
      setInput("");
      setRole("member");
      await loadMembers(activeClubPubkey);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(memberPubkey: string) {
    if (!activeClubPubkey || busy) return;
    setBusy(true);
    setError("");
    try {
      await removeClubMember(secretKey, activeClubPubkey, memberPubkey);
      if (memberPubkey === myPubkey) {
        onClubsChanged?.();
      } else {
        await loadMembers(activeClubPubkey);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (!activeClub) return null;
  const loading = loadedClub !== activeClubPubkey;

  return (
    <section className="club-members-panel" aria-label="Club posting members">
      <div className="club-members-header">
        <strong>Manage club members</strong>
        <button type="button" className="link" onClick={onClose}>
          Close
        </button>
      </div>

      {clubs.length > 1 && (
        <label className="club-members-select">
          Club
          <select
            value={activeClubPubkey}
            onChange={(e) => {
              setSelectedPubkey(e.target.value);
              setError("");
            }}
          >
            {clubs.map((c) => (
              <option key={c.pubkey} value={c.pubkey}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      )}

      <p className="club-members-subtitle">
        {activeClub.name} ({shortKey(activeClub.pubkey)}) ? members can post as the club without
        ever seeing its secret key.
      </p>

      <form className="club-members-form" onSubmit={handleAdd}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="@handle, npub, or hex pubkey"
          aria-label="Member handle or pubkey"
          disabled={busy}
        />
        <select
          aria-label="Member role"
          value={role}
          onChange={(e) => setRole(e.target.value as ClubRole)}
          disabled={busy}
        >
          <option value="member">Member</option>
          <option value="admin">Admin</option>
        </select>
        <button type="submit" disabled={busy || !input.trim()}>
          Add member
        </button>
      </form>

      {error && <p className="error">{error}</p>}

      {loading ? (
        <p className="club-members-empty">Loading members...</p>
      ) : members.length === 0 ? (
        <p className="club-members-empty">No members yet.</p>
      ) : (
        <ul className="club-members-list">
          {members.map((m) => {
            const handle = handles.get(m.pubkey);
            return (
              <li key={m.pubkey}>
                <span>
                  {handle ? `@${handle}` : shortKey(m.pubkey)}{" "}
                  <span className="club-member-role">{m.role}</span>
                </span>
                <button
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={() => void handleRemove(m.pubkey)}
                >
                  {m.pubkey === myPubkey ? "Step down" : "Remove"}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
