import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event,
  type Relay,
} from "nostr-tools";
import { describe, expect, it, vi } from "vitest";
import { EditProfile } from "../src/components/EditProfile";
import { storedKeySigner } from "../src/lib/signer";

type SubCallbacks = {
  onevent?: (event: Event) => void;
  oneose?: () => void;
};

function createFakeRelay(options?: {
  initialEvents?: Event[];
  publishImpl?: (event: Event) => Promise<void>;
}) {
  let callbacks: SubCallbacks = {};
  const published: Event[] = [];
  const relay = {
    connected: true,
    subscribe(_filters: unknown, cb: SubCallbacks) {
      callbacks = cb;
      queueMicrotask(() => {
        for (const ev of options?.initialEvents ?? []) {
          cb.onevent?.(ev);
        }
        cb.oneose?.();
      });
      return { close: vi.fn() };
    },
    async publish(event: Event) {
      if (options?.publishImpl) {
        await options.publishImpl(event);
      }
      published.push(event);
    },
  } as unknown as Relay;

  return {
    relay,
    published,
    emit(event: Event) {
      act(() => {
        callbacks.onevent?.(event);
      });
    },
  };
}

function makeProfile(
  secretKey: Uint8Array,
  content: Record<string, unknown>,
  createdAt: number,
  tags: string[][] = [],
): Event {
  return finalizeEvent(
    { kind: 0, created_at: createdAt, tags, content: JSON.stringify(content) },
    secretKey,
  );
}

describe("EditProfile", () => {
  it("loads existing fields, preserves unknown fields, and bumps created_at on rapid saves", async () => {
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk);
    const now = Math.floor(Date.now() / 1000);
    const initial = makeProfile(
      sk,
      {
        name: "Asha",
        about: "Hello",
        picture: "https://example.com/old.png",
        website: "https://asha.example",
        nip05: "asha@iitr.ac.in",
        banner: "https://example.com/banner.png",
      },
      now,
    );
    const fake = createFakeRelay({ initialEvents: [initial] });
    const user = userEvent.setup();

    render(
      <EditProfile
        relay={fake.relay}
        signer={storedKeySigner(sk)}
        pubkey={pubkey}
        connected
        onClose={vi.fn()}
      />,
    );

    const nameInput = await screen.findByLabelText(/Display name/i);
    await waitFor(() => expect(nameInput).toHaveValue("Asha"));
    expect(screen.getByAltText("Profile preview")).toHaveAttribute(
      "src",
      "https://example.com/old.png",
    );

    await user.clear(nameInput);
    await user.type(nameInput, "Asha Verma");
    await user.click(screen.getByRole("button", { name: "Save profile" }));

    await waitFor(() => expect(fake.published).toHaveLength(1));
    const firstContent = JSON.parse(fake.published[0].content);
    expect(firstContent).toMatchObject({
      name: "Asha Verma",
      about: "Hello",
      picture: "https://example.com/old.png",
      website: "https://asha.example",
      nip05: "asha@iitr.ac.in",
      banner: "https://example.com/banner.png",
    });
    expect(fake.published[0].created_at).toBeGreaterThan(initial.created_at);

    await user.clear(nameInput);
    await user.type(nameInput, "Asha V.");
    await user.click(screen.getByRole("button", { name: "Save profile" }));

    await waitFor(() => expect(fake.published).toHaveLength(2));
    expect(fake.published[1].created_at).toBeGreaterThan(fake.published[0].created_at);
  });

  it("lets someone without a profile create one", async () => {
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk);
    const fake = createFakeRelay({ initialEvents: [] });
    const user = userEvent.setup();

    render(
      <EditProfile
        relay={fake.relay}
        signer={storedKeySigner(sk)}
        pubkey={pubkey}
        connected
        onClose={vi.fn()}
      />,
    );

    const nameInput = await screen.findByLabelText(/Display name/i);
    await waitFor(() => expect(nameInput).toBeEnabled());

    await user.type(nameInput, "New Member");
    await user.type(screen.getByLabelText(/About/i), "First time here");
    await user.click(screen.getByRole("button", { name: "Save profile" }));

    await waitFor(() => expect(fake.published).toHaveLength(1));
    expect(JSON.parse(fake.published[0].content)).toEqual({
      name: "New Member",
      about: "First time here",
    });
  });

  it("disables saving when the existing profile JSON is malformed", async () => {
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk);
    const bad = finalizeEvent({ kind: 0, created_at: 1000, tags: [], content: "{not-json" }, sk);
    const fake = createFakeRelay({ initialEvents: [bad] });

    render(
      <EditProfile
        relay={fake.relay}
        signer={storedKeySigner(sk)}
        pubkey={pubkey}
        connected
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText(/Could not load your existing profile/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save profile" })).toBeDisabled();
  });

  it("shows a conflict banner on multi-tab updates and can load the latest version", async () => {
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk);
    const initial = makeProfile(sk, { name: "First", website: "https://old.example" }, 1000);
    const fake = createFakeRelay({ initialEvents: [initial] });
    const user = userEvent.setup();

    render(
      <EditProfile
        relay={fake.relay}
        signer={storedKeySigner(sk)}
        pubkey={pubkey}
        connected
        onClose={vi.fn()}
      />,
    );

    const nameInput = await screen.findByLabelText(/Display name/i);
    await waitFor(() => expect(nameInput).toHaveValue("First"));
    await user.type(nameInput, " Draft");

    const fromOtherTab = makeProfile(
      sk,
      { name: "From Tab 2", website: "https://new.example" },
      1001,
    );
    fake.emit(fromOtherTab);

    expect(await screen.findByText(/updated in another tab/i)).toBeInTheDocument();
    expect(nameInput).toHaveValue("First Draft");

    await user.click(screen.getByRole("button", { name: "Load latest" }));
    expect(nameInput).toHaveValue("From Tab 2");
  });

  it("shows relay rejection reason and keeps what the user typed", async () => {
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk);
    const fake = createFakeRelay({
      publishImpl: async () => {
        throw new Error("restricted: display name is reserved");
      },
    });
    const user = userEvent.setup();

    render(
      <EditProfile
        relay={fake.relay}
        signer={storedKeySigner(sk)}
        pubkey={pubkey}
        connected
        onClose={vi.fn()}
      />,
    );

    const nameInput = await screen.findByLabelText(/Display name/i);
    await waitFor(() => expect(nameInput).toBeEnabled());
    await user.type(nameInput, "Dean");
    await user.click(screen.getByRole("button", { name: "Save profile" }));

    expect(await screen.findByText("restricted: display name is reserved")).toBeInTheDocument();
    expect(nameInput).toHaveValue("Dean");
  });
});
