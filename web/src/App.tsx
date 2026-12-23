import { useFollowList } from "./lib/followList";
import { useEffect, useRef, useState } from "react";
import type { Event } from "nostr-tools";
import { Admin } from "./components/Admin";
import { Composer } from "./components/Composer";
import { ConnectionStatus } from "./components/ConnectionStatus";
import { EditProfile } from "./components/EditProfile";
import { Feed } from "./components/Feed";
import { FollowingFeed } from "./components/FollowingFeed";
import { Join } from "./components/Join";
import { PendingPosts } from "./components/PendingPosts";
import { RelaySettings } from "./components/RelaySettings";
import { YourKey } from "./components/YourKey";
import type { CalendarEvent } from "./lib/events";
import { canHostEvents, useHandles, useRoles } from "./lib/handles";
import { forgetSecretKey, loadSecretKey, publicKeyOf, saveSecretKey, shortKey } from "./lib/keys";
import { RELAY_URL, useRelay } from "./lib/relay";
import {
  extensionSigner,
  extensionWasChosen,
  forgetSignerChoice,
  rememberExtensionChoice,
  storedKeySigner,
  type Signer,
} from "./lib/signer";
import { useAllowedRelays } from "./lib/allowedRelays";
import { publishToRelays, useMyRelays } from "./lib/myRelays";
import { RelayPool } from "./lib/pool";
import { recordPost, usePendingPosts } from "./lib/postStatus";
import { normalizeRelayUrl, readRelays, writeRelays } from "./lib/relayList";

const OUR_URL = normalizeRelayUrl(RELAY_URL) ?? RELAY_URL;

