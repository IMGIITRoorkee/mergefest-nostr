import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchHandles, fetchRoles } from "../src/lib/handles";
import { loadSavedHandles, loadSavedRoles } from "../src/lib/savedMembers";

describe("saved member list", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("saves handles and roles with the time each fetch succeeded", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(
        url.includes("nostr.json")
          ? { names: { maths: "a".repeat(64) } }
          : { members: [{ pubkey: "a".repeat(64), handle: "maths", role: "department" }] },
      ),
    );
    await fetchHandles();
    await fetchRoles();
    expect(loadSavedHandles()).toEqual({
      fetchedAt: 1_800_000_000_000,
      byKey: { ["a".repeat(64)]: "maths" },
    });
    expect(loadSavedRoles()?.byKey["a".repeat(64)]).toBe("department");
    vi.restoreAllMocks();
  });

  it("keeps the last list when a fetch fails", async () => {
    localStorage.setItem(
      "chaupal:saved-handles",
      JSON.stringify({ fetchedAt: 5, byKey: { k: "x" } }),
    );
    vi.stubGlobal("fetch", async () => new Response("", { status: 502 }));
    await expect(fetchHandles()).rejects.toThrow();
    expect(loadSavedHandles()).toEqual({ fetchedAt: 5, byKey: { k: "x" } });
  });

  it("ignores a broken saved list", () => {
    localStorage.setItem("chaupal:saved-handles", "{not json");
    expect(loadSavedHandles()).toBeNull();
    localStorage.setItem(
      "chaupal:saved-roles",
      JSON.stringify({ fetchedAt: 1, byKey: { k: "admin" } }),
    );
    expect(loadSavedRoles()).toEqual({ fetchedAt: 1, byKey: {} });
  });
});
