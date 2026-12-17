import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Event } from "nostr-tools";
import { Post } from "../src/components/Post";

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

  it("shows a short key and no tick for someone who isn't a member", () => {
    render(<Post event={event} />);
    expect(screen.queryByLabelText("verified")).not.toBeInTheDocument();
    expect(screen.getAllByText(/^npub1/)).not.toHaveLength(0);
  });

  it("shows HTML in a post as plain text", () => {
    render(<Post event={{ ...event, content: "<b>bold</b>" }} />);
    expect(screen.getByText("<b>bold</b>")).toBeInTheDocument();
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
});
