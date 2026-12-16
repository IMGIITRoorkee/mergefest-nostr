import { useState } from "react";
import { Composer } from "./components/Composer";
import { Feed } from "./components/Feed";
import { Join } from "./components/Join";
import type { CalendarEvent } from "./lib/events";
import { canHostEvents, useHandles } from "./lib/handles";
import { forgetSecretKey, loadSecretKey, publicKeyOf, saveSecretKey, shortKey } from "./lib/keys";
import { RELAY_URL, useRelay } from "./lib/relay";

export default function App() {
  const [secretKey, setSecretKey] = useState(loadSecretKey);
  const [editingEvent, setEditingEvent] = useState<CalendarEvent | null>(null);
  const { relay, error } = useRelay(RELAY_URL);
  const { handles, roles, reload } = useHandles();

  const pubkey = secretKey ? publicKeyOf(secretKey) : null;
  const myHandle = pubkey ? handles.get(pubkey) : undefined;
  const myRole = pubkey ? roles.get(pubkey) : undefined;
  const allowEvents = canHostEvents(myRole);

  function rememberKey(key: Uint8Array) {
    saveSecretKey(key);
    setSecretKey(key);
    reload();
  }

  function logOut() {
    const sure = window.confirm(
      "Your key is only saved in this browser. If you haven't kept a copy, you won't be able to post as this account again. Log out?",
    );
    if (!sure) return;
    forgetSecretKey();
    setSecretKey(null);
    setEditingEvent(null);
  }

  return (
    <div className="app">
      <header className="topbar">
        <h1>Chaupal</h1>
        {pubkey && (
          <div className="me">
            <span>{myHandle ? `@${myHandle}` : shortKey(pubkey)}</span>
            <button type="button" className="link" onClick={logOut}>
              Log out
            </button>
          </div>
        )}
      </header>

      <main>
        {error && <p className="error">{error}</p>}
        {secretKey ? (
          relay && (
            <Composer
              key={editingEvent ? editingEvent.id : "new"}
              relay={relay}
              secretKey={secretKey}
              canCreateEvents={allowEvents}
              editingEvent={editingEvent}
              onCancelEdit={() => setEditingEvent(null)}
            />
          )
        ) : (
          <Join relay={relay} onReady={rememberKey} />
        )}
        {relay && (
          <Feed
            relay={relay}
            handles={handles}
            currentPubkey={pubkey}
            canCreateEvents={allowEvents}
            onEditEvent={(ev) => {
              setEditingEvent(ev);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          />
        )}
      </main>
    </div>
  );
}
