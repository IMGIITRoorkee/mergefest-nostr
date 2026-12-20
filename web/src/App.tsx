import { useEffect, useState } from "react";
import { Admin } from "./components/Admin";
import { Composer } from "./components/Composer";
import { ConnectionStatus } from "./components/ConnectionStatus";
import { EditProfile } from "./components/EditProfile";
import { Feed } from "./components/Feed";
import { Join } from "./components/Join";
import { VerifyNotice } from "./components/VerifyNotice";
import { YourKey } from "./components/YourKey";
import type { CalendarEvent } from "./lib/events";
import { canHostEvents, useHandles, useRoles } from "./lib/handles";
import { forgetSecretKey, loadSecretKey, publicKeyOf, saveSecretKey, shortKey } from "./lib/keys";
import { isNoticeHash } from "./lib/noticeCode";
import { RELAY_URL, useRelay } from "./lib/relay";

export default function App() {
  const [secretKey, setSecretKey] = useState(loadSecretKey);
  const [editingEvent, setEditingEvent] = useState<CalendarEvent | null>(null);
  const [editingProfile, setEditingProfile] = useState(false);
  const [roleVersion, setRoleVersion] = useState(0);
  const [showKey, setShowKey] = useState(false);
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
    setShowKey(false);
    setEditingProfile(false);
  }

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
            <button type="button" className="link" onClick={logOut}>
              Log out
            </button>
          </div>
        )}
      </header>

      <main>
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
            {secretKey && pubkey ? (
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
              )
            ) : (
              <>
                <Join relay={relay} onReady={rememberKey} />
                {relay && <Feed relay={relay} handles={handles} />}
              </>
            )}
          </>
        )}
      </main>
    </div>
  );
}
