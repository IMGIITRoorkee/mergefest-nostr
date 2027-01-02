import type { Handles, Roles } from "../lib/handles";
import { followLink } from "../lib/route";

const GROUPS = [
  ["club", "Clubs"],
  ["bhawan", "Bhawans"],
  ["department", "Departments"],
] as const;

type Props = { handles: Handles; roles: Roles };

export function Directory({ handles, roles }: Props) {
  const groups = GROUPS.map(([role, title]) => ({
    title,
    members: [...handles]
      .filter(([pubkey]) => roles.get(pubkey) === role)
      .map(([, handle]) => handle)
      .sort(),
  })).filter((group) => group.members.length > 0);

  return (
    <div className="directory">
      <div className="tag-header">
        <h2>Directory</h2>
        <a href="/" onClick={followLink}>
          Back to feed
        </a>
      </div>
      {groups.length === 0 && (
        <p className="muted">
          {roles.size ? "No clubs, bhawans or departments to show yet." : "Loading directory…"}
        </p>
      )}
      {groups.map((group) => (
        <section key={group.title} aria-label={group.title}>
          <h3>{group.title}</h3>
          <ul>
            {group.members.map((handle) => (
              <li key={handle}>
                <a href={"/?member=" + encodeURIComponent(handle)} onClick={followLink}>
                  @{handle}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
