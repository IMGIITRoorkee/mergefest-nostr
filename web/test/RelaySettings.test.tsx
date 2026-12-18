import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RelaySettings } from "../src/components/RelaySettings";

const OUR = "ws://localhost:8000/";

describe("RelaySettings", () => {
  it("adds, changes and removes relays, but never our relay", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(async () => {});
    render(
      <RelaySettings
        relays={[{ url: OUR, read: true, write: true }]}
        ourUrl="ws://localhost:8000"
        onSave={onSave}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Campus relay, always read and write")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Remove ${OUR}` })).not.toBeInTheDocument();

    const box = screen.getByLabelText("Relay address");
    await user.type(box, "localhost:8001{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("starts with wss://");
    await user.clear(box);
    await user.type(box, "ws://relay.example.com{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("Browsers block ws:// relays");

    await user.clear(box);
    await user.type(box, "WS://localhost:8001{Enter}");
    await user.type(box, "ws://localhost:8002{Enter}");
    await user.type(box, "ws://localhost:8000{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("already in your list");

    // Relay 8001 becomes write only, and 8002 goes.
    await user.click(screen.getAllByRole("checkbox", { name: "read" })[0]);
    // Can't untick both.
    await user.click(screen.getAllByRole("checkbox", { name: "write" })[0]);
    await user.click(screen.getByRole("button", { name: "Remove ws://localhost:8002/" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).toHaveBeenCalledWith([
      { url: OUR, read: true, write: true },
      { url: "ws://localhost:8001/", read: false, write: true },
    ]);
    expect(await screen.findByRole("status")).toHaveTextContent("Saved");
  });

  it("shows why saving failed", async () => {
    const user = userEvent.setup();
    render(
      <RelaySettings
        relays={[]}
        ourUrl={OUR}
        onSave={async () => {
          throw new Error("No relay took the post.");
        }}
        onClose={() => {}}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No relay took the post.");
  });

  it("lists other relays you allowed, and lets you stop using them", async () => {
    const user = userEvent.setup();
    const onForget = vi.fn();
    render(
      <RelaySettings
        relays={[]}
        ourUrl={OUR}
        allowed={["wss://tracker.example/"]}
        onForget={onForget}
        onSave={async () => {}}
        onClose={() => {}}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Stop using wss://tracker.example/" }));
    expect(onForget).toHaveBeenCalledWith("wss://tracker.example/");
  });
});
