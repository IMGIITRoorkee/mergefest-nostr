import { useEffect, useRef, useState } from "react";
import type { Event, Relay } from "nostr-tools";
import type { CalendarEvent } from "../lib/events";
import type { Handles } from "../lib/handles";
import { decodePublicKey, encodePublicKey, shortKey } from "../lib/keys";
import { parseProfile, type Profile } from "../lib/posts";
import { isValidHttpsUrl } from "../lib/profile";
import { subscribeToPosts } from "../lib/relay";
import { followLink, type Route } from "../lib/route";
import { Feed } from "./Feed";
import { FollowButton } from "./FollowButton";
import { RoleBadge } from "./RoleBadge";

type Props = {
  route: Extract<Route, { page: "member" | "author" }>;
  relay: Relay | null;
  handles: Handles;
  secretKey?: Uint8Array | null;
  currentPubkey?: string | null;
  connected?: boolean;
  publishPost?: (event: Event) => Promise<unknown>;
  onRetry?: (event: Event, urls: string[]) => void;
  followingPubkeys?: readonly string[];
  onToggleFollow?: (pubkey: string) => Promise<void> | void;
  canCreateEvents?: boolean;
  onEditEvent?: (event: CalendarEvent) => void;
};

export function AuthorProfile(props: Props) {
  const { route, relay, handles, secretKey, currentPubkey, followingPubkeys, onToggleFollow } =
    props;
  const resolvedPubkey =
    route.page === "author"
      ? decodePublicKey(route.rawAuthor)
      : ([...handles].find(([, h]) => h.toLowerCase() === route.handle)?.[0] ?? null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [failedPicture, setFailedPicture] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copying" | "copied" | "manual">("idle");
  const [followError, setFollowError] = useState("");
  const [profileAttempt, setProfileAttempt] = useState(0);
  const visibility = useRef<string | null>(null);
  const hasProfile = useRef(false);

  useEffect(() => {
    if (!relay || !resolvedPubkey) return;
    return subscribeToPosts(relay, [{ kinds: [0], authors: [resolvedPubkey], limit: 1 }], {
      onevent(event) {
        if (event.kind !== 0 || event.pubkey !== resolvedPubkey) return;
        const parsed = parseProfile(event);
        if (parsed) {
          hasProfile.current = true;
          setProfile((c) => (c && c.createdAt >= parsed.createdAt ? c : parsed));
        }
      },
      oneose() {},
      ontimeout() {},
      onvisibility(version) {
        if ((visibility.current !== null || hasProfile.current) && visibility.current !== version) {
          hasProfile.current = false;
          setProfile(null);
          setFailedPicture(null);
          setProfileAttempt((n) => n + 1);
        }
        visibility.current = version;
      },
    });
  }, [relay, resolvedPubkey, profileAttempt]);

  useEffect(() => {
    if (copyStatus !== "copied") return;
    const t = window.setTimeout(() => setCopyStatus("idle"), 2000);
    return () => window.clearTimeout(t);
  }, [copyStatus]);

  const navLinks = (
    <div className="author-nav-links">
      <a href="/" onClick={followLink}>
        Back to feed
      </a>
      <a href="/?view=directory" onClick={followLink}>
        Directory
      </a>
    </div>
  );

  if (route.page === "author" && !resolvedPubkey) {
    return (
      <section className="author-view" aria-label="Author profile">
        <div className="tag-header">
          <h2>Unknown author</h2>
          {navLinks}
        </div>
        <p className="muted">Unknown or invalid author key.</p>
      </section>
    );
  }
  if (route.page === "member" && !resolvedPubkey) {
    const unknown = handles.size > 0 || route.handle.length === 0;
    return (
      <section className="author-view" aria-label="Author profile">
        <div className="tag-header">
          <h2>{route.handle ? `@${route.handle}` : "Unknown member"}</h2>
          {navLinks}
        </div>
        <p className="muted">{unknown ? "No such member." : "Loading member…"}</p>
      </section>
    );
  }

  const pubkey = resolvedPubkey!;
  const handle = handles.get(pubkey);
  const npub = encodePublicKey(pubkey);
  const displayName = profile?.name || (handle ? `@${handle}` : shortKey(pubkey));
  const picture =
    profile?.picture && isValidHttpsUrl(profile.picture) ? profile.picture : undefined;
  const showPicture = picture !== undefined && picture !== failedPicture;
  const isFollowing = Boolean(followingPubkeys?.includes(pubkey));
  const canFollow = Boolean(
    secretKey && currentPubkey && currentPubkey !== pubkey && onToggleFollow,
  );

  async function copyNpub() {
    if (copyStatus === "copying") return;
    setCopyStatus("copying");
    try {
      await navigator.clipboard.writeText(npub);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("manual");
    }
  }

  return (
    <section className="author-view" aria-label="Author profile">
      <div className="tag-header">
        <h2>{handle ? `@${handle}` : displayName}</h2>
        {navLinks}
      </div>
      <header className="author-profile">
        <div className="author-profile-top">
          <div className="avatar author-avatar" aria-hidden="true">
            {showPicture ? (
              <img src={picture} alt="" onError={() => setFailedPicture(picture)} />
            ) : (
              displayName.replace(/^@/, "").charAt(0).toUpperCase()
            )}
          </div>
          <div className="author-meta">
            <div className="author-name-row">
              {(profile?.name || !handle) && (
                <strong className="author-display-name">{displayName}</strong>
              )}
              {handle && (
                <span className="post-handle">
                  @{handle}
                  <span
                    className="tick"
                    title="Verified member of this relay"
                    aria-label="verified"
                  >
                    ✓
                  </span>
                </span>
              )}
              <RoleBadge pubkey={pubkey} />
              {canFollow && onToggleFollow && (
                <FollowButton
                  pubkey={pubkey}
                  isFollowing={isFollowing}
                  onToggleFollow={onToggleFollow}
                  onError={setFollowError}
                />
              )}
            </div>
            {followError && <p className="error follow-error">{followError}</p>}
            {profile?.about && <p className="author-bio">{profile.about}</p>}
            <div className="author-npub-row">
              <code className="author-npub" title={npub}>
                {npub}
              </code>
              <button type="button" className="link" aria-live="polite" onClick={copyNpub}>
                {copyStatus === "copied" ? "Copied" : "Copy npub"}
              </button>
            </div>
            {copyStatus === "manual" && (
              <label className="copy-link-fallback">
                Copy this public key by hand
                <input readOnly value={npub} onFocus={(e) => e.currentTarget.select()} />
              </label>
            )}
          </div>
        </div>
      </header>
      {relay && (
        <Feed
          key={pubkey}
          author={pubkey}
          relay={relay}
          handles={handles}
          secretKey={secretKey}
          currentPubkey={currentPubkey}
          connected={props.connected}
          publishPost={props.publishPost}
          onRetry={props.onRetry}
          followingPubkeys={followingPubkeys}
          onToggleFollow={onToggleFollow}
          canCreateEvents={props.canCreateEvents}
          onEditEvent={props.onEditEvent}
        />
      )}
    </section>
  );
}
