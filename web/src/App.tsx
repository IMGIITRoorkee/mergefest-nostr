import { useState } from "react";
import { Admin } from "./components/Admin";
import { Composer } from "./components/Composer";
import { ConnectionStatus } from "./components/ConnectionStatus";
import { Feed } from "./components/Feed";
import { Join } from "./components/Join";
import { useHandles } from "./lib/handles";
import { forgetSecretKey, loadSecretKey, publicKeyOf, saveSecretKey, shortKey } from "./lib/keys";
import { RELAY_URL, useRelay } from "./lib/relay";

export default function App() {
  const [secretKey, setSecretKey] = useState(loadSecretKey);
  const { relay, status, error } = useRelay(RELAY_URL);
  const { handles, reload } = useHandles(relay);

  const pubkey = secretKey ? publicKeyOf(secretKey) : null;
  const myHandle = pubkey ? handles.get(pubkey) : undefined;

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
        {secretKey ? (
          <Admin key={pubkey} secretKey={secretKey} handles={handles}>
            {relay && (
              <>
                <Composer relay={relay} secretKey={secretKey} connected={status === "connected"} />
                <Feed secretKey={secretKey} relay={relay} handles={handles} />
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
