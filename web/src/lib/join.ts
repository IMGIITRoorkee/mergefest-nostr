import { nip98 } from "nostr-tools";
import type { Signer } from "./signer";

/** Find the member handle associated with a public key in the server's NIP-05 document. */
export async function handleOf(pubkey: string): Promise<string | null> {
  const response = await fetch("/.well-known/nostr.json", { cache: "no-store" });
  if (!response.ok) throw new Error(`nostr.json returned ${response.status}`);
  const body: { names?: Record<string, string> } = await response.json();
  return Object.entries(body?.names ?? {}).find(([, key]) => key === pubkey)?.[0] ?? null;
}

/**
 * Become a member with this handle. The request is signed through the selected signer (NIP-98),
 * which proves to the server that we control the account.
 */
export async function join(handle: string, signer: Signer): Promise<void> {
  const url = new URL("/api/join", window.location.origin).href;
  const authorization = await nip98.getToken(url, "POST", (event) => signer.signEvent(event), true);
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
