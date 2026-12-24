import { finalizeEvent, generateSecretKey, type Event } from "nostr-tools";

export const secretKey = generateSecretKey();

export function signedPost(content: string, tags: string[][] = [], key = secretKey): Event {
  return finalizeEvent({ kind: 1, created_at: 1765000000, tags, content }, key);
}

/** Made-up but realistic text, the same every run, so compression can't cheat. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

const ENGLISH = (
  "the maths mid sem exam for first year is moved to lecture hall complex on monday at " +
  "ten am bring your id card and a pen students who missed the quiz can write to the " +
  "department office before friday club meeting tonight hostel mess timings change from " +
  "next week please see the schedule on the board results will be out soon"
).split(" ");
const HINDI = (
  "गणित विभाग की मध्य सत्र परीक्षा सोमवार सुबह दस बजे व्याख्यान कक्ष में होगी सभी छात्र " +
  "अपना पहचान पत्र साथ लाएं क्लब की बैठक आज शाम छह बजे भवन में होगी भोजनालय का समय " +
  "अगले सप्ताह से बदल जाएगा कृपया सूचना पट देखें परिणाम जल्द आएंगे"
).split(" ");

export function sampleText(language: "en" | "hi", length: number, seed = 7): string {
  const words = language === "en" ? ENGLISH : HINDI;
  const random = seeded(seed);
  let text = "";
  while (Array.from(text).length < length) {
    text += (text ? " " : "") + words[Math.floor(random() * words.length)];
  }
  return Array.from(text).slice(0, length).join("");
}
