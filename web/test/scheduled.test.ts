import { describe, expect, it, vi } from "vitest";
import { generateSecretKey } from "nostr-tools";
import { schedulePost } from "../src/lib/scheduled";

describe("scheduled API authentication", () => {
  it("sends a NIP-98 Authorization scheme accepted by the backend", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify({ id: "event-id", publish_at: 123 }), { status: 201 }),
      );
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
      await schedulePost(event, 123, generateSecretKey());
      const [, init] = fetchMock.mock.calls[0];
      const authorization = new Headers(init?.headers).get("Authorization");
      expect(authorization).toMatch(/^Nostr /);
      expect(JSON.parse(atob(authorization!.slice("Nostr ".length))).kind).toBe(27235);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
