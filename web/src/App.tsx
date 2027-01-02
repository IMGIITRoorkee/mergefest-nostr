import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { useFollowList } from "./lib/followList";
import type { Event } from "nostr-tools";
import { Admin } from "./components/Admin";
import { ClockWarning } from "./components/ClockWarning";
import { ClubMembersPanel } from "./components/ClubMembersPanel";
import { Clubs } from "./components/Clubs";
import { Composer } from "./components/Composer";
import { fetchMyClubs, type ManagedClub } from "./lib/clubSigner";
import { ConnectionStatus } from "./components/ConnectionStatus";
import { EditProfile } from "./components/EditProfile";
import { Feed } from "./components/Feed";
import { FollowingFeed } from "./components/FollowingFeed";
import { Join } from "./components/Join";
import { SharedPost } from "./components/SharedPost";
import { VerifyNotice } from "./components/VerifyNotice";
import { PendingPosts } from "./components/PendingPosts";
import { MutedMessage } from "./components/MutedMessage";
import { MutedSettings } from "./components/MutedSettings";
import { RelaySettings } from "./components/RelaySettings";
import { YourKey } from "./components/YourKey";
import type { CalendarEvent } from "./lib/events";
import { canHostEvents, useHandles, useRoles } from "./lib/handles";
import { forgetSecretKey, loadSecretKey, publicKeyOf, saveSecretKey, shortKey } from "./lib/keys";
import { useAllowedRelays } from "./lib/allowedRelays";
import { publishToRelays, useMyRelays } from "./lib/myRelays";
import { useMuteList } from "./lib/muteList";
import { isNoticeHash } from "./lib/noticeCode";
import { RelayPool } from "./lib/pool";
import { recordPost, usePendingPosts } from "./lib/postStatus";
import { RELAY_URL, useRelay } from "./lib/relay";
import { normalizeRelayUrl, readRelays, writeRelays } from "./lib/relayList";
import { Directory } from "./components/Directory";
import { RoleBadge, RolesContext } from "./components/RoleBadge";
import { followLink, navigate, useRoute } from "./lib/route";

const OUR_URL = normalizeRelayUrl(RELAY_URL) ?? RELAY_URL;

function currentPostCode() {
  return new URLSearchParams(window.location.search).get("post");
}

