import { describe, expect, it } from "vitest";
import type { Event } from "nostr-tools";
import { cleanWord, createMutes, wordMatcher } from "../src/lib/mutes";

const ME = "1".repeat(64);
const RIYA = "2".repeat(64);
const KABIR = "3".repeat(64);

const has = (word: string, text: string) => wordMatcher([word])(text);

function event(pubkey: string, content: string, kind = 1, tags: string[][] = []): Event {
  return { id: "0".repeat(64), pubkey, created_at: 1000, kind, tags, content, sig: "" };
}

describe("matching muted words", () => {
  it.each([
    ["quiz", "The quiz is on Friday"],
    ["quiz", "quiz"],
    ["quiz", "Come to the (quiz)!"],
    ["quiz", "#quiz tonight"],
    ["quiz", "Food\nQuiz\nMusic"],
    ["QUIZ", "a quiz"],
    ["quiz", "QUIZ TIME"],
    ["école", "L'ÉCOLE est finie"],
    ["mess food", "The MESS  food again"],
    ["c++", "Learn C++ today"],
    ["2026", "Fest 2026."],
    ["❤", "I ❤️ this"],
  ])("finds %j in %j", (word, text) => expect(has(word, text)).toBe(true));

  it.each([
    ["quiz", "quizzes all week"],
    ["quiz", "a megaquiz"],
    ["quiz", "quiz2 and quiz_night"],
    ["caf", "the café"],
    ["mess food", "mess or food"],
    ["a.c", "abc"],
    ["202", "Fest 2026"],
  ])("doesn't find %j in %j", (word, text) => expect(has(word, text)).toBe(false));

  it.each([
    ["परीक्षा", "कल परीक्षा है"],
    ["परीक्षा", "परीक्षा।"],
    ["परीक्षा", "#परीक्षा, सोमवार"],
    ["हिंदी", "“हिंदी” दिवस"],
    ["मेस का खाना", "आज मेस का खाना अच्छा था"],
    // The same letter typed as one character or two.
    ["क\u093cलम", "मेरी \u0958लम"],
    // With and without an invisible joiner.
    ["क्\u200dया", "क्या हुआ"],
    ["क्या", "क्\u200cया हुआ"],
  ])("finds Hindi %j in %j", (word, text) => expect(has(word, text)).toBe(true));

  it.each([
    // A vowel sign or virama carries on the word, though it isn't a letter.
    ["राम", "रामू आया"],
    ["कर", "काम करना है"],
    ["कर", "करो"],
    ["कल", "आजकल"],
    ["परीक्षा", "परीक्षाएँ"],
    ["क", "क्या"],
    ["क", "की"],
  ])("doesn't find Hindi %j in %j", (word, text) => expect(has(word, text)).toBe(false));

  it("matches nothing without a word", () => {
    expect(wordMatcher([])("anything")).toBe(false);
    expect(wordMatcher(["", "  "])("anything at all")).toBe(false);
  });

  it("saves words in lowercase with single spaces", () => {
    expect(cleanWord("  Mess   FOOD ")).toBe("mess food");
  });
});

describe("what a mute list hides", () => {
  const mutes = createMutes([RIYA], ["quiz"], ME);

  it("hides muted people and words", () => {
    expect(mutes.hides(event(RIYA, "Hello"))).toBe(true);
    expect(mutes.hides(event(KABIR, "Quiz at 6"))).toBe(true);
    expect(mutes.hides(event(KABIR, "Hello"))).toBe(false);
  });

  it("looks in titles and poll options, but not in tags you can't see", () => {
    expect(mutes.hides(event(KABIR, "Rules", 30023, [["title", "Quiz rules"]]))).toBe(true);
    expect(mutes.hides(event(KABIR, "Which one?", 1068, [["option", "a", "Quiz"]]))).toBe(true);
    expect(mutes.hides(event(KABIR, "Rules", 30023, [["d", "quiz"]]))).toBe(false);
  });

  it("never hides your own posts", () => {
    const all = createMutes([ME], ["quiz"], ME);
    expect(all.hides(event(ME, "My quiz"))).toBe(false);
  });
});
