import { useEffect, useState } from "react";
import { Composer } from "./components/Composer";
import { ConnectionStatus } from "./components/ConnectionStatus";
import { Feed } from "./components/Feed";
import { Join } from "./components/Join";
import { useHandles } from "./lib/handles";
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
  const { relay, status, error } = useRelay(RELAY_URL);
  const { handles, reload } = useHandles(relay);

  const myHandle = pubkey ? handles.get(pubkey) : undefined;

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
    if (loadSecretKey() || !extensionWasChosen()) return;

    let cancelled = false;
    let attempts = 0;

    const checkExtension = () => {
      if (cancelled) return;

      if (window.nostr) {
        setSigner(extensionSigner());
        return;
      }

      if (attempts++ < 20) {
        setTimeout(checkExtension, 100);
      }
    };

    checkExtension();

    return () => {
      cancelled = true;
    };
  }, []);

  function rememberSigner(nextSigner: Signer, key?: Uint8Array) {
    setPubkey(null);
    if (key) {
      saveSecretKey(key);
      forgetSignerChoice();
    } else {
      forgetSecretKey();
      rememberExtensionChoice();
    }
    setSigner(nextSigner);
    reload();
  }

  function logOut() {
    const message =
      signer?.kind === "extension"
        ? "You use a browser extension to sign in. Logging out will disconnect Chaupal from it on this device. Log out?"
        : "Your key is only saved in this browser. If you haven't kept a copy, you won't be able to post as this account again. Log out?";
    const sure = window.confirm(message);
    if (!sure) return;
    forgetSecretKey();
    forgetSignerChoice();
    setSigner(null);
    setPubkey(null);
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
            <button type="button" className="link" onClick={logOut}>
              Log out
            </button>
          </div>
        )}
      </header>

      <main>
        {error && <p className="error">{error}</p>}
        {signer ? (
          relay && <Composer relay={relay} signer={signer} connected={status === "connected"} />
        ) : (
          <Join relay={relay} onReady={rememberSigner} />
        )}
        {relay && <Feed relay={relay} handles={handles} />}
      </main>
    </div>
  );
}