export default function App() {
  const [postCode, setPostCode] = useState(currentPostCode);
  const [visitedFeed, setVisitedFeed] = useState(postCode === null);
  const scrollToRestore = useRef<number | null>(null);
  const feedScroll = useRef(0);
  useLayoutEffect(() => {
    if (postCode === null && scrollToRestore.current !== null) {
      window.scrollTo(0, scrollToRestore.current);
      scrollToRestore.current = null;
    }
  }, [postCode]);
  useEffect(() => {
    const update = () => {
      const code = currentPostCode();
      if (code === null) {
        setVisitedFeed(true);
        scrollToRestore.current = feedScroll.current;
      }
      setPostCode(code);
    };
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);

  function navigatePost(event: MouseEvent) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
      return;
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>("a[data-post-route]");
    if (!link) return;
    event.preventDefault();
    if (link.href === window.location.href) return;
    if (postCode !== null && !new URL(link.href).searchParams.has("post")) {
      if (window.history.state?.chaupalFeed) {
        window.history.back();
        return;
      }
      window.history.replaceState(null, "", link.href);
      setVisitedFeed(true);
      setPostCode(null);
      return;
    }
    const url = new URL(link.href);
    const tag = new URLSearchParams(window.location.search).get("tag");
    if (tag) url.searchParams.set("tag", tag);
    if (postCode === null) {
      feedScroll.current = window.scrollY;
      window.history.pushState({ chaupalFeed: window.location.href }, "", url);
    } else {
      window.history.replaceState(window.history.state, "", url);
    }
    setPostCode(currentPostCode());
    window.scrollTo(0, 0);
  }

  const [secretKey, setSecretKey] = useState(loadSecretKey);
  const [editingEvent, setEditingEvent] = useState<CalendarEvent | null>(null);
  const [editingProfile, setEditingProfile] = useState(false);
  const [roleVersion, setRoleVersion] = useState(0);
  const [showKey, setShowKey] = useState(false);
  const [myClubs, setMyClubs] = useState<ManagedClub[]>([]);
  const [clubsVersion, setClubsVersion] = useState(0);
  const [managingClubs, setManagingClubs] = useState(false);
  const activeClubs = secretKey ? myClubs : [];
  const adminClubs = activeClubs.filter((c) => c.role === "admin");

  useEffect(() => {
    if (!secretKey) return;
    const controller = new AbortController();
    void fetchMyClubs(secretKey, controller.signal).then((clubs) => {
      if (!controller.signal.aborted) setMyClubs(clubs);
    });
    return () => controller.abort();
  }, [secretKey, clubsVersion]);
  const { relay, status, error } = useRelay(RELAY_URL);
  const { handles, reload } = useHandles(relay);
  const roles = useRoles(relay, roleVersion);
  const [hash, setHash] = useState(() => window.location.hash);

  // A scanned notice code opens the site with the signed notice after "#".
  useEffect(() => {
    const onHashChange = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  function closeNotice() {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    setHash("");
  }
  const [pool] = useState(() => new RelayPool());
  const [view, setView] = useState<"campus" | "following" | "clubs" | "relays" | "muted">("campus");
  const route = useRoute();
  const memberPubkey =
    route.page === "member"
      ? [...handles].find(([, handle]) => handle === route.handle)?.[0]
      : undefined;

  // The pool shares our relay's connection instead of opening a second one.
  useEffect(() => pool.setMain(OUR_URL, relay), [pool, relay]);
  useEffect(() => () => pool.closeAll(), [pool]);

  const pubkey = secretKey ? publicKeyOf(secretKey) : null;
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
  const {
    mutes,
    loaded: mutesLoaded,
    changeMute,
  } = useMuteList(pool, OUR_URL, myReadRelays, myWriteRelays, pubkey);
  const [justMuted, setJustMuted] = useState<{ pubkey: string; name: string } | null>(null);
  const hideJustMuted = useCallback(() => setJustMuted(null), []);
  async function handleMute(target: string, name: string) {
    if (!secretKey) return;
    await changeMute({ type: "p", value: target, mute: true }, secretKey);
    setJustMuted({ pubkey: target, name });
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

  function rememberKey(key: Uint8Array) {
    saveSecretKey(key);
    setSecretKey(key);
    reload();
    setRoleVersion((v) => v + 1);
  }

  function logOut() {
    const sure = window.confirm(
      "Your key is only saved in this browser. If you haven't kept a copy, you won't be able to post as this account again. Log out?",
    );
    if (!sure) return;
    forgetSecretKey();
    setSecretKey(null);
    setEditingEvent(null);
    setShowKey(false);
    setEditingProfile(false);
    setJustMuted(null);
  }

  const backUrl = new URL(window.location.href);
  backUrl.searchParams.delete("post");
  const backHref = window.history.state?.chaupalFeed ?? backUrl.href;

  const page =
    route.page === "directory" ? (
      <Directory handles={handles} roles={roles} />
    ) : route.page === "member" ? (
      <>
        <div className="tag-header">
          <h2>
            @{route.handle} {memberPubkey && <RoleBadge pubkey={memberPubkey} />}
          </h2>
          <a href="/?view=directory" onClick={followLink}>
            Directory
          </a>
        </div>
        {relay && memberPubkey ? (
          <Feed
            key={memberPubkey}
            author={memberPubkey}
            relay={relay}
            handles={handles}
            secretKey={secretKey}
            currentPubkey={pubkey}
            connected={canPost}
            publishPost={publishPost}
            onRetry={retry}
            followingPubkeys={follows}
            onToggleFollow={handleToggleFollow}
            mutes={mutes}
            onMute={handleMute}
          />
        ) : (
          <p className="muted">
            {handles.size && !memberPubkey ? "No such member." : "Loading member…"}
          </p>
        )}
      </>
    ) : null;

  const content = (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <h1>Chaupal</h1>
          <a
            href="/?view=directory"
            onClick={(event) => {
              followLink(event);
              setShowKey(false);
              setView("campus");
            }}
          >
            Directory
          </a>
          <a href="/feedback" rel="noreferrer">
            Feedback
          </a>
          <ConnectionStatus status={status} />
        </div>
        {pubkey && (
          <div className="me">
            <span>{myHandle ? `@${myHandle}` : shortKey(pubkey)}</span>
            {postCode === null && (
              <>
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    setEditingProfile((open) => page !== null || !open);
                    setShowKey(false);
                    if (page) navigate("/");
                  }}
                >
                  {editingProfile && !page ? "Close profile" : "Edit profile"}
                </button>
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    setView((v) => (v === "relays" && !page ? "campus" : "relays"));
                    setShowKey(false);
                    if (page) navigate("/");
                  }}
                >
                  Relays
                </button>
                {adminClubs.length > 0 && (
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      setManagingClubs((open) => page !== null || !open);
                      setEditingProfile(false);
                      setShowKey(false);
                      if (page) navigate("/");
                    }}
                    aria-expanded={managingClubs && !page}
                  >
                    {managingClubs && !page ? "Close clubs" : "Clubs"}
                  </button>
                )}
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    setView((v) => (v === "muted" ? "campus" : "muted"));
                    setShowKey(false);
                    setJustMuted(null);
                  }}
                >
                  Muted
                </button>
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    setShowKey((open) => !open);
                    setEditingProfile(false);
                    setManagingClubs(false);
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

      <main onClick={navigatePost}>
        {isNoticeHash(hash) ? (
          <VerifyNotice
            // A new code starts fresh, re-reading the saved member list.
            key={hash}
            hash={hash}
            relay={relay && status === "connected" ? relay : null}
            onDone={closeNotice}
          />
        ) : (
          <>
            {error && <p className="error">{error}</p>}
            <ClockWarning />
            {postCode !== null && (
              <SharedPost
                key={postCode}
                code={postCode}
                relay={relay}
                connected={status === "connected"}
                handles={handles}
                secretKey={secretKey}
                backHref={backHref}
                mutes={mutes}
              />
            )}
            {visitedFeed && (
              <div hidden={postCode !== null}>
                {page && !showKey ? (
                  page
                ) : secretKey && pubkey ? (
                  showKey ? (
                    <YourKey
                      key={pubkey}
                      secretKey={secretKey}
                      pubkey={pubkey}
                      onClose={() => setShowKey(false)}
                    />
                  ) : (
                    <Admin key={pubkey} secretKey={secretKey} handles={handles}>
                      {relay && (
                        <>
                          {editingProfile && (
                            <EditProfile
                              key={pubkey}
                              relay={relay}
                              secretKey={secretKey}
                              pubkey={pubkey}
                              connected={status === "connected"}
                              onClose={() => setEditingProfile(false)}
                            />
                          )}
                          {managingClubs && adminClubs.length > 0 && (
                            <ClubMembersPanel
                              key={pubkey}
                              secretKey={secretKey}
                              myPubkey={pubkey}
                              clubs={adminClubs}
                              handles={handles}
                              onClubsChanged={() => setClubsVersion((v) => v + 1)}
                              onClose={() => setManagingClubs(false)}
                            />
                          )}
                          {view === "relays" ? (
                            <RelaySettings
                              relays={myRelays.relays}
                              ourUrl={OUR_URL}
                              allowed={allowed}
                              onForget={forget}
                              onSave={(entries) => myRelays.save(entries, secretKey)}
                              onClose={() => setView("campus")}
                            />
                          ) : view === "muted" ? (
                            <MutedSettings
                              mutes={mutes}
                              loaded={mutesLoaded}
                              relay={relay}
                              handles={handles}
                              onChange={(change) => changeMute(change, secretKey)}
                              onClose={() => setView("campus")}
                            />
                          ) : (
                            <>
                              {view !== "clubs" && (
                                <Composer
                                  handles={handles}
                                  key={editingEvent ? editingEvent.id : "new"}
                                  relay={relay}
                                  secretKey={secretKey}
                                  connected={canPost}
                                  publishPost={publishPost}
                                  canCreateEvents={allowEvents}
                                  isClub={myRole === "club"}
                                  clubs={activeClubs}
                                  myHandle={myHandle}
                                  editingEvent={editingEvent}
                                  onCancelEdit={() => setEditingEvent(null)}
                                />
                              )}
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
                                <button
                                  type="button"
                                  className={view === "clubs" ? "tab active" : "tab"}
                                  aria-pressed={view === "clubs"}
                                  onClick={() => setView("clubs")}
                                >
                                  Clubs
                                </button>
                              </nav>
                              {view === "campus" && (
                                <PendingPosts posts={pending} handles={handles} onRetry={retry} />
                              )}
                              {view === "clubs" ? (
                                <Clubs
                                  relay={relay}
                                  handles={handles}
                                  secretKey={secretKey}
                                  pubkey={pubkey}
                                  connected={status === "connected"}
                                  canCreateCommunity={allowEvents}
                                />
                              ) : view === "following" ? (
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
                                  mutes={mutes}
                                  onMute={handleMute}
                                />
                              ) : (
                                <Feed
                                  relay={relay}
                                  handles={handles}
                                  reactionsPaused={postCode !== null}
                                  secretKey={secretKey}
                                  connected={canPost}
                                  publishPost={publishPost}
                                  onRetry={retry}
                                  currentPubkey={pubkey}
                                  followingPubkeys={follows}
                                  onToggleFollow={handleToggleFollow}
                                  mutes={mutes}
                                  onMute={handleMute}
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
                    <Join relay={relay} onReady={rememberKey} />
                    {relay && (
                      <>
                        <nav className="feed-tabs" aria-label="Feeds">
                          <button
                            type="button"
                            className={view !== "clubs" ? "tab active" : "tab"}
                            aria-pressed={view !== "clubs"}
                            onClick={() => setView("campus")}
                          >
                            Campus
                          </button>
                          <button
                            type="button"
                            className={view === "clubs" ? "tab active" : "tab"}
                            aria-pressed={view === "clubs"}
                            onClick={() => setView("clubs")}
                          >
                            Clubs
                          </button>
                        </nav>
                        {view === "clubs" ? (
                          <Clubs
                            relay={relay}
                            handles={handles}
                            connected={status === "connected"}
                          />
                        ) : (
                          <Feed
                            relay={relay}
                            handles={handles}
                            reactionsPaused={postCode !== null}
                          />
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </>
        )}
      </main>
      <div role="status">
        {justMuted && secretKey && (
          <MutedMessage
            key={justMuted.pubkey}
            name={justMuted.name}
            onUndo={() =>
              changeMute({ type: "p", value: justMuted.pubkey, mute: false }, secretKey)
            }
            onDone={hideJustMuted}
          />
        )}
      </div>
    </div>
  );
  return <RolesContext.Provider value={roles}>{content}</RolesContext.Provider>;
}
