import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { Post } from "../src/components/Post";
import { PrintNotice } from "../src/components/PrintNotice";
import { formatFullTime } from "../src/lib/posts";
import { saveRoles } from "../src/lib/savedMembers";
import { sampleText, signedPost } from "./noticeText";

describe("Print", () => {
  it("opens a sheet with the notice, signer, QR code and short code", async () => {
    const post = signedPost("गणित की मध्य सत्र परीक्षा सोमवार को होगी।");
    saveRoles(new Map([[post.pubkey, "department" as const]]));
    render(
      <Post
        event={post}
        handle="maths"
        profile={{ name: "Department of Mathematics", createdAt: 1 }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Print" }));
    const sheet = screen.getByRole("dialog", { name: "Print this notice" });
    const code = `${post.id.slice(0, 4)} ${post.id.slice(4, 8)}`;
    expect(
      await screen.findByRole("img", { name: `QR code to check this notice, code ${code}` }),
    ).toBeInTheDocument();
    expect(sheet).toHaveTextContent("@maths · Department");
    expect(sheet).toHaveTextContent("even with no internet");
    expect(screen.queryByText(/too long to check offline/)).not.toBeInTheDocument();

    const print = vi.spyOn(window, "print").mockImplementation(() => {});
    fireEvent.click(within(sheet).getByRole("button", { name: "Print" }));
    expect(print).toHaveBeenCalled();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each([
    ["Expires", 3600],
    ["Expired", -60],
  ])("prints that a notice %s on a date", (word, fromNow) => {
    const at = Math.floor(Date.now() / 1000) + fromNow;
    const post = signedPost("Mess closed tonight", [["expiration", String(at)]]);
    render(<PrintNotice event={post} onClose={() => {}} />);
    expect(screen.getByRole("dialog")).toHaveTextContent(`${word} on ${formatFullTime(at)}`);
  });

  it("warns before printing a notice too long to check offline", async () => {
    render(<Post event={signedPost(sampleText("en", 1500))} />);
    fireEvent.click(screen.getByRole("button", { name: "Print" }));
    expect(await screen.findByText(/too long to check offline/)).toBeInTheDocument();
    expect(screen.getByRole("dialog")).not.toHaveTextContent("even with no internet");
  });
});

describe("QrCode", () => {
  it("draws an SVG that scans back to the link", async () => {
    const { QrCode } = await import("../src/components/QrCode");
    const jsQR = (await import("jsqr")).default;
    const url = "https://chaupal.example/#v1.AQEAAWlD2wBB1UgyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    render(<QrCode text={url} label="code" />);
    const svg = screen.getByRole("img", { name: "code" });
    const size = Number(svg.getAttribute("viewBox")!.split(" ")[2]);
    const d = svg.querySelector("path")!.getAttribute("d")!;

    // Paint each "M x y h run v1 h-run z" rectangle onto a white image, 4 px per module.
    const scale = 4;
    const width = size * scale;
    const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
    for (const [, x, y, run] of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
      for (let py = +y * scale; py < (+y + 1) * scale; py++) {
        for (let px = +x * scale; px < (+x + +run) * scale; px++) {
          pixels.set([0, 0, 0, 255], (py * width + px) * 4);
        }
      }
    }
    expect(jsQR(pixels, width, width)?.data).toBe(url);
  });
});
