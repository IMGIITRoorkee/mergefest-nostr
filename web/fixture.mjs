import process from "node:process";
import { Identity } from "@semaphore-protocol/identity";
import { Group } from "@semaphore-protocol/group";
import { generateProof } from "@semaphore-protocol/proof";
import { createHash } from "node:crypto";
const ids = Array.from({ length: 6 }, (_, i) => new Identity("test-" + i));
const members = ids.map((i) => i.commitment.toString());
const group = new Group(ids.slice(0, 5).map((i) => i.commitment));
const [box, count] = process.argv.slice(2);
const proofs = [];
for (let i = 0; i < Number(count); i++) {
  const message = BigInt(
    "0x" +
      createHash("sha256")
        .update("answer " + i)
        .digest("hex"),
  );
  proofs.push(
    await generateProof(ids[i], group, message, BigInt("0x" + box), 16, {
      wasm: "public/proofs/16.wasm",
      zkey: "public/proofs/16.zkey",
    }),
  );
}
process.stdout.write(JSON.stringify({ members, root: group.root.toString(), proofs }), () =>
  process.exit(0),
);
