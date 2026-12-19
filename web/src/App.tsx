import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { Admin } from "./components/Admin";
import { Composer } from "./components/Composer";
import { ConnectionStatus } from "./components/ConnectionStatus";
import { EditProfile } from "./components/EditProfile";
import { Feed } from "./components/Feed";
import { Join } from "./components/Join";
import { SharedPost } from "./components/SharedPost";
import type { CalendarEvent } from "./lib/events";
import { canHostEvents, useHandles, useRoles } from "./lib/handles";
import { forgetSecretKey, loadSecretKey, publicKeyOf, saveSecretKey, shortKey } from "./lib/keys";
import { RELAY_URL, useRelay } from "./lib/relay";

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
  const { relay, status, error } = useRelay(RELAY_URL);
  const { handles, reload } = useHandles(relay);
  const roles = useRoles(relay, roleVersion);

  const pubkey = secretKey ? publicKeyOf(secretKey) : null;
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
    setEditingProfile(false);
  }

  const backUrl = new URL(window.location.href);
  backUrl.searchParams.delete("post");
  const backHref = window.history.state?.chaupalFeed ?? backUrl.href;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <h1>Chaupal</h1>
          <ConnectionStatus status={status} />
        </div>
        {pubkey && (
          <div className="me">
            <span>{myHandle ? `@${myHandle}` : shortKey(pubkey)}</span>
            {postCode === null && (
              <button
                type="button"
                className="link"
                onClick={() => setEditingProfile((open) => !open)}
              >
                {editingProfile ? "Close profile" : "Edit profile"}
              </button>
            )}
            <button type="button" className="link" onClick={logOut}>
              Log out
            </button>
          </div>
        )}
      </header>

      <main onClick={navigatePost}>
        {error && <p className="error">{error}</p>}
        {postCode !== null && (
          <SharedPost
            key={postCode}
            code={postCode}
            relay={relay}
            connected={status === "connected"}
            handles={handles}
            secretKey={secretKey}
            backHref={backHref}
          />
        )}
        {visitedFeed && (
          <div hidden={postCode !== null}>
            {secretKey ? (
              <Admin key={pubkey} secretKey={secretKey} handles={handles}>
                {relay && (
                  <>
                    {editingProfile && pubkey && (
                      <EditProfile
                        key={pubkey}
                        relay={relay}
                        secretKey={secretKey}
                        pubkey={pubkey}
                        connected={status === "connected"}
                        onClose={() => setEditingProfile(false)}
                      />
                    )}
                    <Composer
                      key={editingEvent ? editingEvent.id : "new"}
                      relay={relay}
                      secretKey={secretKey}
                      connected={status === "connected"}
                      canCreateEvents={allowEvents}
                      editingEvent={editingEvent}
                      onCancelEdit={() => setEditingEvent(null)}
                    />
                    <Feed
                      relay={relay}
                      handles={handles}
                      secretKey={secretKey}
                      connected={status === "connected"}
                      currentPubkey={pubkey}
                      canCreateEvents={allowEvents}
                      onEditEvent={(ev) => {
                        setEditingEvent(ev);
                        window.scrollTo({ top: 0, behavior: "smooth" });
                      }}
                    />
                  </>
                )}
              </Admin>
            ) : (
              <>
                <Join relay={relay} onReady={rememberKey} />
                {relay && <Feed relay={relay} handles={handles} />}
              </>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
