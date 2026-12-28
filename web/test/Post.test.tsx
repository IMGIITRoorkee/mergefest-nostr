import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Event } from "nostr-tools";
import { Post } from "../src/components/Post";
import { formatFullTime } from "../src/lib/posts";

const event: Event = {
  id: "1".repeat(64),
  pubkey: "a".repeat(64),
  created_at: 1765000000,
  kind: 1,
  tags: [],
  content: "Quiz on Friday, 6 pm",
  sig: "0".repeat(128),
};

describe("Post", () => {
  it("shows the name, handle and a tick for a member", () => {
    render(<Post event={event} profile={{ name: "Quiz Club", createdAt: 1 }} handle="quizclub" />);
    expect(screen.getByText("Quiz Club")).toBeInTheDocument();
    expect(screen.getByText("@quizclub")).toBeInTheDocument();
    expect(screen.getByLabelText("verified")).toBeInTheDocument();
    expect(screen.getByText("Quiz on Friday, 6 pm")).toBeInTheDocument();
  });

  it("shows a relative time and keeps the full date and time in the tooltip", () => {
    vi.useFakeTimers();
    let unmount: (() => void) | undefined;
    try {
      vi.setSystemTime(new Date((event.created_at + 3 * 3600) * 1000));
      ({ unmount } = render(<Post event={event} />));
      const time = screen.getByText("3h");
      expect(time.tagName).toBe("TIME");
      expect(time).toHaveAttribute("title", formatFullTime(event.created_at));
      expect(time).toHaveAttribute("datetime", new Date(event.created_at * 1000).toISOString());
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });

  it("updates relative times every minute while the page stays open", () => {
    vi.useFakeTimers();
    let unmount: (() => void) | undefined;
    try {
      vi.setSystemTime(new Date(event.created_at * 1000));
      ({ unmount } = render(<Post event={event} />));
      expect(screen.getByText("just now")).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(screen.getByText("1m")).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(59 * 60_000);
      });
      expect(screen.getByText("1h")).toBeInTheDocument();
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });

  it("shows a short key and no tick for someone who isn't a member", () => {
    render(<Post event={event} />);
    expect(screen.queryByLabelText("verified")).not.toBeInTheDocument();
    expect(screen.getAllByText(/^npub1/)).not.toHaveLength(0);
  });

  it("shows HTML in a post as plain text", () => {
    render(<Post event={{ ...event, content: "<b>bold</b>" }} />);
    expect(screen.getByText("<b>bold</b>")).toBeInTheDocument();
  });

  it("hides warned content until the accessible Show post control is activated", () => {
    render(
      <Post
        event={{
          ...event,
          tags: [["content-warning", "Spoilers"]],
          content: "The ending",
        }}
      />,
    );
    expect(screen.getByText("Spoilers")).toBeVisible();
    expect(screen.getByText("The ending")).not.toBeVisible();
    expect(screen.queryByRole("button", { name: "Print" })).not.toBeInTheDocument();

    const reveal = screen.getByRole("button", { name: "Show post" });
    expect(reveal).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(reveal);

    expect(screen.getByText("The ending")).toBeVisible();
    expect(screen.getByRole("button", { name: "Print" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Hide post" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("uses a generic label when the warning has no reason", () => {
    render(<Post event={{ ...event, tags: [["content-warning"]] }} />);
    expect(screen.getByText("Content warning")).toBeVisible();
    expect(screen.getByRole("button", { name: "Show post" })).toBeVisible();
  });

  it("keeps the like button read-only when logged out", () => {
    const onLike = vi.fn();
    render(<Post event={event} likeCount={5} canLike={false} onLike={onLike} />);

    const button = screen.getByRole("button", { name: "Like (5)" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button);
    expect(onLike).not.toHaveBeenCalled();
  });

  it("prevents duplicate publishes on rapid double-clicks and renders filled state once liked", async () => {
    let resolvePublish!: () => void;
    const onLike = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePublish = resolve;
        }),
    );

    const { rerender } = render(
      <Post event={event} likeCount={3} likedByMe={false} canLike={true} onLike={onLike} />,
    );

    const button = screen.getByRole("button", { name: "Like (3)" });
    fireEvent.click(button);
    fireEvent.click(button);

    expect(onLike).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();

    resolvePublish();
    await waitFor(() => expect(button).not.toBeDisabled());

    rerender(<Post event={event} likeCount={4} likedByMe={true} canLike={true} onLike={onLike} />);
    const likedButton = screen.getByRole("button", { name: "Unlike (4)" });
    expect(likedButton).toHaveAttribute("aria-pressed", "true");
    expect(likedButton).not.toBeDisabled();
  });

  it("shows the relay error when liking is refused", async () => {
    const onLike = vi.fn().mockRejectedValue(new Error("blocked: members only"));
    render(<Post event={event} likeCount={0} likedByMe={false} canLike={true} onLike={onLike} />);

    fireEvent.click(screen.getByRole("button", { name: "Like (0)" }));
    expect(await screen.findByText("blocked: members only")).toBeInTheDocument();
  });

  it("shows the profile picture when given an https URL", () => {
    const { container } = render(
      <Post
        event={event}
        profile={{ name: "Quiz Club", picture: "https://example.com/avatar.png", createdAt: 1 }}
      />,
    );
    const img = container.querySelector(".avatar img") as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img?.src).toBe("https://example.com/avatar.png");
    expect(container.querySelector(".avatar")?.textContent).toBe("");
  });

  it("falls back to the letter when the profile picture fails to load", () => {
    const { container } = render(
      <Post
        event={event}
        profile={{ name: "Quiz Club", picture: "https://example.com/broken.png", createdAt: 1 }}
      />,
    );
    const img = container.querySelector(".avatar img") as HTMLImageElement;
    fireEvent.error(img);
    expect(container.querySelector(".avatar img")).toBeNull();
    expect(container.querySelector(".avatar")?.textContent).toBe("Q");
  });

  it("falls back to the letter when the picture URL is not https", () => {
    const { container } = render(
      <Post
        event={event}
        profile={{ name: "Quiz Club", picture: "http://example.com/avatar.png", createdAt: 1 }}
      />,
    );
    expect(container.querySelector(".avatar img")).toBeNull();
    expect(container.querySelector(".avatar")?.textContent).toBe("Q");
  });

  const showCustom = (content: string) => render(<Post event={{ ...event, content }} />);
  const hrefs = () => screen.queryAllByRole("link").map((a) => a.getAttribute("href"));

  it.each([
    ["see https://example.com.", "https://example.com"],
    ["यहाँ देखें https://example.com।", "https://example.com"],
    ["(https://example.com)", "https://example.com"],
    ["(https://en.wikipedia.org/wiki/Quiz_(film))", "https://en.wikipedia.org/wiki/Quiz_(film)"],
    ["http://example.com/a?b=1#c, ok", "http://example.com/a?b=1#c"],
  ])("finds where the link ends in %s", (content, href) => {
    const { container } = showCustom(content);
    expect(hrefs()).toEqual([href]);
    expect(container.querySelector(".post-content")?.textContent).toBe(content);
  });

  it("links several links, opens them in a new tab and keeps line breaks", () => {
    const content = "One https://a.example\nTwo http://b.example #quiz";
    const { container } = showCustom(content);
    expect(hrefs()).toEqual(["https://a.example", "http://b.example", "?tag=quiz"]);
    const link = screen.getByRole("link", { name: "https://a.example" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(container.querySelector(".post-content")?.textContent).toBe(content);
  });

  it.each(["javascript:alert(1)", "data:text/html,hi", "ftp://example.com", "https://."])(
    "leaves %s as plain text",
    (content) => {
      showCustom(content);
      expect(hrefs()).toEqual([]);
    },
  );

  it("shortens a long link but keeps its address whole", () => {
    const href = "https://forms.example.com/" + "a".repeat(100);
    showCustom(href);
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", href);
    expect(link.textContent).toMatch(/^https:\/\/forms\.example\.com\/a+…$/);
    expect(link.textContent!.length).toBeLessThan(60);
  });

  it("keeps hyphens and no clickable link for dishonest links", () => {
    showCustom("https://my-site.com/a-b https://google.com@evil.example/login");
    expect(hrefs()[0]).toBe("https://my-site.com/a-b");
    expect(hrefs().length).toBe(1);
  });
});
