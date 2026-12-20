import { expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { encrypt, decrypt } from "nostr-tools/nip49";
import { Identity, Group, prepare } from "../src/lib/feedback";
import { audit } from "../src/components/Feedback";
it("restores the same commitment and refuses a wrong password", () => {
  const secret = generateSecretKey();
  const backup = encrypt(secret, "passphrase", 10);
  expect(new Identity(decrypt(backup, "passphrase")).commitment).toBe(
    new Identity(secret).commitment,
  );
  expect(() => decrypt(backup, "other")).toThrow();
});
it("rejects two signed commitments from one key even with a matching signed root", async () => {
  const key = generateSecretKey();
  const sign = (kind: number, data: unknown) =>
    finalizeEvent({ kind, content: JSON.stringify(data), created_at: 1, tags: [] }, key);
  const rows = [1n, 2n].map((n) => sign(28701, { commitment: String(n) }));
  function snapshot(roster: typeof rows) {
    const root = new Group(
      roster.map((e) => BigInt(JSON.parse(e.content).commitment)),
    ).root.toString();
    return {
      roster,
      event: sign(28702, { ids: roster.map((e) => e.id), root }),
      closed: false,
      answers: [],
    };
  }
  await expect(audit(snapshot(rows.slice(0, 1)))).resolves.toBeDefined();
  await expect(audit(snapshot(rows))).rejects.toThrow();
  const forged = snapshot(rows.slice(0, 1));
  forged.event = JSON.parse(JSON.stringify(forged.event));
  forged.event.content = "{}";
  await expect(audit(forged)).rejects.toThrow();
});

it("reuses versioned public proving files across reloads without credentials", async () => {
  const fetchFile = vi.fn(async () => new Response("fixture"));
  vi.stubGlobal("fetch", fetchFile);
  vi.stubGlobal("URL", { createObjectURL: () => "blob:fixture" });
  try {
    await Promise.all([prepare(), prepare()]);
    expect(fetchFile).toHaveBeenCalledTimes(2);
    for (const ext of ["wasm", "zkey"]) {
      expect(fetchFile).toHaveBeenCalledWith("/proofs/16." + ext + "?v=4.13.0", {
        cache: "force-cache",
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
