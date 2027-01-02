import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { Event, Relay } from "nostr-tools";
import {
  APPROVAL_KIND,
  buildApprovalEvent,
  buildCommunityEvent,
  buildCommunityPostEvent,
  communityAddress,
  COMMUNITY_KIND,
  COMMUNITY_POST_KIND,
  nextEventTimestamp,
  partitionClubPosts,
  upsertCommunity,
  type Community,
} from "../lib/communities";
import type { Handles } from "../lib/handles";
import { shortKey } from "../lib/keys";
import { useShownProfiles } from "../lib/misleadingNames";
import { parseProfile, type Profile } from "../lib/posts";
import { subscribeToPosts } from "../lib/relay";
import { Post } from "./Post";
import { Report } from "./Report";

const HEX_64 = /^[0-9a-f]{64}$/;
const SLUG = /^[a-z0-9][a-z0-9-_]{1,39}$/;
const PROFILE_KIND = 0;

type Props = {
  relay: Relay;
  handles: Handles;
  secretKey?: Uint8Array | null;
  pubkey?: string | null;
  connected?: boolean;
  canCreateCommunity?: boolean;
};

function resolveMemberInput(raw: string, handles: Handles): string | null {
  const cleaned = raw.trim().replace(/^@/, "").toLowerCase();
  if (!cleaned) return null;
  if (HEX_64.test(cleaned)) return cleaned;
  for (const [key, handle] of handles.entries()) {
    if (handle.toLowerCase() === cleaned) return key;
  }
  return null;
}

