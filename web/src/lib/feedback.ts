import { Group } from "@semaphore-protocol/group";
import { Identity } from "@semaphore-protocol/identity";
import { generateProof, verifyProof } from "@semaphore-protocol/proof";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { poseidon2 } from "poseidon-lite/poseidon2";
export { Group, Identity, verifyProof };
export type Proof = Awaited<ReturnType<typeof generateProof>>;
export const artifacts = { wasm: "/proofs/16.wasm?v=4.13.0", zkey: "/proofs/16.zkey?v=4.13.0" };
export async function prove(identity: Identity, group: Group, message: bigint, scope: bigint) {
  return generateProof(identity, group, message, scope, 16, await prepare());
}
/**
 * The nullifier that `identity` leaves in `box`, without making a proof. It has to match
 * what the Semaphore circuit computes, which feedback-proof.test.ts checks.
 */
export function nullifierOf(identity: Identity, box: string) {
  const scope = BigInt("0x" + bytesToHex(keccak_256(hexToBytes(box)))) >> 8n;
  return poseidon2([scope, identity.secretScalar]).toString();
}
/**
 * A code for two people to compare, the same only if the relay sent both the same results.
 * It uses the digest of each answer, which stays when an admin hides the text. At 128 bits,
 * a relay can't search for two different results with one code.
 */
export async function resultsCode(box: string, proofs: Pick<Proof, "nullifier" | "message">[]) {
  const rows = proofs.map((proof) => `${proof.nullifier}:${proof.message}`).sort();
  const text = new TextEncoder().encode([box, ...rows].join("\n"));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", text));
  return bytesToHex(hash).slice(0, 32).match(/.{4}/g)!.join(" ");
}
export async function benchmark() {
  const id = new Identity();
  const start = performance.now();
  const group = new Group([
    id.commitment,
    ...Array.from({ length: 16383 }, (_, i) => BigInt(i + 1)),
  ]);
  const ready = performance.now();
  const proof = await prove(id, group, 1n, 2n);
  const end = performance.now();
  if (!(await verifyProof(proof))) throw Error("Invalid benchmark proof");
  const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  return JSON.stringify(
    {
      members: 16384,
      treeMs: Math.round(ready - start),
      proofIncludingFetchMs: Math.round(end - ready),
      proofTransferBytes: resources
        .filter((r) => r.name.includes("/proofs/"))
        .reduce((s, r) => s + r.transferSize, 0),
      files: resources
        .filter((r) => r.name.includes("/proofs/"))
        .map((r) => [r.name.split("/").pop(), r.transferSize, r.decodedBodySize]),
      scriptTransferBytes: resources
        .filter((r) => r.name.includes(".js"))
        .reduce((s, r) => s + r.transferSize, 0),
    },
    null,
    2,
  );
}

let cached: Promise<typeof artifacts> | undefined;
export function prepare() {
  async function load(url: string) {
    const response = await fetch(url, {
      cache: "force-cache",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw Error("Missing proof files");
    return URL.createObjectURL(await response.blob());
  }
  return (cached ??= Promise.all([load(artifacts.wasm), load(artifacts.zkey)]).then(
    ([wasm, zkey]) => ({ wasm, zkey }),
  ));
}
