/// <reference lib="webworker" />

import { claim, fetchNotice, preferences, reconcile } from "./lib/push";

const worker = self as unknown as ServiceWorkerGlobalScope;

async function notify(id: string) {
  let title = "Chaupal";
  let body = "Couldn’t verify this notice. Open Chaupal to check.";
  let target: string | undefined;
  let author: string | undefined;
  try {
    const settings = await preferences();
    if (!settings?.departments.length) return;
    const { post, handle } = await fetchNotice(id, settings.departments);
    title = "@" + handle + " · Chaupal";
    body = post.content.slice(0, 140);
    target = id;
    author = post.pubkey;
  } catch {
    // Never use unverified text or a payload-supplied URL as a fallback.
  }
  try {
    if (/^[0-9a-f]{64}$/.test(id) && !(await claim(id, author))) return;
  } catch {
    title = "Chaupal";
    body = "Open Chaupal to check for notices.";
    target = undefined;
  }
  await worker.registration.showNotification(title, {
    body,
    tag: "chaupal-" + (target ?? "unverified"),
    data: target,
  });
}

worker.addEventListener("push", (event) => {
  event.waitUntil(notify(event.data?.text() ?? ""));
});

worker.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const id = event.notification.data;
  const path = typeof id === "string" && /^[0-9a-f]{64}$/.test(id) ? "/?notice=" + id : "/";
  event.waitUntil(worker.clients.openWindow(path));
});

worker.addEventListener("pushsubscriptionchange", (event) => {
  const change = event as ExtendableEvent & { newSubscription?: PushSubscription | null };
  change.waitUntil(reconcile(worker.registration, change.newSubscription));
});
