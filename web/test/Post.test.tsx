import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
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
