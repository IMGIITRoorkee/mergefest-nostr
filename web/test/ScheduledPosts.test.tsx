import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ScheduledPosts } from "../src/components/ScheduledPosts";
import type { ScheduledPost } from "../src/lib/scheduled";
import { cancelScheduled, getScheduled } from "../src/lib/scheduled";

vi.mock("../src/lib/scheduled", () => ({ getScheduled: vi.fn(), cancelScheduled: vi.fn() }));
const mockedGet = vi.mocked(getScheduled);
const mockedCancel = vi.mocked(cancelScheduled);
const item = (
  id: string,
  status: ScheduledPost["status"],
  updated_at: number,
  content = id,
): ScheduledPost => ({
  id,
  pubkey: "a".repeat(64),
  publish_at: 2_000_000_000,
  updated_at,
  created_at: 1,
  status,
  event: {
    id,
    pubkey: "a".repeat(64),
    created_at: 1,
    kind: 1,
    tags: [],
    content,
    sig: "b".repeat(128),
  },
});

describe("ScheduledPosts tabs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGet.mockResolvedValue({
      scheduled: [
        item("pending", "pending", 10),
        item("published", "published", 30),
        item("cancelled", "cancelled", 20),
      ],
    });
  });
  it("filters Upcoming and History, shows counts, and orders history by latest activity", async () => {
    render(<ScheduledPosts secretKey={new Uint8Array(32)} onEdit={vi.fn()} refreshVersion={0} />);
    await screen.findByText("pending");
    expect(screen.getByRole("tab", { name: /Upcoming 1/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("pending")).toBeInTheDocument();
    expect(screen.queryByText("published")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: /History 2/ }));
    const cards = screen.getAllByRole("listitem");
    expect(cards[0]).toHaveTextContent("published");
    expect(cards[1]).toHaveTextContent("cancelled");
    expect(screen.getByText("published", { selector: ".scheduled-content" })).toBeInTheDocument();
    expect(screen.getByText("cancelled", { selector: ".scheduled-content" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });
  it("moves a post into History after cancellation", async () => {
    mockedGet
      .mockResolvedValueOnce({ scheduled: [item("to cancel", "pending", 10)] })
      .mockResolvedValueOnce({ scheduled: [item("to cancel", "cancelled", 20)] });
    mockedCancel.mockResolvedValue({ status: "cancelled" });
    render(<ScheduledPosts secretKey={new Uint8Array(32)} onEdit={vi.fn()} refreshVersion={0} />);
    await screen.findByText("to cancel");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(mockedCancel).toHaveBeenCalledWith("to cancel", expect.any(Uint8Array)),
    );
    fireEvent.click(screen.getByRole("tab", { name: /History 1/ }));
    expect(
      await screen.findByText("cancelled", { selector: ".schedule-status" }),
    ).toBeInTheDocument();
  });

  it("reloads immediately when the composer saves a scheduled post", async () => {
    mockedGet
      .mockResolvedValueOnce({ scheduled: [] })
      .mockResolvedValueOnce({ scheduled: [item("just scheduled", "pending", 10)] });
    const props = {
      secretKey: new Uint8Array(32),
      onEdit: vi.fn(),
      refreshVersion: 0,
    };
    const { rerender } = render(<ScheduledPosts {...props} />);
    await screen.findByText("Nothing scheduled yet");

    rerender(<ScheduledPosts {...props} refreshVersion={1} />);

    expect(await screen.findByText("just scheduled")).toBeInTheDocument();
    expect(mockedGet).toHaveBeenCalledTimes(2);
  });
});
