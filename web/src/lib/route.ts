import { useEffect, useState, type MouseEvent } from "react";
import { encodePublicKey } from "./keys";

export type Route =
  | { page: "feed" }
  | { page: "directory" }
  | { page: "member"; handle: string }
  | { page: "author"; rawAuthor: string };

export function authorHref(pubkey: string, handle?: string): string {
  if (handle) return "/?handle=" + encodeURIComponent(handle);
  return "/?author=" + encodeURIComponent(encodePublicKey(pubkey));
}

function currentRoute(): Route {
  const params = new URLSearchParams(window.location.search);
  const author = params.get("author");
  if (author !== null) return { page: "author", rawAuthor: author };
  const handle = params.get("handle") ?? params.get("member");
  if (handle !== null) return { page: "member", handle: handle.trim().toLowerCase() };
  return params.get("view") === "directory" ? { page: "directory" } : { page: "feed" };
}

/** Move the browser to [href] on this origin without a full page reload, and
 * tell [useRoute] listeners that the location has changed. */
export function navigate(href: string) {
  if (new URL(href, window.location.href).href === window.location.href) return;
  window.history.pushState(null, "", href);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Handle a plain left-click on an internal link with [navigate], while letting
 * modified clicks (new tab, context menu) follow the anchor normally. */
export function followLink(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
    return;
  event.preventDefault();
  navigate(event.currentTarget.href);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(currentRoute);
  useEffect(() => {
    const update = () => setRoute(currentRoute());
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);
  return route;
}