export function Clubs({
  relay,
  handles,
  secretKey = null,
  pubkey = null,
  connected = true,
  canCreateCommunity = false,
}: Props) {
  const [communities, setCommunities] = useState((): Map<string, Community> => new Map());
  const [loadingList, setLoadingList] = useState(true);
  const [selectedAddress, setSelectedAddress] = useState<string | null>(null);

  const [postsById, setPostsById] = useState((): Map<string, Event> => new Map());
  const [approvalsById, setApprovalsById] = useState((): Map<string, Event> => new Map());
  const [savedProfiles, setProfiles] = useState<Record<string, Profile>>({});
  const profiles = useShownProfiles(savedProfiles);
  const [loadedPostsKey, setLoadedPostsKey] = useState<string | null>(null);
  const [postsAttempt, setPostsAttempt] = useState(0);
  const [visibilityVersion, setVisibilityVersion] = useState(0);
  const visibility = useRef<string | null>(null);
  const requestedProfiles = useRef<Set<string>>(new Set());

  const [creating, setCreating] = useState(false);
  const [slug, setSlug] = useState("");
  const [clubName, setClubName] = useState("");
  const [clubDesc, setClubDesc] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [postText, setPostText] = useState("");
  const [postError, setPostError] = useState<string | null>(null);
  const [modInput, setModInput] = useState("");
  const [modError, setModError] = useState<string | null>(null);

  useEffect(() => {
    requestedProfiles.current = new Set();
    let active = true;
    const sub = relay.subscribe([{ kinds: [COMMUNITY_KIND] }], {
      onevent(event) {
        if (!active) return;
        if (event.kind === COMMUNITY_KIND) {
          setCommunities((prev) => upsertCommunity(prev, event));
        }
      },
      oneose() {
        if (active) setLoadingList(false);
      },
    });
    return () => {
      active = false;
      sub.close();
    };
  }, [relay]);

  const selected = selectedAddress ? (communities.get(selectedAddress) ?? null) : null;

  const postsKey = selectedAddress ? `${selectedAddress}:${visibilityVersion}` : null;
  const loadingPosts = postsKey !== null && loadedPostsKey !== postsKey;

  useEffect(() => {
    if (!selectedAddress || !postsKey) return;
    return subscribeToPosts(
      relay,
      [
        { kinds: [COMMUNITY_POST_KIND], "#a": [selectedAddress] },
        { kinds: [APPROVAL_KIND], "#a": [selectedAddress] },
      ],
      {
        onevent(event) {
          if (event.kind === COMMUNITY_POST_KIND) {
            setPostsById((prev) => {
              if (prev.has(event.id)) return prev;
              const next = new Map(prev);
              next.set(event.id, event);
              return next;
            });
          } else if (event.kind === APPROVAL_KIND) {
            setApprovalsById((prev) => {
              if (prev.has(event.id)) return prev;
              const next = new Map(prev);
              next.set(event.id, event);
              return next;
            });
          }
        },
        oneose() {
          setLoadedPostsKey(postsKey);
        },
        ontimeout() {
          setPostsAttempt((n) => n + 1);
        },
        onvisibility(version) {
          if (visibility.current !== null && visibility.current !== version) {
            setPostsById(new Map());
            setApprovalsById(new Map());
            setVisibilityVersion((v) => v + 1);
          }
          visibility.current = version;
        },
      },
    );
  }, [relay, selectedAddress, postsKey, postsAttempt]);

  // Fetch profiles only for authors of posts shown on the opened club page.
  const authorKeys = useMemo(() => {
    const authors = new Set<string>();
    for (const post of postsById.values()) authors.add(post.pubkey);
    return [...authors].sort().join(",");
  }, [postsById]);

  useEffect(() => {
    if (!authorKeys) return;
    const missing = authorKeys.split(",").filter((pk) => !requestedProfiles.current.has(pk));
    if (missing.length === 0) return;
    for (const pk of missing) requestedProfiles.current.add(pk);

    let close: (() => void) | null = null;
    const done = () => {
      close?.();
      close = null;
    };
    const failed = () => {
      for (const pk of missing) requestedProfiles.current.delete(pk);
      done();
    };
    close = subscribeToPosts(relay, [{ kinds: [PROFILE_KIND], authors: missing }], {
      onevent(event) {
        if (event.kind !== PROFILE_KIND) return;
        const parsed = parseProfile(event);
        if (!parsed) return;
        setProfiles((current) => {
          const old = current[event.pubkey];
          if (old && old.createdAt >= parsed.createdAt) return current;
          return { ...current, [event.pubkey]: parsed };
        });
      },
      oneose: done,
      ontimeout: failed,
      onclose: failed,
    });
    return done;
  }, [relay, authorKeys]);

  const communityList = useMemo(
    () => [...communities.values()].sort((a, b) => a.name.localeCompare(b.name)),
    [communities],
  );

  const buckets = useMemo(() => {
    if (!selected) return null;
    return partitionClubPosts(
      selected,
      [...postsById.values()],
      [...approvalsById.values()],
      pubkey,
    );
  }, [selected, postsById, approvalsById, pubkey]);

  function selectClub(address: string | null) {
    setSelectedAddress(address);
    setPostsById(new Map());
    setApprovalsById(new Map());
    setLoadedPostsKey(null);
    setPostError(null);
    setModError(null);
  }

  async function handleCreateClub(event: FormEvent) {
    event.preventDefault();
    if (!secretKey || !pubkey) return;
    const cleanSlug = slug.trim().toLowerCase();
    const cleanName = clubName.trim();
    if (!SLUG.test(cleanSlug)) {
      setCreateError("Slug must be 2-40 lowercase letters, digits, hyphens, or underscores.");
      return;
    }
    if (!cleanName) {
      setCreateError("Enter a name for the club page.");
      return;
    }
    const address = communityAddress(pubkey, cleanSlug);
    if (communities.has(address)) {
      setCreateError("You already have a club page with that ID.");
      return;
    }
    setBusy(true);
    setCreateError(null);
    try {
      const signed = buildCommunityEvent(secretKey, {
        d: cleanSlug,
        name: cleanName,
        description: clubDesc.trim(),
        moderators: [pubkey],
      });
      await relay.publish(signed);
      setCommunities((prev) => upsertCommunity(prev, signed));
      setCreating(false);
      setSlug("");
      setClubName("");
      setClubDesc("");
      selectClub(address);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "Could not create club page.");
    } finally {
      setBusy(false);
    }
  }

  async function handlePostToClub(event: FormEvent) {
    event.preventDefault();
    if (!secretKey || !selected) return;
    const body = postText.trim();
    if (!body) return;
    setBusy(true);
    setPostError(null);
    try {
      const signed = buildCommunityPostEvent(secretKey, selected, body);
      await relay.publish(signed);
      setPostsById((prev) => {
        const next = new Map(prev);
        next.set(signed.id, signed);
        return next;
      });
      setPostText("");
    } catch (err) {
      setPostError(err instanceof Error ? err.message : "Could not send post.");
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove(post: Event) {
    if (!secretKey || !selected) return;
    setBusy(true);
    setPostError(null);
    try {
      const approval = buildApprovalEvent(secretKey, selected, post);
      await relay.publish(approval);
      setApprovalsById((prev) => {
        const next = new Map(prev);
        next.set(approval.id, approval);
        return next;
      });
    } catch (err) {
      setPostError(err instanceof Error ? err.message : "Could not approve post.");
    } finally {
      setBusy(false);
    }
  }

  async function updateModerators(nextMods: string[]) {
    if (!secretKey || !selected) return;
    setBusy(true);
    setModError(null);
    try {
      const nextCreatedAt = nextEventTimestamp(selected.event.created_at);
      const updated = buildCommunityEvent(
        secretKey,
        {
          d: selected.d,
          name: selected.name,
          description: selected.description,
          moderators: nextMods,
        },
        nextCreatedAt,
      );
      await relay.publish(updated);
      setCommunities((prev) => upsertCommunity(prev, updated));
    } catch (err) {
      setModError(err instanceof Error ? err.message : "Could not update moderators.");
    } finally {
      setBusy(false);
    }
  }

  async function handleAddModerator(event: FormEvent) {
    event.preventDefault();
    if (!selected) return;
    const resolved = resolveMemberInput(modInput, handles);
    if (!resolved) {
      setModError("Enter an existing @handle or 64-character hex public key.");
      return;
    }
    if (selected.moderators.includes(resolved)) {
      setModError("That member is already a moderator.");
      return;
    }
    await updateModerators([...selected.moderators, resolved]);
    setModInput("");
  }

  if (selected && buckets) {
    const isOwner = pubkey === selected.pubkey;
    const ownerHandle = handles.get(selected.pubkey);
    return (
      <section className="club-page" aria-label={selected.name}>
        <header className="club-header">
          <button type="button" className="link" onClick={() => selectClub(null)}>
            Back to all clubs
          </button>
          <h2>{selected.name}</h2>
          <p className="muted">
            {ownerHandle ? `@${ownerHandle}` : shortKey(selected.pubkey)}
            {selected.description ? ` - ${selected.description}` : ""}
          </p>
          <p className="club-mods-line">
            <strong>Moderators:</strong>{" "}
            {selected.moderators.length > 0
              ? selected.moderators
                  .map((m) => {
                    const h = handles.get(m);
                    return h ? `@${h}` : shortKey(m);
                  })
                  .join(", ")
              : "None"}
          </p>
        </header>

        {isOwner && secretKey && (
          <section className="club-mod-editor" aria-label="Manage moderators">
            <h3>Manage moderators</h3>
            {selected.moderators.length > 0 && (
              <ul className="club-mod-list">
                {selected.moderators.map((mod) => {
                  const h = handles.get(mod);
                  return (
                    <li key={mod}>
                      <span>{h ? `@${h}` : shortKey(mod)}</span>
                      <button
                        type="button"
                        className="link"
                        disabled={busy || !connected}
                        onClick={() =>
                          updateModerators(selected.moderators.filter((m) => m !== mod))
                        }
                      >
                        Remove
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <form className="club-mod-form" onSubmit={handleAddModerator}>
              <input
                type="text"
                value={modInput}
                onChange={(e) => setModInput(e.target.value)}
                placeholder="@handle or hex pubkey"
                aria-label="Add moderator"
                disabled={busy || !connected}
              />
              <button type="submit" disabled={busy || !connected || !modInput.trim()}>
                Add moderator
              </button>
            </form>
            {modError && <p className="error">{modError}</p>}
          </section>
        )}

        {secretKey && (
          <form className="composer club-composer" onSubmit={handlePostToClub}>
            <textarea
              rows={3}
              value={postText}
              onChange={(e) => setPostText(e.target.value)}
              placeholder={`Post to ${selected.name}...`}
              aria-label={`Post to ${selected.name}`}
              disabled={busy || !connected}
            />
            <div className="composer-footer">
              <span className="muted">Posts appear once a moderator approves them.</span>
              <button type="submit" disabled={busy || !connected || !postText.trim()}>
                Post to club
              </button>
            </div>
            {postError && <p className="error">{postError}</p>}
          </form>
        )}

        {buckets.pendingForMod.length > 0 && (
          <section className="club-section" aria-label="Pending approval">
            <h3>Pending approval ({buckets.pendingForMod.length})</h3>
            {buckets.pendingForMod.map((post) => (
              <Post
                key={post.id}
                event={post}
                profile={profiles[post.pubkey]}
                handle={handles.get(post.pubkey)}
                context="Waiting for a moderator"
              >
                <button
                  type="button"
                  disabled={busy || !connected}
                  onClick={() => handleApprove(post)}
                >
                  Approve
                </button>
                {secretKey && <Report post={post} relay={relay} secretKey={secretKey} />}
              </Post>
            ))}
          </section>
        )}

        {buckets.pendingForAuthor.length > 0 && (
          <section className="club-section" aria-label="Your pending posts">
            <h3>Waiting for a moderator</h3>
            {buckets.pendingForAuthor.map((post) => (
              <Post
                key={post.id}
                event={post}
                profile={profiles[post.pubkey]}
                handle={handles.get(post.pubkey)}
                context="Waiting for a moderator"
              />
            ))}
          </section>
        )}

        <section className="club-section" aria-label="Approved posts">
          <h3>Approved posts</h3>
          {loadingPosts && <p className="muted">Loading posts...</p>}
          {!loadingPosts && buckets.approved.length === 0 ? (
            <p className="muted">No approved posts yet.</p>
          ) : (
            buckets.approved.map((post) => (
              <Post
                key={post.id}
                event={post}
                profile={profiles[post.pubkey]}
                handle={handles.get(post.pubkey)}
              >
                {secretKey && <Report post={post} relay={relay} secretKey={secretKey} />}
              </Post>
            ))
          )}
        </section>
      </section>
    );
  }

  return (
    <section className="clubs-directory" aria-label="Club pages">
      <div className="clubs-directory-header">
        <h2>Club pages</h2>
        {canCreateCommunity && secretKey && (
          <button
            type="button"
            disabled={!connected || loadingList}
            onClick={() => setCreating((open) => !open)}
          >
            {creating ? "Cancel" : "Create club page"}
          </button>
        )}
      </div>

      {creating && canCreateCommunity && secretKey && (
        <form className="club-create-form" onSubmit={handleCreateClub}>
          <label>
            Page ID (slug)
            <input
              type="text"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="e.g. robotics"
              disabled={busy}
            />
          </label>
          <label>
            Club name
            <input
              type="text"
              value={clubName}
              onChange={(e) => setClubName(e.target.value)}
              placeholder="e.g. Robotics Club"
              disabled={busy}
            />
          </label>
          <label>
            Description
            <input
              type="text"
              value={clubDesc}
              onChange={(e) => setClubDesc(e.target.value)}
              placeholder="What this page is for"
              disabled={busy}
            />
          </label>
          {createError && <p className="error">{createError}</p>}
          <button type="submit" disabled={busy || !connected}>
            Create page
          </button>
        </form>
      )}

      {loadingList ? (
        <p className="muted">Loading club pages...</p>
      ) : communityList.length === 0 ? (
        <p className="muted">No club pages yet.</p>
      ) : (
        <ul className="club-list">
          {communityList.map((club) => {
            const ownerHandle = handles.get(club.pubkey);
            return (
              <li key={club.address} className="club-card">
                <div>
                  <strong>{club.name}</strong>{" "}
                  <span className="muted">
                    {ownerHandle ? `@${ownerHandle}` : shortKey(club.pubkey)}
                  </span>
                  {club.description && <p className="muted">{club.description}</p>}
                </div>
                <button type="button" onClick={() => selectClub(club.address)}>
                  Open page
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
