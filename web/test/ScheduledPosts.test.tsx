import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ScheduledPosts } from "../src/components/ScheduledPosts";
import type { ScheduledPost } from "../src/lib/scheduled";
import { cancelScheduled, getScheduled } from "../src/lib/scheduled";

vi.mock("../src/lib/scheduled", () => ({ getScheduled: vi.fn(), cancelScheduled: vi.fn() }));
const mockedGet = vi.mocked(getScheduled);
const mockedCancel = vi.mocked(cancelScheduled);
const item = (id: string, publish_at: number, content = id): ScheduledPost => ({
  id,
  publish_at,
  scheduled_at: 1,
  event: {
    id,
    pubkey: "a".repeat(64),
    created_at: publish_at,
    kind: 1,
    tags: [],
    content,
    sig: "b".repeat(128),
  },
});
const props = () => ({ secretKey: new Uint8Array(32), onEdit: vi.fn(), refreshVersion: 0 });

describe("ScheduledPosts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists waiting posts soonest first, with a count", async () => {
    mockedGet.mockResolvedValue({
      scheduled: [item("later", 2_000_000_100), item("sooner", 2_000_000_000)],
    });
    render(<ScheduledPosts {...props()} />);
    await screen.findByText("later");
    const cards = screen.getAllByRole("listitem");
    expect(cards[0]).toHaveTextContent("sooner");
    expect(cards[1]).toHaveTextContent("later");
    expect(screen.getByRole("heading", { name: /Scheduled posts 2/ })).toBeInTheDocument();
  });

  it("edits a waiting post", async () => {
    const waiting = item("to edit", 2_000_000_000);
    mockedGet.mockResolvedValue({ scheduled: [waiting] });
    const onEdit = vi.fn();
    render(<ScheduledPosts {...props()} onEdit={onEdit} />);
    await screen.findByText("to edit");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(onEdit).toHaveBeenCalledWith(waiting);
  });

  it("drops a post from the list once it is cancelled", async () => {
    mockedGet
      .mockResolvedValueOnce({ scheduled: [item("to cancel", 2_000_000_000)] })
      .mockResolvedValueOnce({ scheduled: [] });
    mockedCancel.mockResolvedValue({ status: "cancelled" });
    render(<ScheduledPosts {...props()} />);
    await screen.findByText("to cancel");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(mockedCancel).toHaveBeenCalledWith("to cancel", expect.any(Uint8Array)),
    );
    expect(await screen.findByText("Nothing scheduled yet")).toBeInTheDocument();
  });

  it("says so when a cancel comes too late, and shows what is still waiting", async () => {
    mockedGet
      .mockResolvedValueOnce({ scheduled: [item("already out", 2_000_000_000)] })
      .mockResolvedValueOnce({ scheduled: [] });
    mockedCancel.mockRejectedValue(new Error("this post has already been published"));
    render(<ScheduledPosts {...props()} />);
    await screen.findByText("already out");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "this post has already been published",
    );
    await waitFor(() => expect(screen.queryByText("already out")).not.toBeInTheDocument());
  });

  it("reloads immediately when the composer saves a scheduled post", async () => {
    mockedGet
      .mockResolvedValueOnce({ scheduled: [] })
      .mockResolvedValueOnce({ scheduled: [item("just scheduled", 2_000_000_000)] });
    const initial = props();
    const { rerender } = render(<ScheduledPosts {...initial} />);
    await screen.findByText("Nothing scheduled yet");

    rerender(<ScheduledPosts {...initial} refreshVersion={1} />);

    expect(await screen.findByText("just scheduled")).toBeInTheDocument();
    expect(mockedGet).toHaveBeenCalledTimes(2);
  });
});
