import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Relay, type Event } from "nostr-tools";
import { Composer } from "../src/components/Composer";
import { Feed } from "../src/components/Feed";
import { hashtagTags } from "../src/lib/hashtags";
import { newSecretKey, publicKeyOf } from "../src/lib/keys";
import { storedKeySigner } from "../src/lib/signer";

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("hashtags", () => {
  it("keeps the first occurrence of each tag and ignores URL fragments", () => {
    const text = "Quiz on Friday #Quiz #LHC, #quiz! # https://example.com/#top word#part";
    expect(hashtagTags(text)).toEqual([
      ["t", "quiz"],
      ["t", "lhc"],
    ]);
    expect(hashtagTags("https://example.com/?q=#skip #")).toEqual([]);
  });

  it("handles punctuation, line breaks and non-English words", () => {
    expect(hashtagTags("(#Club_2)\n#हिंदी")).toEqual([
      ["t", "club_2"],
      ["t", "हिंदी"],
    ]);
  });

  it("publishes the tags with the original post text", async () => {
    const relay = new Relay("ws://localhost:8000");
    const publish = vi.spyOn(relay, "publish").mockResolvedValue("");
    const secretKey = newSecretKey();
    render(
      <Composer
        relay={relay}
        signer={storedKeySigner(secretKey)}
        pubkey={publicKeyOf(secretKey)}
        connected
      />,
    );
    const content = "Quiz on Friday #Quiz #LHC";
    fireEvent.change(screen.getByLabelText("New post"), { target: { value: content } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    await waitFor(() => expect(screen.getByLabelText("New post")).toHaveValue(""));
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 1,
        content,
        tags: [
          ["t", "quiz"],
          ["t", "lhc"],
        ],
      }),
    );
  });
});

function renderFeed() {
  vi.stubGlobal("fetch", async () => Response.json({ limitation: { max_limit: 500 } }));
  const close = vi.fn();
  const relay = new Relay("ws://localhost:8000");
  // The feed ignores EOSE from a relay that isn't connected.
  vi.spyOn(relay, "connected", "get").mockReturnValue(true);
  const subscribe = vi
    .spyOn(relay, "subscribe")
    .mockImplementation((filters, params) =>
      relay.prepareSubscription(filters, { ...params, onclose: close }),
    );
  render(<Feed relay={relay} handles={new Map()} />);
  return { subscribe, close };
}

function post(content: string): Event {
  return {
    id: content,
    pubkey: "a".repeat(64),
    created_at: 1000,
    kind: 1,
    tags: [],
    content,
    sig: "",
  };
}

describe("tag feed", () => {
  it("opens a shared tag URL, loads profiles and shows live posts", () => {
    window.history.replaceState(null, "", "/?tag=Quiz");
    const { subscribe } = renderFeed();
    const [filters, handlers] = subscribe.mock.calls[0];
    expect(filters).toEqual([
      { kinds: [1, 1068, 31922, 31923], limit: 200, "#t": ["quiz"] },
      { kinds: [0], limit: 0 },
    ]);
    expect(screen.getByRole("heading", { name: "#quiz" })).toBeInTheDocument();
    act(() => handlers.oneose?.());
    expect(screen.getByText(/No posts yet/)).toBeInTheDocument();
    act(() => handlers.onevent?.(post("Quiz starts now")));
    expect(screen.getByText("Quiz starts now")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "All posts" }));
    expect(window.location.search).toBe("");
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
  });

  it("links only hashtags, replaces the subscription and restores the feed on Back", async () => {
    const { subscribe, close } = renderFeed();
    const [, handlers] = subscribe.mock.calls[0];
    const content = "<b>#Quiz</b> https://example.com/#top";
    act(() => {
      handlers.onevent?.(post(content));
      handlers.oneose?.();
    });
    const link = screen.getByRole("link", { name: "#Quiz" });
    expect(link).toHaveAttribute("href", "?tag=quiz");
    expect(link).toHaveTextContent("#Quiz");
    expect(screen.getByRole("article")).toHaveTextContent(content);
    fireEvent.click(link);
    expect(window.location.search).toBe("?tag=quiz");
    expect(close).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("article")).not.toBeInTheDocument();
    expect(subscribe.mock.calls[3][0][0]["#t"]).toEqual(["quiz"]);

    window.history.back();
    await waitFor(() => expect(subscribe).toHaveBeenCalledTimes(5));
    expect(subscribe.mock.calls[4][0][0]).toEqual({ kinds: [1, 1068, 31922, 31923], limit: 200 });
    expect(close).toHaveBeenCalledTimes(4);
  });
});
