import { finalizeEvent, nip98 } from "nostr-tools";
import type { Event } from "nostr-tools";

export type ScheduledPost = {
  id: string;
  pubkey: string;
  publish_at: number;
  created_at: number;
  updated_at: number;
  status: "pending" | "publishing" | "published" | "cancelled" | "rejected";
  supersedes?: string | null;
  event: Event;
};

async function token(path: string, method: string, secretKey: Uint8Array) {
  const url = new URL(path, window.location.href).toString();
  return nip98.getToken(url, method, (event) => finalizeEvent(event, secretKey), true);
}

async function request<T>(
  path: string,
  method: string,
  secretKey: Uint8Array,
  body?: unknown,
): Promise<T> {
  const authorization = await token(path, method, secretKey);
  const response = await fetch(path, {
    method,
    headers: {
      Authorization: authorization,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}

export async function schedulePost(
  event: Event,
  publishAt: number,
  secretKey: Uint8Array,
  supersedes?: string,
) {
  return request<{ id: string; publish_at: number }>("/api/scheduled", "POST", secretKey, {
    event,
    publish_at: publishAt,
    supersedes,
  });
}

export async function getScheduled(secretKey: Uint8Array) {
  return request<{ scheduled: ScheduledPost[] }>("/api/scheduled", "GET", secretKey);
}

export async function cancelScheduled(id: string, secretKey: Uint8Array) {
  return request<{ status: string }>(
    `/api/scheduled/${encodeURIComponent(id)}`,
    "DELETE",
    secretKey,
  );
}
