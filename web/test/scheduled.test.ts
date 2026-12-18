import { describe, expect, it, vi } from "vitest";
import { generateSecretKey } from "nostr-tools";
import { schedulePost } from "../src/lib/scheduled";

describe("scheduled API authentication", () => {
  it("sends a NIP-98 Authorization scheme accepted by the backend", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ id: "event-id" }), { status: 201 }));
    try {
      const event = {
        id: "event-id",
        pubkey: "",
        created_at: 1,
        kind: 1,
        tags: [],
        content: "x",
        sig: "",
      };
      await schedulePost(event, generateSecretKey());
      const [, init] = fetchMock.mock.calls[0];
      expect(JSON.parse(String(init?.body))).toEqual({ event });
      const authorization = new Headers(init?.headers).get("Authorization");
      expect(authorization).toMatch(/^Nostr /);
      expect(JSON.parse(atob(authorization!.slice("Nostr ".length))).kind).toBe(27235);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
