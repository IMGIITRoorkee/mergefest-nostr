import { useEffect, useState } from "react";
import { finalizeEvent, verifyEvent, type Event } from "nostr-tools";
import { encrypt, decrypt } from "nostr-tools/nip49";
import { bytesToHex } from "nostr-tools/utils";
import { nowSeconds } from "../lib/clock";
import { loadSecretKey, publicKeyOf } from "../lib/keys";
import {
  Group,
  Identity,
  nullifierOf,
  prove,
  resultsCode,
  verifyProof,
  type Proof,
} from "../lib/feedback";

type Summary = { id: string; question: string; closed: boolean };
type Reply = { answer: string | null; proof: Proof; moderation: Event | null };
type Box = { event: Event; roster: Event[]; closed: boolean; answers: Reply[] };
const base = "/api/feedback";
async function request(path: string, data?: unknown) {
  const response = await fetch(base + path, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    ...(data
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        }
      : {}),
  });
  if (response.status !== 200)
    throw Error(
      response.status === 409
        ? "Already submitted, closed or roster changed. Reload to check."
        : "Request refused or verifier unavailable.",
    );
  return response.json();
}
function check(ok: unknown) {
  if (!ok) throw Error("Verification failed. Do not use this box.");
}
async function groupOf(rows: Event[]) {
  check(rows.length > 0 && rows.length <= 65536);
  const members: bigint[] = [];
  for (const e of rows) {
    check(e.kind === 28701 && verifyEvent(e));
    members.push(BigInt(JSON.parse(e.content).commitment));
    // Let the browser paint and process input during a large roster audit.
    if (members.length % 64 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  check(
    new Set(rows.map((e) => e.pubkey)).size === rows.length &&
      new Set(members).size === members.length,
  );
  return new Group(members);
}
async function digest(text: string) {
  return BigInt(
    "0x" +
      bytesToHex(
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
      ),
  );
}
export async function audit(box: Box) {
  const { event, roster, answers } = box;
  check(event.kind === 28702 && verifyEvent(event));
  const data = JSON.parse(event.content);
  const group = await groupOf(roster);
  check(
    group.root.toString() === data.root &&
      JSON.stringify(data.ids) === JSON.stringify(roster.map((e) => e.id)),
  );
  check(
    answers.length === 0 || (box.closed && answers.length >= 5 && answers.length <= roster.length),
  );
  const spent = new Set<bigint>();
  for (const { proof, answer, moderation } of answers) {
    const n = BigInt(proof.nullifier);
    check(
      !spent.has(n) &&
        proof.scope === BigInt("0x" + event.id).toString() &&
        proof.merkleTreeDepth === 16 &&
        proof.merkleTreeRoot === data.root &&
        (await verifyProof(proof)),
    );
    spent.add(n);
    if (answer !== null) check((await digest(answer)).toString() === proof.message);
    else {
      check(moderation && moderation.kind === 28703 && verifyEvent(moderation));
      const action = JSON.parse(moderation!.content);
      check(action.box === event.id && action.nullifier === proof.nullifier);
    }
  }
  return group;
}
function download(name: string, text: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text]));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
/** What a closed box says about the answer sent with `identity`. Nothing leaves the browser. */
function findAnswer(box: Box, group: Group, identity: Identity) {
  if (group.indexOf(identity.commitment) < 0)
    return "This backup wasn't enrolled when this box opened. If you replaced it since, use the older one.";
  const nullifier = nullifierOf(identity, box.event.id);
  const mine = box.answers.find(({ proof }) => proof.nullifier === nullifier);
  if (!mine) return "Couldn't find an answer linked to this backup. This page can't tell why.";
  if (mine.answer === null) return "Your answer is counted, but a moderator hid its text.";
  return "Your answer is counted.";
}
export default function Feedback() {
  const key = loadSecretKey();
  const pub = key ? publicKeyOf(key) : "";
  const storage = "feedback:" + pub;
  const [boxes, setBoxes] = useState<Summary[]>([]);
  const [selected, setSelected] = useState<{ box: Box; group: Group; code: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("Loading boxes...");
  const [password, setPassword] = useState("");
  const [roster, setRoster] = useState<Event[]>([]);
  const [question, setQuestion] = useState("");
  const [closes, setCloses] = useState("");
  const [trusted, setTrusted] = useState("");
  useEffect(() => {
    let active = true;
    request("")
      .then((list) => {
        if (active) {
          setBoxes(list);
          setNotice("Select a box to verify its signed question and roster.");
        }
      })
      .catch(() => {
        if (active) setNotice("Could not load feedback boxes.");
      });
    return () => {
      active = false;
    };
  }, []);
  async function run(action: () => Promise<string>) {
    setBusy(true);
    setNotice("Working…");
    try {
      setNotice(await action());
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Could not complete request.");
    } finally {
      setBusy(false);
    }
  }
  function sign(kind: number, data: unknown) {
    if (!key) throw Error("Sign in first.");
    return finalizeEvent(
      { kind, tags: [], created_at: nowSeconds(), content: JSON.stringify(data) },
      key,
    );
  }
  async function enroll() {
    if (password.length < 12) throw Error("Use at least 12 characters.");
    const rows: Event[] = await request("/roster");
    const previous = rows.find((e) => e.pubkey === pub)?.id;
    if (
      previous &&
      !confirm(
        "Replace your identity for future boxes only? Keep your old backup for existing boxes.",
      )
    )
      return "Cancelled";
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const backup = encrypt(secret, password);
    await request(
      "/register",
      sign(28701, {
        commitment: new Identity(secret).commitment.toString(),
        previous: previous ?? null,
      }),
    );
    download("feedback-backup.txt", backup);
    localStorage.setItem(storage, backup);
    return "Enrolled for future boxes. Keep your encrypted backup and password.";
  }
  async function open() {
    const group = await groupOf(roster);
    await request(
      "/open",
      sign(28702, {
        question,
        closes: Math.floor(Date.parse(closes) / 1000),
        root: group.root.toString(),
        ids: roster.map((r) => r.id),
      }),
    );
    return "Box opened. Reload to see it.";
  }
  async function select(id: string) {
    setSelected(null);
    setTrusted("");
    const box: Box = await request("/boxes/" + encodeURIComponent(id));
    check(box.event.id === id);
    const group = await audit(box);
    const code = await resultsCode(
      id,
      box.answers.map((reply) => reply.proof),
    );
    setSelected({ box, group, code });
    return "Signatures and proofs checked. Confirm the organiser's key independently.";
  }
  function unlock() {
    const backup = localStorage.getItem(storage);
    if (!backup) throw Error("Restore your feedback backup first.");
    try {
      return new Identity(decrypt(backup, password));
    } catch {
      throw Error("Could not open your backup. Check the backup password.");
    }
  }
  async function submit(box: Box, answer: string) {
    const identity = unlock();
    if (selected?.box !== box) throw Error("Select this box again.");
    const group = selected.group;
    if (group.indexOf(identity.commitment) < 0)
      throw Error("Restore the identity enrolled when this box opened.");
    const proof = await prove(identity, group, await digest(answer), BigInt("0x" + box.event.id));
    await request("/answer", { answer, proof, box: box.event.id });
    localStorage.removeItem(storage + box.event.id);
    return "Answer accepted.";
  }
  return (
    <main className="app feedback">
      <a href="/">Back to Chaupal</a>
      <h1>Feedback boxes</h1>
      <p role="status">{notice}</p>
      <p>
        Your name is hidden, but what you write could identify you. Without Tor the server can see
        your IP and match timing. Use Tor Browser for more privacy. The relay sees the text
        immediately. Fewer than five answers are discarded at closing.
      </p>
      <fieldset disabled={busy}>
        <legend>Feedback identity</legend>
        <label>
          Backup password{" "}
          <input
            type="password"
            autoComplete="off"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <p>
          Enrollment is signed and public. Enroll well before answering. Save your encrypted backup.
          A replacement only works for future boxes.
        </p>
        {key && <button onClick={() => run(enroll)}>Enroll or replace and download backup</button>}
        <label>
          Restore encrypted backup{" "}
          <input
            type="file"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file)
                void run(async () => {
                  const text = (await file.text()).trim();
                  decrypt(text, password);
                  localStorage.setItem(storage, text);
                  return "Backup restored.";
                });
            }}
          />
        </label>
      </fieldset>
      {key && (
        <details>
          <summary>Open a box as a club, bhawan or department</summary>
          <p>
            Check every public key against independent membership records before signing. Relay
            admins cannot approve.
          </p>
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                const rows = await request("/roster");
                await groupOf(rows);
                setRoster(rows);
                download("roster.json", JSON.stringify(rows, null, 2));
                return "Review the downloaded roster.";
              })
            }
          >
            Download roster for review
          </button>
          <input
            aria-label="Question"
            placeholder="Question"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
          />
          <label>
            Closes{" "}
            <input
              type="datetime-local"
              value={closes}
              onChange={(e) => setCloses(e.target.value)}
            />
          </label>
          <button
            disabled={busy || !roster.length || !question || !closes}
            onClick={() => run(open)}
          >
            Approve {roster.length} members and open
          </button>
        </details>
      )}
      {boxes.map((item) => (
        <button
          type="button"
          key={item.id}
          disabled={busy}
          onClick={() => run(() => select(item.id))}
        >
          {item.closed ? "View results" : "Open box"} - {item.question}
        </button>
      ))}
      {selected && !selected.box.closed && (
        <>
          <p>
            Paste the organiser’s public key from an independent source to enable answering. Drafts
            stay on this device until accepted.
          </p>
          <input
            aria-label="Trusted organiser key"
            value={trusted}
            onChange={(e) => setTrusted(e.target.value.trim())}
          />
        </>
      )}
      {selected &&
        (() => {
          const { box, group, code } = selected;
          const { question, closes } = JSON.parse(box.event.content);
          const id = box.event.id;
          return (
            <section key={id}>
              <h2>{question}</h2>
              <p>
                {box.roster.length} enrolled · {new Date(closes * 1000).toLocaleString()}
              </p>
              <code style={{ overflowWrap: "anywhere" }}>{box.event.pubkey}</code>
              <button onClick={() => download("box.json", JSON.stringify(box, null, 2))}>
                Download signed snapshot and proofs
              </button>
              {box.closed ? (
                <>
                  <p>
                    {box.answers.length
                      ? box.answers.length + " verified answers"
                      : "Fewer than five answers, so none were kept"}
                  </p>
                  {box.answers.length > 0 && (
                    <>
                      <button
                        disabled={busy}
                        onClick={() => run(async () => findAnswer(box, group, unlock()))}
                      >
                        Check that my answer was counted
                      </button>
                      <p>
                        This uses your feedback backup and the backup password above. Nothing is
                        sent.
                      </p>
                    </>
                  )}
                  <p>
                    Results code: <code>{code}</code> Anyone who opens this box should see the same
                    code. If yours is different, the relay showed you different results.
                  </p>
                  {box.answers.map(({ answer, proof, moderation }) => (
                    <article key={proof.nullifier}>
                      <p>{answer ?? "Hidden: " + JSON.parse(moderation!.content).reason}</p>
                      {key && answer && (
                        <button
                          disabled={busy}
                          onClick={() =>
                            run(async () => {
                              const reason = prompt("Moderation reason");
                              if (!reason) return "Cancelled";
                              await request(
                                "/hide",
                                sign(28703, { reason, box: id, nullifier: proof.nullifier }),
                              );
                              return "Hidden. Reload to update.";
                            })
                          }
                        >
                          Hide as admin
                        </button>
                      )}
                    </article>
                  ))}
                </>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const answer = String(new FormData(e.currentTarget).get("answer"));
                    void run(() => submit(box, answer));
                  }}
                >
                  <textarea
                    name="answer"
                    aria-label="Anonymous answer"
                    required
                    maxLength={2000}
                    defaultValue={localStorage.getItem(storage + id) ?? ""}
                    onChange={(e) => localStorage.setItem(storage + id, e.target.value)}
                  />
                  <button disabled={busy || trusted !== box.event.pubkey}>Send anonymously</button>
                </form>
              )}
            </section>
          );
        })()}
    </main>
  );
}
