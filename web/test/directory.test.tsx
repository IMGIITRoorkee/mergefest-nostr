import { readFileSync } from "node:fs";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Directory } from "../src/components/Directory";
import { EventCard } from "../src/components/EventCard";
import { Post } from "../src/components/Post";
import { RoleBadge, RolesContext } from "../src/components/RoleBadge";
import type { Handles, Roles } from "../src/lib/handles";

const roles: Roles = new Map([
  ["a", "club"],
  ["b", "bhawan"],
  ["c", "department"],
  ["d", "student"],
]);
const handles: Handles = new Map([
  ["a", "quizclub"],
  ["b", "ganga"],
  ["c", "maths"],
  ["d", "meera"],
]);

/** WCAG contrast ratio of white text on a background like "#1d4ed8". */
function contrastWithWhite(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

afterEach(() => window.history.replaceState(null, "", "/"));

describe("role badges", () => {
  it("labels everyone but students", () => {
    const { container } = render(
      <RolesContext.Provider value={roles}>
        {["a", "b", "c", "d"].map((key) => (
          <RoleBadge key={key} pubkey={key} />
        ))}
      </RolesContext.Provider>,
    );
    const badges = [...container.querySelectorAll(".role-badge")];
    expect(badges.map((badge) => badge.textContent)).toEqual(["Club", "Bhawan", "Department"]);
  });

  it.each([
    ["club", ["Club"]],
    ["student", []],
  ] as const)("on a post and an event card by a %s are %j", (role, expected) => {
    // A post's link needs a real-length id and key.
    const pubkey = "a".repeat(64);
    render(
      <RolesContext.Provider value={new Map([[pubkey, role]])}>
        <Post
          event={{
            id: "1".repeat(64),
            pubkey,
            created_at: 1,
            kind: 1,
            tags: [],
            content: "Quiz tonight",
            sig: "",
          }}
        />
        <EventCard
          event={{
            id: "2".repeat(64),
            pubkey,
            createdAt: 1,
            kind: 31922,
            dTag: "quiz",
            title: "General Quiz",
            start: "2026-12-25",
            description: "",
            rawTags: [],
          }}
        />
      </RolesContext.Provider>,
    );
    for (const text of ["Quiz tonight", "General Quiz"]) {
      const card = screen.getByText(text).closest("article")!;
      const badges = within(card).queryAllByText(/^(Club|Bhawan|Department|Student)$/);
      expect(badges.map((badge) => badge.textContent)).toEqual(expected);
    }
  });

  it("has a contrast ratio of at least 4.5:1", () => {
    const css = readFileSync("src/styles.css", "utf8");
    for (const role of ["club", "bhawan", "department"]) {
      const colour = css.match(new RegExp(`\\.role-${role} \\{\\s*background: (#[0-9a-f]{6})`))![1];
      expect(contrastWithWhite(colour)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("directory", () => {
  it("groups members by role, leaves out students and links to their pages", () => {
    render(<Directory handles={handles} roles={roles} />);
    expect(screen.getByRole("region", { name: "Clubs" }).textContent).toContain("@quizclub");
    expect(screen.getByRole("region", { name: "Bhawans" }).textContent).toContain("@ganga");
    expect(screen.getByRole("region", { name: "Departments" }).textContent).toContain("@maths");
    expect(screen.queryByText("@meera")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "@quizclub" }));
    expect(window.location.search).toBe("?member=quizclub");
  });
});
