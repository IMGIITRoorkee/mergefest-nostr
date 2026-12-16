import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ConnectionStatus } from "../src/components/ConnectionStatus";

describe("ConnectionStatus", () => {
  it.each([
    ["connected", "Connected to the relay"],
    ["connecting", "Connecting to the relay…"],
    ["disconnected", "Disconnected from the relay"],
  ] as const)("says in words that it's %s", (status, words) => {
    render(<ConnectionStatus status={status} />);
    const dot = screen.getByRole("img", { name: words });
    expect(dot).toHaveAttribute("title", words);
    expect(dot).toHaveClass(status);
  });

  it("announces losing the connection and getting it back, but not the retries", async () => {
    const { rerender } = render(<ConnectionStatus status="connecting" />);
    const announcer = screen.getByRole("status");
    expect(announcer).toBeEmptyDOMElement();
    rerender(<ConnectionStatus status="connected" />);
    expect(announcer).toHaveTextContent("Connected to the relay");
    rerender(<ConnectionStatus status="disconnected" />);
    expect(announcer).toHaveTextContent("Disconnected from the relay");

    // Any change to the text here would be read out.
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(announcer, { childList: true, characterData: true, subtree: true });
    for (let retry = 0; retry < 3; retry++) {
      rerender(<ConnectionStatus status="connecting" />);
      rerender(<ConnectionStatus status="disconnected" />);
    }
    changes.push(...observer.takeRecords());
    expect(changes).toHaveLength(0);

    rerender(<ConnectionStatus status="connected" />);
    expect(announcer).toHaveTextContent("Connected to the relay");
    observer.disconnect();
  });
});
