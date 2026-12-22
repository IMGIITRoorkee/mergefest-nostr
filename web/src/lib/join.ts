import { finalizeEvent, nip98 } from "nostr-tools";
import { nowSeconds } from "./clock";

/**
 * Become a member with this key and handle. The request is signed with the key (NIP-98),
 * which proves to the server that we really hold it.
 */
export async function join(handle: string, secretKey: Uint8Array): Promise<void> {
  const url = new URL("/api/join", window.location.origin).href;
  const authorization = await nip98.getToken(
    url,
    "POST",
    (event) => finalizeEvent({ ...event, created_at: nowSeconds() }, secretKey),
    true,
  );
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ handle }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `The server said ${response.status}`);
  }
}
