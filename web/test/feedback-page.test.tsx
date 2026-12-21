import { afterEach, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { finalizeEvent, generateSecretKey } from "nostr-tools";

import Feedback from "../src/components/Feedback";
import { Group } from "../src/lib/feedback";
import { saveSecretKey } from "../src/lib/keys";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("fetches only the selected snapshot and reads results without proving files", async () => {
  const key = generateSecretKey();
  const sign = (kind: number, data: unknown) =>
    finalizeEvent({ kind, content: JSON.stringify(data), tags: [], created_at: 1 }, key);
  const registration = sign(28701, { commitment: "1" });
  const event = sign(28702, {
    question: "Signed question",
    closes: 1,
    ids: [registration.id],
    root: String(new Group([1n]).root),
  });
  const list = [
    { id: "other", question: "Another", closed: false },
    { id: event.id, question: "Preview", closed: true },
  ];
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json(list))
    .mockResolvedValueOnce(
      Response.json({ event, closed: true, answers: [], roster: [registration] }),
    );
  vi.stubGlobal("fetch", fetcher);
  render(<Feedback />);
  fireEvent.click(await screen.findByText(/View results/));
  expect(await screen.findByText("Signed question")).toBeVisible();
  expect(fetcher.mock.calls.map((c) => c[0])).toEqual([
    "/api/feedback",
    "/api/feedback/boxes/" + event.id,
  ]);
  expect(fetcher.mock.calls[1][1].credentials).toBe("omit");
});

it("does not download or store an unenrolled identity after a failed registration", async () => {
  const key = generateSecretKey();
  saveSecretKey(key);
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetcher);
  render(<Feedback />);
  await screen.findByText(/Select a box/);
  fireEvent.change(screen.getByLabelText(/Backup password/), {
    target: { value: "temporary test password" },
  });
  fireEvent.click(screen.getByText(/Enroll or replace/));
  await screen.findByText(/Request refused/);
  expect(fetcher.mock.calls[2][0]).toBe("/api/feedback/register");
  expect(download).not.toHaveBeenCalled();
  expect(Object.keys(localStorage).filter((k) => k.startsWith("feedback:"))).toEqual([]);
});
