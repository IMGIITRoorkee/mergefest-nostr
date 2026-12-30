import { useEffect, useState } from "react";
import type { Handles, Roles } from "../lib/handles";
import {
  fetchNotice,
  preferences,
  publicKey,
  reconcile,
  saveSubscription,
  turnOff,
  type Preferences,
} from "../lib/push";
import { Post } from "./Post";

export function Notice() {
  const id = new URLSearchParams(location.search).get("notice");
  const [notice, setNotice] = useState<Awaited<ReturnType<typeof fetchNotice>> | null>();
  useEffect(() => {
    if (!id) return;
    let active = true;
    fetchNotice(id).then(
      (value) => active && setNotice(value),
      () => active && setNotice(null),
    );
    return () => {
      active = false;
    };
  }, [id]);
  if (!id) return null;
  return (
    <section className="alert-panel" aria-label="Department notice">
      <h2>Department notice</h2>
      {notice ? (
        <Post event={notice.post} handle={notice.handle} />
      ) : (
        <p role="status">{notice === null ? "This notice is unavailable." : "Checking notice…"}</p>
      )}
    </section>
  );
}

export function needsInstall(agent: string, standalone: boolean, touchPoints: number) {
  return (
    !standalone &&
    (/iPhone|iPad|iPod/.test(agent) || (agent.includes("Macintosh") && touchPoints > 1))
  );
}

export function Alerts({ handles, roles }: { handles: Handles; roles: Roles }) {
  const [key, setKey] = useState<string | null>();
  const [settings, setSettings] = useState<Preferences>();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const install = needsInstall(
    navigator.userAgent,
    window.matchMedia?.("(display-mode: standalone)").matches ?? false,
    navigator.maxTouchPoints,
  );
  const supported =
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window &&
    "indexedDB" in window;
  const departments = [...roles].filter(([, role]) => role === "department");

  useEffect(() => {
    if (import.meta.env.MODE === "development" || (!install && !supported)) return;
    let active = true;
    async function load() {
      try {
        const saved = supported ? await preferences() : undefined;
        if (!active) return;
        if (saved) {
          setSettings(saved);
          setSelected(saved.departments);
        }
        const currentKey = await publicKey();
        if (!active) return;
        if (saved || (currentKey && !install && supported)) {
          await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
          if (saved) {
            const current = await reconcile(
              await navigator.serviceWorker.ready,
              undefined,
              currentKey,
            );
            if (!active) return;
            setSettings(current);
            setSelected(current?.departments ?? []);
          }
        }
        if (active) {
          setKey(currentKey);
          setError("");
        }
      } catch {
        if (active) setError("Couldn’t sync alerts. Reconnect to try again.");
      } finally {
        if (active) setBusy(false);
      }
    }
    void load();
    window.addEventListener("online", load);
    return () => {
      active = false;
      window.removeEventListener("online", load);
    };
  }, [supported, install]);

  if (!settings && !key) return null;
  const on = !!settings?.departments.length;
  async function change(disable: boolean) {
    setBusy(true);
    setError("");
    try {
      if (disable && settings) {
        await turnOff(await navigator.serviceWorker.ready, settings);
        setSelected([]);
      } else if (key) {
        if (
          Notification.permission !== "granted" &&
          (await Notification.requestPermission()) !== "granted"
        ) {
          setError("Allow notifications in your browser’s site settings to enable alerts.");
          return;
        }
        await saveSubscription(await navigator.serviceWorker.ready, key, selected);
      }
    } catch {
      setError(
        disable
          ? "Cleanup pending. Reconnect or retry to finish."
          : "Couldn’t save alerts. Check your connection and retry.",
      );
    } finally {
      setSettings(await preferences().catch(() => undefined));
      setBusy(false);
    }
  }

  return (
    <details className="alert-panel" id="alerts" open={location.hash === "#alerts"}>
      <summary>
        Department alerts <span>{settings?.pending ? "Pending" : on ? "On" : "Off"}</span>
      </summary>
      {install ? (
        <p>Choose Share → Add to Home Screen, then open Chaupal from there to enable alerts.</p>
      ) : (
        <>
          <p>
            Get a preview on this device, even with Chaupal closed. The relay stores your browser
            subscription and department choices until you turn alerts off.
          </p>
          {key && (
            <fieldset disabled={busy}>
              <legend>Choose departments</legend>
              {departments.length === 0 && <p>No departments available.</p>}
              {departments.map(([id]) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(id)}
                    onChange={(event) =>
                      setSelected(
                        event.target.checked ? [...selected, id] : selected.filter((v) => v !== id),
                      )
                    }
                  />
                  @{handles.get(id) ?? id.slice(0, 12)}
                </label>
              ))}
            </fieldset>
          )}
          <div className="alert-actions">
            {key && (
              <button disabled={busy || !selected.length} onClick={() => change(false)}>
                {on ? "Save choices" : "Enable alerts"}
              </button>
            )}
            {settings && (
              <button className="link" disabled={busy} onClick={() => change(true)}>
                {on ? "Turn off alerts" : "Retry cleanup"}
              </button>
            )}
          </div>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </>
      )}
    </details>
  );
}
