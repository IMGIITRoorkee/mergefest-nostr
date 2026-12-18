import { useState } from "react";
import { Admin } from "./components/Admin";
import { Composer } from "./components/Composer";
import { ConnectionStatus } from "./components/ConnectionStatus";
import { EditProfile } from "./components/EditProfile";
import { Feed } from "./components/Feed";
import { Join } from "./components/Join";
import { ScheduledPosts } from "./components/ScheduledPosts";
import type { CalendarEvent } from "./lib/events";
import type { ScheduledPost } from "./lib/scheduled";
import { canHostEvents, useHandles, useRoles } from "./lib/handles";
import { forgetSecretKey, loadSecretKey, publicKeyOf, saveSecretKey, shortKey } from "./lib/keys";
import { RELAY_URL, useRelay } from "./lib/relay";

export default function App() {
  const [secretKey, setSecretKey] = useState(loadSecretKey);
  const [editingEvent, setEditingEvent] = useState<CalendarEvent | null>(null);
  const [editingScheduled, setEditingScheduled] = useState<ScheduledPost | null>(null);
  const [scheduledPostsVersion, setScheduledPostsVersion] = useState(0);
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
    setEditingScheduled(null);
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
              onClick={() => setEditingProfile((open) => !open)}
            >
              {editingProfile ? "Close profile" : "Edit profile"}
            </button>
            <button type="button" className="link" onClick={logOut}>
              Log out
            </button>
          </div>
        )}
      </header>

      <main>
        {error && <p className="error">{error}</p>}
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
                  key={editingScheduled?.id ?? editingEvent?.id ?? "new"}
                  relay={relay}
                  secretKey={secretKey}
                  connected={status === "connected"}
                  canCreateEvents={allowEvents}
                  editingEvent={editingEvent}
                  onCancelEdit={() => setEditingEvent(null)}
                  editingScheduled={editingScheduled}
                  onScheduleSaved={() => {
                    setEditingScheduled(null);
                    setScheduledPostsVersion((version) => version + 1);
                  }}
                />
                <ScheduledPosts
                  secretKey={secretKey}
                  onEdit={setEditingScheduled}
                  refreshVersion={scheduledPostsVersion}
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
      </main>
    </div>
  );
}
