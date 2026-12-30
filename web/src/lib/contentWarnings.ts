/** Return the reason for an event's NIP-36 content warning, or null when it has none. */
export function contentWarningReason(tags: string[][]): string | null {
  const warning = tags.find(([name]) => name === "content-warning");
  return warning ? (warning[1] ?? "") : null;
}
