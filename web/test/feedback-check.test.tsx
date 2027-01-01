import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { createHash } from "node:crypto";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { encrypt } from "nostr-tools/nip49";

import Feedback from "../src/components/Feedback";
import { Group, Identity, nullifierOf } from "../src/lib/feedback";
import { publicKeyOf, saveSecretKey } from "../src/lib/keys";

// Real proofs are checked in feedback-proof.test.ts. Making them for every box here is slow.
vi.mock("../src/lib/feedback", async (original) => ({
  ...(await original<typeof import("../src/lib/feedback")>()),
  verifyProof: async () => true,
}));

const PASSWORD = "temporary test password";
const sign = (key: Uint8Array, kind: number, data: unknown) =>
  finalizeEvent({ kind, content: JSON.stringify(data), tags: [], created_at: 1 }, key);

const people = Array.from({ length: 6 }, () => {
  const secret = generateSecretKey();
  return { key: generateSecretKey(), secret, identity: new Identity(secret) };
});
const organiser = generateSecretKey();
const roster = people.map(({ key, identity }) =>
  sign(key, 28701, { commitment: identity.commitment.toString(), previous: null }),
);
const root = new Group(people.map(({ identity }) => identity.commitment)).root.toString();
const event = sign(organiser, 28702, {
  question: "How is the mess food?",
  closes: 1,
  ids: roster.map((row) => row.id),
  root,
});

/** The answer that person `i` sent. */
function answerOf(i: number, answer = "answer " + i) {
  const message = BigInt("0x" + createHash("sha256").update(answer).digest("hex")).toString();
  const proof = {
    nullifier: nullifierOf(people[i].identity, event.id),
    scope: BigInt("0x" + event.id).toString(),
    merkleTreeDepth: 16,
    merkleTreeRoot: root,
    message,
    points: [],
  };
  return { answer: answer as string | null, proof, moderation: null as unknown };
}
function hidden(i: number) {
  const reply = answerOf(i);
  const action = { box: event.id, nullifier: reply.proof.nullifier, reason: "spam" };
  return { ...reply, answer: null, moderation: sign(organiser, 28703, action) };
}

const all = () => people.map((_, i) => answerOf(i));
let fetcher: ReturnType<typeof vi.fn>;

/** Opens the closed box with these answers, as person 0 unless `backup` is someone else's. */
async function open(answers: unknown[], backup: Uint8Array | null = people[0].secret) {
  if (backup) {
    const storage = "feedback:" + publicKeyOf(people[0].key);
    localStorage.setItem(storage, encrypt(backup, PASSWORD, 10));
  }
  fetcher = vi.fn(async (url: string) =>
    Response.json(
      url === "/api/feedback"
        ? [{ id: event.id, question: "How is the mess food?", closed: true }]
        : { event, roster, closed: true, answers },
    ),
  );
  vi.stubGlobal("fetch", fetcher);
  const page = render(<Feedback />);
  fireEvent.click(await screen.findByText(/View results/));
  await screen.findByText(/Results code/);
  return page;
}
async function check(password = PASSWORD) {
  const notice = screen.getByRole("status");
  fireEvent.change(screen.getByLabelText(/Backup password/), { target: { value: password } });
  fireEvent.click(screen.getByText("Check that my answer was counted"));
  await vi.waitFor(() => expect(notice).not.toHaveTextContent(/Working|Signatures/));
  return notice.textContent;
}
async function codeFor(answers: unknown[]) {
  const page = await open(answers);
  const code = screen.getByText(/Results code/).querySelector("code")!.textContent;
  page.unmount();
  return code;
}

beforeEach(() => saveSecretKey(people[0].key));
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("says that an answer is counted, without telling the relay", async () => {
  await open(all());
  const requests = fetcher.mock.calls.length;
  const saved = JSON.stringify(localStorage);
  expect(await check()).toBe("Your answer is counted.");
  expect(fetcher).toHaveBeenCalledTimes(requests);
  expect(JSON.stringify(localStorage)).toBe(saved);
});

it("says that an answer is counted when a moderator hid its text", async () => {
  await open([hidden(0), ...all().slice(1)]);
  expect(await check()).toBe("Your answer is counted, but a moderator hid its text.");
});

it("says that an answer is missing, without guessing why", async () => {
  await open(all().slice(1));
  expect(await check()).toBe(
    "Couldn't find an answer linked to this backup. This page can't tell why.",
  );
});

it("doesn't call it a missing answer when the backup is from after the box opened", async () => {
  await open(all(), generateSecretKey());
  expect(await check()).toBe(
    "This backup wasn't enrolled when this box opened. If you replaced it since, use the older one.",
  );
});

it("asks for the backup and its password", async () => {
  const page = await open(all(), null);
  expect(await check()).toBe("Restore your feedback backup first.");
  page.unmount();
  await open(all());
  expect(await check("not the right password")).toBe(
    "Could not open your backup. Check the backup password.",
  );
});

it("explains a box with fewer than five answers", async () => {
  await open([]);
  expect(screen.getByText("Fewer than five answers, so none were kept")).toBeVisible();
  expect(screen.queryByText("Check that my answer was counted")).toBeNull();
});

it("gives a code that changes with the answers, but not with their order or hidden text", async () => {
  const code = await codeFor(all());
  expect(code).toMatch(/^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
  expect(await codeFor(all().reverse())).toBe(code);
  expect(await codeFor([hidden(0), ...all().slice(1)])).toBe(code);

  const removed = await codeFor(all().slice(1));
  const changed = await codeFor([answerOf(0, "something else"), ...all().slice(1)]);
  expect(new Set([code, removed, changed, await codeFor([])]).size).toBe(4);
});
