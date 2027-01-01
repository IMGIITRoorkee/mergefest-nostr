import { finalizeEvent, getPublicKey, type Event, type Relay } from "nostr-tools";
import { v2 as nip44 } from "nostr-tools/nip44";

export const NIP46_KIND = 24133;
const HTTP_AUTH_KIND = 27235;

export type ClubRole = "member" | "admin";

export type ManagedClub = {
  pubkey: string;
  name: string;
  role: ClubRole;
};

export type ClubMember = {
  pubkey: string;
  role: ClubRole;
  added_at: number;
  added_by: string;
};

export type UnsignedTemplate = {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
};

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Builds a NIP-98 Authorization header for the exact URL, method, and optional request body. */
export async function nip98Header(
  secretKey: Uint8Array,
  url: string,
  method: string,
  body?: string,
): Promise<string> {
  const tags: string[][] = [
    ["u", url],
    ["method", method.toUpperCase()],
  ];
  if (body && body.length > 0) {
    tags.push(["payload", await sha256Hex(body)]);
  }
  const event = finalizeEvent(
    {
      kind: HTTP_AUTH_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content: "",
    },
    secretKey,
  );
  return `Nostr ${toBase64Utf8(JSON.stringify(event))}`;
}

function absoluteUrl(path: string): string {
  return new URL(path, window.location.origin).href;
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const data: { detail?: string } = await response.json();
    if (data?.detail) return data.detail;
  } catch {
    // Fall through to status text.
  }
  return `Request failed (${response.status})`;
}

/**
 * Returns the clubs this member can post for.
 * If the optional signer service is not running, resolves to an empty list instead of failing.
 */
export async function fetchMyClubs(
  secretKey: Uint8Array,
  signal?: AbortSignal,
): Promise<ManagedClub[]> {
  try {
    const path = "/api/clubs/mine";
    const auth = await nip98Header(secretKey, absoluteUrl(path), "GET");
    const response = await fetch(path, {
      method: "GET",
      headers: { Authorization: auth },
      signal,
    });
    if (!response.ok) return [];
    const body: { clubs?: ManagedClub[] } = await response.json();
    return Array.isArray(body.clubs) ? body.clubs : [];
  } catch {
    return [];
  }
}

export async function listClubMembers(
  secretKey: Uint8Array,
  clubPubkey: string,
  signal?: AbortSignal,
): Promise<ClubMember[]> {
  const path = `/api/clubs/${clubPubkey}/members`;
  const auth = await nip98Header(secretKey, absoluteUrl(path), "GET");
  const response = await fetch(path, {
    method: "GET",
    headers: { Authorization: auth },
    signal,
  });
  if (!response.ok) throw new Error(await readErrorDetail(response));
  const body: { members?: ClubMember[] } = await response.json();
  return Array.isArray(body.members) ? body.members : [];
}

export async function addClubMember(
  secretKey: Uint8Array,
  clubPubkey: string,
  pubkey: string,
  role: ClubRole,
): Promise<ClubMember> {
  const path = `/api/clubs/${clubPubkey}/members`;
  const payload = JSON.stringify({ pubkey, role });
  const auth = await nip98Header(secretKey, absoluteUrl(path), "POST", payload);
  const response = await fetch(path, {
    method: "POST",
    headers: {
      Authorization: auth,
      "Content-Type": "application/json",
    },
    body: payload,
  });
  if (!response.ok) throw new Error(await readErrorDetail(response));
  return (await response.json()) as ClubMember;
}

export async function removeClubMember(
  secretKey: Uint8Array,
  clubPubkey: string,
  pubkey: string,
): Promise<void> {
  const path = `/api/clubs/${clubPubkey}/members/${pubkey}`;
  const auth = await nip98Header(secretKey, absoluteUrl(path), "DELETE");
  const response = await fetch(path, {
    method: "DELETE",
    headers: { Authorization: auth },
  });
  if (!response.ok) throw new Error(await readErrorDetail(response));
}

function makeRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * Asks the club's NIP-46 remote signer to sign and publish an event on the club's behalf.
 * The club's secret key never leaves the signer.
 */
export async function signAndPublishAsClub(
  relay: Relay,
  secretKey: Uint8Array,
  clubPubkey: string,
  template: UnsignedTemplate,
  timeoutMs = 10_000,
): Promise<Event> {
  const myPubkey = getPublicKey(secretKey);
  const convKey = nip44.utils.getConversationKey(secretKey, clubPubkey);
  const reqId = makeRequestId();
  const rpcPayload = JSON.stringify({
    id: reqId,
    method: "sign_event",
    params: [JSON.stringify(template)],
  });
  const encrypted = nip44.encrypt(rpcPayload, convKey);
  const now = Math.floor(Date.now() / 1000);
  const requestEvent = finalizeEvent(
    {
      kind: NIP46_KIND,
      created_at: now,
      tags: [["p", clubPubkey]],
      content: encrypted,
    },
    secretKey,
  );

  return await new Promise<Event>((resolve, reject) => {
    let settled = false;
    let sub: { close: () => void } | null = null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sub?.close();
      } catch {
        // Ignore close errors.
      }
      fn();
    };

    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new Error(
            "No reply from the club signer. You may no longer be a member, or the signer may be offline.",
          ),
        ),
      );
    }, timeoutMs);

    sub = relay.subscribe(
      [
        {
          kinds: [NIP46_KIND],
          authors: [clubPubkey],
          "#p": [myPubkey],
          since: now - 5,
        },
      ],
      {
        onevent(replyEvent) {
          if (replyEvent.pubkey !== clubPubkey) return;
          try {
            const plain = nip44.decrypt(replyEvent.content, convKey);
            const msg: { id?: string; result?: string; error?: string } = JSON.parse(plain);
            if (msg.id !== reqId) return;
            if (msg.error) {
              finish(() => reject(new Error(msg.error)));
              return;
            }
            if (typeof msg.result === "string") {
              const signed = JSON.parse(msg.result) as Event;
              finish(() => resolve(signed));
              return;
            }
            finish(() => reject(new Error("Club signer sent an invalid reply.")));
          } catch {
            // Ignore undecipherable or unrelated events.
          }
        },
      },
    );

    Promise.resolve(relay.publish(requestEvent)).catch((err) => {
      finish(() => reject(err instanceof Error ? err : new Error(String(err))));
    });
  });
}
