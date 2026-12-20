import { useEffect, useState } from "react";
import { Admin } from "./components/Admin";
import { Composer } from "./components/Composer";
import { ConnectionStatus } from "./components/ConnectionStatus";
import { EditProfile } from "./components/EditProfile";
import { Feed } from "./components/Feed";
import { Join } from "./components/Join";
import type { CalendarEvent } from "./lib/events";
import { canHostEvents, useHandles, useRoles } from "./lib/handles";
import { forgetSecretKey, loadSecretKey, saveSecretKey, shortKey } from "./lib/keys";
import { RELAY_URL, useRelay } from "./lib/relay";
import {
  extensionSigner,
  extensionWasChosen,
  forgetSignerChoice,
  rememberExtensionChoice,
  storedKeySigner,
  type Signer,
} from "./lib/signer";

export default function App() {
  const [signer, setSigner] = useState<Signer | null>(() => {
    const key = loadSecretKey();
    return key ? storedKeySigner(key) : null;
  });
  const [pubkey, setPubkey] = useState<string | null>(null);
  const [editingEvent, setEditingEvent] = useState<CalendarEvent | null>(null);
  const [editingProfile, setEditingProfile] = useState(false);
  const [roleVersion, setRoleVersion] = useState(0);
  const { relay, status, error } = useRelay(RELAY_URL);
  const { handles, reload } = useHandles(relay);
  const roles = useRoles(relay, roleVersion);
  const myHandle = pubkey ? handles.get(pubkey) : undefined;
  const allowEvents = canHostEvents(pubkey ? roles.get(pubkey) : undefined);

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
    setEditingEvent(null);
    setEditingProfile(false);
  }

  const content =
    relay && signer ? (
      <>
        {editingProfile && pubkey && (
          <EditProfile
            key={pubkey}
            relay={relay}
            signer={signer}
            pubkey={pubkey}
            connected={status === "connected"}
            onClose={() => setEditingProfile(false)}
          />
        )}
        {pubkey && (
          <Composer
            key={editingEvent ? editingEvent.id : "new"}
            relay={relay}
            signer={signer}
            pubkey={pubkey}
            connected={status === "connected"}
            canCreateEvents={allowEvents}
            editingEvent={editingEvent}
            onCancelEdit={() => setEditingEvent(null)}
          />
        )}
        <Feed
          relay={relay}
          handles={handles}
          signer={signer}
          connected={status === "connected"}
          currentPubkey={pubkey}
          canCreateEvents={allowEvents}
          onEditEvent={(ev) => {
            setEditingEvent(ev);
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        />
      </>
    ) : relay ? (
      <Feed relay={relay} handles={handles} />
    ) : null;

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
        {signer ? (
          <Admin key={pubkey} signer={signer} handles={handles}>
            {content}
          </Admin>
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
