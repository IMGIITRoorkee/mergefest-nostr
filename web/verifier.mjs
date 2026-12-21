import { createInterface } from "node:readline";
import process from "node:process";
import { Group } from "@semaphore-protocol/group";
import { verifyProof } from "@semaphore-protocol/proof";
for await (const line of createInterface({ input: process.stdin })) {
  try {
    const { members, proof } = JSON.parse(line);
    const result = members
      ? new Group(members.map(BigInt)).root.toString()
      : await verifyProof(proof);
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch {
    process.stdout.write("false\n");
  }
}
