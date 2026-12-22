import { verifyEvent, type Event } from "nostr-tools/pure";
import { parseThread } from "./threads";

export type Preferences = {
  token: string;
  departments: string[];
  key: string;
  pending?: boolean;
  subscription?: string;
};

function transaction<T>(run: (store: IDBObjectStore, finish: (value: T) => void) => void) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open("chaupal-alerts", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("alerts");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("alerts", "readwrite");
      let result: T;
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => resolve(result);
      run(tx.objectStore("alerts"), (value) => (result = value));
      db.close();
    };
  });
}

export function preferences() {
  return transaction<Preferences | undefined>((store, finish) => {
    const request = store.get("preferences");
    request.onsuccess = () => finish(request.result);
  });
}

export function savePreferences(value?: Preferences) {
  return transaction<void>((store) => {
    if (!value?.departments.length) store.clear();
    if (value) store.put(value, "preferences");
  });
}

export function claim(id: string, author?: string) {
  return transaction<boolean>((store, finish) => {
    const read = store.get("preferences");
    read.onsuccess = () => {
      const settings: Preferences | undefined = read.result;
      if (!settings?.departments.length || (author && !settings.departments.includes(author))) {
        finish(false);
        return;
      }
      const seen = store.get("seen");
      seen.onsuccess = () => {
        const ids: string[] = seen.result ?? [];
        if (ids.includes(id)) return finish(false);
        store.put([...ids.slice(-999), id], "seen");
        finish(true);
      };
    };
  });
}

export async function fetchNotice(id: string, selected?: string[]) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Invalid notice");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  async function get(path: string) {
    const response = await fetch(path, {
      cache: "no-store",
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok) throw new Error("Notice unavailable");
    return response.json();
  }
  try {
    const [post, roster] = await Promise.all([get("/api/posts/" + id), get("/api/members")]);
    if (
      post.id !== id ||
      post.kind !== 1 ||
      !verifyEvent(post) ||
      parseThread(post.tags) ||
      (selected && !selected.includes(post.pubkey))
    )
      throw new Error("Unexpected notice");
    const department = roster.members.find(
      (m: { pubkey: string; role: string }) => m.pubkey === post.pubkey && m.role === "department",
    );
    if (!department) throw new Error("Unknown department");
    return { post: post as Event, handle: department.handle as string };
  } finally {
    clearTimeout(timeout);
  }
}

export async function publicKey() {
  const response = await fetch("/api/push/key", { cache: "no-store" });
  if (!response.ok) throw new Error("Cannot check alert settings");
  return (await response.json()).key as string | null;
}

async function fingerprint(sub: PushSubscription) {
  const data = new TextEncoder().encode(JSON.stringify(sub.toJSON()));
  const hash = await crypto.subtle.digest("SHA-256", data);
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

async function update(prefs: Preferences, sub?: PushSubscription) {
  const json = sub?.toJSON();
  const response = await fetch("/api/push/subscription", {
    method: sub ? "PUT" : "DELETE",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + prefs.token },
    redirect: "error",
    body: sub
      ? JSON.stringify({
          endpoint: sub.endpoint,
          expirationTime: sub.expirationTime,
          ...json?.keys,
          vapid: prefs.key,
          departments: prefs.departments,
        })
      : undefined,
  });
  if (!response.ok) throw new Error("Could not update alerts. Please try again.");
}

function token() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

export async function turnOff(reg: ServiceWorkerRegistration, prefs: Preferences) {
  const cleanup = { token: prefs.token, departments: [], key: "", pending: true };
  await savePreferences(cleanup);
  const sub = await reg.pushManager.getSubscription();
  if (sub) await sub.unsubscribe();
  await update(cleanup);
  await savePreferences();
}

export async function saveSubscription(
  reg: ServiceWorkerRegistration,
  key: string,
  departments: string[],
  replacement?: PushSubscription,
) {
  const previous = await preferences();
  let sub = replacement ?? (await reg.pushManager.getSubscription());
  if (sub && (!previous || previous.key !== key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const next = {
    token: previous?.token ?? token(),
    departments,
    key,
    subscription: await fingerprint(sub),
  };
  await savePreferences({ ...next, pending: true });
  await update(next, sub);
  await savePreferences(next);
  return next;
}

export async function reconcile(
  reg: ServiceWorkerRegistration,
  replacement?: PushSubscription | null,
  currentKey?: string | null,
) {
  const prefs = await preferences();
  if (!prefs) return;
  if (!prefs.departments.length || Notification.permission !== "granted" || replacement === null) {
    await turnOff(reg, prefs);
    return;
  }
  const sub = replacement ?? (await reg.pushManager.getSubscription());
  if (!sub) {
    await turnOff(reg, prefs);
    return;
  }
  const key = currentKey === undefined ? await publicKey() : currentKey;
  if (!key) return prefs;
  if (!prefs.pending && key === prefs.key && prefs.subscription === (await fingerprint(sub)))
    return prefs;
  return saveSubscription(reg, key, prefs.departments, sub);
}