export default function App() {
  const [secretKey, setSecretKey] = useState<Uint8Array | null>(loadSecretKey);
  const [signer, setSigner] = useState<Signer | null>(() => {
    return secretKey ? storedKeySigner(secretKey) : null;
  });
  const [pubkey, setPubkey] = useState<string | null>(() =>
    secretKey ? publicKeyOf(secretKey) : null,
  );
  const [editingEvent, setEditingEvent] = useState<CalendarEvent | null>(null);
  const [editingProfile, setEditingProfile] = useState(false);
  const [roleVersion, setRoleVersion] = useState(0);
  const [showKey, setShowKey] = useState(false);
  const { relay, status, error } = useRelay(RELAY_URL);
  const { handles, reload } = useHandles(relay);
  const roles = useRoles(relay, roleVersion);
  const [pool] = useState(() => new RelayPool());
  const [view, setView] = useState<"campus" | "following" | "relays">("campus");

  // The pool shares our relay's connection instead of opening a second one.
  useEffect(() => pool.setMain(OUR_URL, relay), [pool, relay]);
  useEffect(() => () => pool.closeAll(), [pool]);

  const myRelays = useMyRelays(pool, OUR_URL, pubkey);
  const myWriteRelays = writeRelays(myRelays.relays);
  const myReadRelays = readRelays(myRelays.relays);
  const { allowed, allow, forget } = useAllowedRelays(pubkey);
  const trusted = [...myRelays.relays.map((entry) => entry.url), ...allowed];
  // With other write relays, posting still works while our relay is down.
  const canPost = status === "connected" || myWriteRelays.length > 1;

  /** Posts go to all your write relays; this resolves as soon as one of them accepts. */
  function publishPost(event: Event) {
    if (event.kind === 1) recordPost(event);
    return publishToRelays(pool, myWriteRelays, event);
  }

  // Posts that reached other relays while ours was down. Sent to ours again once it's back.
  const pending = usePendingPosts(pubkey, OUR_URL);
  const pendingRef = useRef(pending);
  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);
  const { resend } = myRelays;
  const {
    event: followListEvent,
    loaded: followListLoaded,
    follows,
    setFollow,
  } = useFollowList(pool, OUR_URL, myReadRelays, myWriteRelays, pubkey);
  async function handleToggleFollow(targetPubkey: string) {
    if (!secretKey) return;
    await setFollow(targetPubkey, !follows.includes(targetPubkey), secretKey);
  }
  useEffect(() => {
    if (status !== "connected" || !relay) return;
    for (const event of pendingRef.current) {
      publishToRelays(pool, [OUR_URL], event).catch(() => {
        // Still shown under "Not on the campus relay yet", with Retry.
      });
    }
    resend();
  }, [status, relay, pool, resend]);

  function retry(event: Event, urls: string[]) {
    publishToRelays(pool, urls, event).catch(() => {
      // The status under the post already says which relays failed.
    });
  }
  const myHandle = pubkey ? handles.get(pubkey) : undefined;
  const myRole = pubkey ? roles.get(pubkey) : undefined;
  const allowEvents = canHostEvents(myRole);

  useEffect(() => {
    let cancelled = false;
    signer
      ?.getPublicKey()
      .then((key) => {
        if (!cancelled) setPubkey(key);
      })
      .catch(() => {
        if (!cancelled) {
          setPubkey(null);
          if (signer?.kind === "extension") {
            forgetSignerChoice();
            setSigner(null);
          }
        }
      });
    return () => {
      cancelled = true;
    };
  }, [signer]);

  useEffect(() => {
    if (signer || !extensionWasChosen()) return;
    let cancelled = false;
    let attempts = 0;
    const checkExtension = () => {
      if (cancelled) return;
      if (window.nostr) {
        setSigner(extensionSigner());
        return;
      }
      if (attempts++ < 20) setTimeout(checkExtension, 100);
    };
    checkExtension();
    return () => {
      cancelled = true;
    };
  }, [signer]);

  function rememberSigner(next: Signer, key?: Uint8Array) {
    setPubkey(null);
    if (key) {
      saveSecretKey(key);
      forgetSignerChoice();
    } else {
      forgetSecretKey();
      rememberExtensionChoice();
    }
    setSecretKey(key ?? null);
    setSigner(next);
    reload();
    setRoleVersion((v) => v + 1);
  }

  function logOut() {
    const message =
      signer?.kind === "extension"
        ? "You use a browser extension to sign in. Logging out will disconnect Chaupal from it on this device. Log out?"
        : "Your key is only saved in this browser. If you haven't kept a copy, you won't be able to post as this account again. Log out?";
    if (!window.confirm(message)) return;
    forgetSecretKey();
    forgetSignerChoice();
    setSigner(null);
    setPubkey(null);
    setView("campus");
    setSecretKey(null);
    setEditingEvent(null);
    setShowKey(false);
    setEditingProfile(false);
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <h1>Chaupal</h1>
          <a href="/feedback" rel="noreferrer">
            Feedback
          </a>
          <ConnectionStatus status={status} />
        </div>
        {pubkey && (
          <div className="me">
            <span>{myHandle ? `@${myHandle}` : shortKey(pubkey)}</span>
            <button
              type="button"
              className="link"
              onClick={() => {
                setEditingProfile((open) => !open);
                setShowKey(false);
              }}
            >
              {editingProfile ? "Close profile" : "Edit profile"}
            </button>
            {secretKey && (
              <>
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    setView((v) => (v === "relays" ? "campus" : "relays"));
                    setShowKey(false);
                  }}
                >
                  Relays
                </button>
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    setShowKey((open) => !open);
                    setEditingProfile(false);
                  }}
                  aria-expanded={showKey}
                >
                  Your key
                </button>
              </>
            )}
            <button type="button" className="link" onClick={logOut}>
              Log out
            </button>
          </div>
        )}
      </header>
      <main>
        {error && <p className="error">{error}</p>}
        {signer && pubkey ? (
          showKey && secretKey ? (
            <YourKey
              key={pubkey}
              secretKey={secretKey}
              pubkey={pubkey}
              onClose={() => setShowKey(false)}
            />
          ) : (
            <Admin key={pubkey} signer={signer} handles={handles}>
              {relay && (
                <>
                  {editingProfile && (
                    <EditProfile
                      key={pubkey}
                      relay={relay}
                      signer={signer}
                      pubkey={pubkey}
                      connected={status === "connected"}
                      onClose={() => setEditingProfile(false)}
                    />
                  )}
                  {view === "relays" && secretKey ? (
                    <RelaySettings
                      relays={myRelays.relays}
                      ourUrl={OUR_URL}
                      allowed={allowed}
                      onForget={forget}
                      onSave={(entries) => myRelays.save(entries, secretKey)}
                      onClose={() => setView("campus")}
                    />
                  ) : (
                    <>
                      <Composer
                        key={editingEvent ? editingEvent.id : "new"}
                        relay={relay}
                        signer={signer}
                        pubkey={pubkey}
                        secretKey={secretKey}
                        connected={canPost}
                        publishPost={publishPost}
                        canCreateEvents={allowEvents}
                        isClub={myRole === "club"}
                        editingEvent={editingEvent}
                        onCancelEdit={() => setEditingEvent(null)}
                      />
                      <nav className="feed-tabs" aria-label="Feeds">
                        <button
                          type="button"
                          className={view === "campus" ? "tab active" : "tab"}
                          aria-pressed={view === "campus"}
                          onClick={() => setView("campus")}
                        >
                          Campus
                        </button>
                        <button
                          type="button"
                          className={view === "following" ? "tab active" : "tab"}
                          aria-pressed={view === "following"}
                          onClick={() => setView("following")}
                        >
                          Following
                        </button>
                      </nav>
                      {view === "campus" && (
                        <PendingPosts posts={pending} handles={handles} onRetry={retry} />
                      )}
                      {view === "following" ? (
                        <FollowingFeed
                          pool={pool}
                          ourUrl={OUR_URL}
                          pubkey={pubkey}
                          readRelays={myReadRelays}
                          trusted={trusted}
                          onAllow={allow}
                          handles={handles}
                          onRetry={retry}
                          followListEvent={followListEvent}
                          followListLoaded={followListLoaded}
                          onToggleFollow={handleToggleFollow}
                        />
                      ) : (
                        <Feed
                          relay={relay}
                          handles={handles}
                          signer={signer}
                          secretKey={secretKey}
                          connected={canPost}
                          publishPost={publishPost}
                          onRetry={retry}
                          currentPubkey={pubkey}
                          followingPubkeys={follows}
                          onToggleFollow={handleToggleFollow}
                          canCreateEvents={allowEvents}
                          onEditEvent={(ev) => {
                            setEditingEvent(ev);
                            window.scrollTo({ top: 0, behavior: "smooth" });
                          }}
                        />
                      )}
                    </>
                  )}
                </>
              )}
            </Admin>
          )
        ) : (
          <>
            <Join relay={relay} onReady={rememberSigner} />
            {relay && <Feed relay={relay} handles={handles} />}
          </>
        )}
      </main>
    </div>
  );
}
