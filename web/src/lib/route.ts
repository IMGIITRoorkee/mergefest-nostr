import { useEffect, useState, type MouseEvent } from "react";

export type Route = { page: "feed" } | { page: "directory" } | { page: "member"; handle: string };

function currentRoute(): Route {
  const params = new URLSearchParams(window.location.search);
  const handle = params.get("member");
  if (handle) return { page: "member", handle: handle.toLowerCase() };
  return params.get("view") === "directory" ? { page: "directory" } : { page: "feed" };
}

/** Changes the address without reloading, and tells everyone who reads it. */
export function navigate(href: string) {
  if (new URL(href, window.location.href).href === window.location.href) return;
  window.history.pushState(null, "", href);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** For a link's onClick. Leaves "open in new tab" clicks to the browser. */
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
