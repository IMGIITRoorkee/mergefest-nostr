import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { generateProof } from "@semaphore-protocol/proof";
import { Group, Identity, nullifierOf, verifyProof } from "../src/lib/feedback";

const files = { wasm: "public/proofs/16.wasm", zkey: "public/proofs/16.zkey" };

// Run `node proofs.mjs` for the files. CI always has them, so there it fails without them.
it.skipIf(!existsSync(files.zkey) && !process.env.CI)(
  "works out the same nullifier as a real proof",
  async () => {
    const people = [1, 2, 3].map((n) => new Identity("test-" + n));
    const group = new Group(people.map((person) => person.commitment));
    // The second id starts with zeros, which a number loses.
    for (const box of ["f3".repeat(32), "00".repeat(4) + "a7".repeat(28)]) {
      const proof = await generateProof(people[1], group, 5n, BigInt("0x" + box), 16, files);
      expect(await verifyProof(proof)).toBe(true);
      expect(nullifierOf(people[1], box)).toBe(proof.nullifier);
      expect(nullifierOf(people[0], box)).not.toBe(proof.nullifier);
    }
  },
  60_000,
);
