import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
const provingFileSha256 = "948763c7315a337b7722c0344a28af4be66fbbc618474d6dbe9036e799d1a3b5";
await mkdir("public/proofs", { recursive: true });
for (const [ext, hash] of Object.entries({
  wasm: "06df31461d17db86897fc234f0e6e5f5e2f6add1b8c821b5c6ae75030b3e0d7c",
  zkey: provingFileSha256,
})) {
  const data = await (
    await globalThis.fetch("https://snark-artifacts.pse.dev/semaphore/4.13.0/semaphore-16." + ext)
  ).arrayBuffer();
  if (createHash("sha256").update(new Uint8Array(data)).digest("hex") !== hash)
    throw Error("Unexpected proving file");
  await writeFile("public/proofs/16." + ext, new Uint8Array(data));
}
