import type { Event } from "nostr-tools";
import { nowSeconds as relayNowSeconds } from "./clock";

export const MAX_NAME_LENGTH = 50;
export const MAX_ABOUT_LENGTH = 300;
export const MAX_PICTURE_LENGTH = 500;

export type ProfileDraft = {
  name: string;
  about: string;
  picture: string;
};

export type ProfileErrors = {
  name?: string;
  about?: string;
  picture?: string;
};

const segmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** Count characters the way people see them (handles Hindi conjuncts and compound emoji). */
export function countGraphemes(text: string): number {
  if (!text) return 0;
  if (segmenter) {
    return Array.from(segmenter.segment(text)).length;
  }
  return Array.from(text).length;
}

/** True only for syntactically valid https:// URLs with a hostname. */
export function isValidHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function validateProfileDraft(draft: ProfileDraft): ProfileErrors {
  const errors: ProfileErrors = {};
  const name = draft.name.trim();
  const about = draft.about.trim();
  const picture = draft.picture.trim();

  if (countGraphemes(name) > MAX_NAME_LENGTH) {
    errors.name = `Name must be ${MAX_NAME_LENGTH} characters or fewer.`;
  }
  if (countGraphemes(about) > MAX_ABOUT_LENGTH) {
    errors.about = `About must be ${MAX_ABOUT_LENGTH} characters or fewer.`;
  }
  if (picture) {
    if (picture.length > MAX_PICTURE_LENGTH) {
      errors.picture = `Picture URL must be ${MAX_PICTURE_LENGTH} characters or fewer.`;
    } else if (!isValidHttpsUrl(picture)) {
      errors.picture = "Picture must be a valid https:// address.";
    }
  }
  return errors;
}

/** Read a kind 0 event's JSON object safely, preserving all unknown fields. */
export function parseRawProfile(event: Event): Record<string, unknown> | null {
  try {
    const data: unknown = JSON.parse(event.content);
    if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
    return data as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function draftFromRaw(raw: Record<string, unknown>): ProfileDraft {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return {
    name: text(raw.name),
    about: text(raw.about),
    picture: text(raw.picture),
  };
}

/** Merge edited fields into the existing raw kind 0 JSON without wiping unknown fields. */
export function buildProfileContent(raw: Record<string, unknown>, draft: ProfileDraft): string {
  const next: Record<string, unknown> = { ...raw };
  const name = draft.name.trim();
  const about = draft.about.trim();
  const picture = draft.picture.trim();

  if (name) next.name = name;
  else delete next.name;

  if (about) next.about = about;
  else delete next.about;

  if (picture) next.picture = picture;
  else delete next.picture;

  return JSON.stringify(next);
}

/**
 * Guarantee created_at is strictly greater than the previous profile event so saving
 * twice in the same second never loses to a lower event ID.
 */
export function nextProfileTimestamp(
  previousCreatedAt: number | null,
  nowSeconds: number = relayNowSeconds(),
): number {
  if (previousCreatedAt === null) return nowSeconds;
  return Math.max(nowSeconds, previousCreatedAt + 1);
}

/** NIP-01 tie-breaking: newer created_at wins, or lower id if created_at matches. */
export function isNewerProfileEvent(candidate: Event, current: Event | null): boolean {
  if (!current) return true;
  if (candidate.created_at !== current.created_at) {
    return candidate.created_at > current.created_at;
  }
  return candidate.id < current.id;
}
