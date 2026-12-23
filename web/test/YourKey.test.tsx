import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { YourKey } from "../src/components/YourKey";
import { Join } from "../src/components/Join";
import {
  decryptSecretKey,
  encodePublicKey,
  encodeSecretKey,
  encryptSecretKey,
  newSecretKey,
  publicKeyOf,
} from "../src/lib/keys";

function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("YourKey", () => {
  it("shows the public key with a Copy button and keeps the secret key out of the DOM until confirmed", () => {
    const secretKey = newSecretKey();
    const pubkey = publicKeyOf(secretKey);
    const npub = encodePublicKey(pubkey);
    const nsec = encodeSecretKey(secretKey);
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    try {
      const { container } = render(
        <YourKey secretKey={secretKey} pubkey={pubkey} onClose={() => {}} />,
      );

      expect(screen.getByText(npub)).toBeInTheDocument();
      expect(container.innerHTML).not.toContain(nsec);
      expect(container.innerHTML).not.toContain("nsec1");

      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      expect(writeText).toHaveBeenCalledWith(npub);

      fireEvent.click(screen.getByRole("button", { name: "Show raw secret key" }));
      expect(container.innerHTML).not.toContain(nsec);

      fireEvent.click(screen.getByRole("button", { name: "I understand, show my secret key" }));
      expect(screen.getByText(nsec)).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Hide secret key" }));
      expect(container.innerHTML).not.toContain(nsec);
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as { clipboard?: Clipboard }).clipboard;
      }
    }
  });

  it("refuses short passwords before downloading a backup", () => {
    const secretKey = newSecretKey();
    const pubkey = publicKeyOf(secretKey);
    const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    const createObjectURL = vi.fn();

    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
      writable: true,
    });

    try {
      render(<YourKey secretKey={secretKey} pubkey={pubkey} onClose={() => {}} />);

      expect(
        screen.getByText(/short passwords can be guessed if someone finds the file/i),
      ).toBeInTheDocument();

      for (const shortPassword of ["1", "123456789", "          "]) {
        fireEvent.change(screen.getByLabelText("Password"), { target: { value: shortPassword } });
        fireEvent.change(screen.getByLabelText("Confirm password"), {
          target: { value: shortPassword },
        });
        fireEvent.click(screen.getByRole("button", { name: "Download encrypted backup" }));

        expect(
          screen.getByText("Use at least 10 characters (a few words as a passphrase works well)."),
        ).toBeInTheDocument();
      }
      expect(createObjectURL).not.toHaveBeenCalled();
    } finally {
      if (originalCreateObjectURL) {
        Object.defineProperty(URL, "createObjectURL", originalCreateObjectURL);
      } else {
        delete (URL as { createObjectURL?: unknown }).createObjectURL;
      }
    }
  });

  it("refuses mismatched passwords and downloads a valid encrypted backup when they match", async () => {
    const secretKey = newSecretKey();
    const pubkey = publicKeyOf(secretKey);
    let savedBlob: Blob | null = null;

    const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
    const createObjectURL = vi.fn((blob: Blob) => {
      savedBlob = blob;
      return "blob:backup-test";
    });
    const revokeObjectURL = vi.fn();

    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    try {
      render(<YourKey secretKey={secretKey} pubkey={pubkey} onClose={() => {}} />);

      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "campus-pass-one" } });
      fireEvent.change(screen.getByLabelText("Confirm password"), {
        target: { value: "campus-pass-two" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Download encrypted backup" }));

      expect(screen.getByText("Those passwords don't match.")).toBeInTheDocument();
      expect(createObjectURL).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText("Confirm password"), {
        target: { value: "campus-pass-one" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Download encrypted backup" }));

      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(savedBlob).not.toBeNull();
      const encrypted = (await readBlobText(savedBlob!)).trim();
      expect(encrypted.startsWith("ncryptsec1")).toBe(true);
      expect(decryptSecretKey(encrypted, "campus-pass-one")).toEqual(secretKey);
      expect(screen.getByText(/Encrypted backup downloaded/i)).toBeInTheDocument();
    } finally {
      if (originalCreateObjectURL) {
        Object.defineProperty(URL, "createObjectURL", originalCreateObjectURL);
      } else {
        delete (URL as { createObjectURL?: unknown }).createObjectURL;
      }
      if (originalRevokeObjectURL) {
        Object.defineProperty(URL, "revokeObjectURL", originalRevokeObjectURL);
      } else {
        delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
      }
    }
  }, 20000);
});

describe("Join restore from backup", () => {
  it("restores from pasted backup text and rejects a wrong password clearly", () => {
    const secretKey = newSecretKey();
    const encrypted = encryptSecretKey(secretKey, "my-strong-pass", 12);
    const onReady = vi.fn();

    render(<Join relay={null} onReady={onReady} />);
    fireEvent.click(screen.getByRole("button", { name: "Restore from backup" }));

    fireEvent.change(screen.getByLabelText("Or paste encrypted backup"), {
      target: { value: encrypted },
    });
    fireEvent.change(screen.getByLabelText("Backup password"), {
      target: { value: "wrong-pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    expect(screen.getByText("Wrong password. Check it and try again.")).toBeInTheDocument();
    expect(onReady).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Backup password"), {
      target: { value: "my-strong-pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ kind: "stored" }), secretKey);
  });

  it("loads an uploaded backup file and restores it", async () => {
    const secretKey = newSecretKey();
    const encrypted = encryptSecretKey(secretKey, "file-passphrase", 12);
    const onReady = vi.fn();
    const file = new File([encrypted], "chaupal-backup.txt", { type: "text/plain" });

    render(<Join relay={null} onReady={onReady} />);
    fireEvent.click(screen.getByRole("button", { name: "Restore from backup" }));

    fireEvent.change(screen.getByLabelText("Backup file"), {
      target: { files: [file] },
    });
    expect(await screen.findByText("Loaded: chaupal-backup.txt")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Backup password"), {
      target: { value: "file-passphrase" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ kind: "stored" }), secretKey);
  });
});
