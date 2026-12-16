import { useCallback, useEffect, useState } from "react";

/** Public key -> handle, for everyone who is a member of this relay. */
export type Handles = Map<string, string>;

export type MemberRole = "student" | "club" | "bhawan" | "department";

/** Public key -> member role on this relay. */
export type Roles = Map<string, MemberRole>;

export function canHostEvents(role?: MemberRole): boolean {
  return role === "club" || role === "bhawan" || role === "department";
}

// The server lists its members at /.well-known/nostr.json, the standard place Nostr apps
// look to check that "meera@this-server" really is Meera's key (NIP-05). A key listed
// there gets the verified tick.
export async function fetchHandles(): Promise<Handles> {
  const response = await fetch("/.well-known/nostr.json");
  if (!response.ok) throw new Error(`nostr.json returned ${response.status}`);
  const body: { names?: Record<string, string> } = await response.json();
  const handles: Handles = new Map();
  for (const [handle, pubkey] of Object.entries(body.names ?? {})) {
    handles.set(pubkey, handle);
  }
  return handles;
}

export async function fetchMemberDirectory(): Promise<{ handles: Handles; roles: Roles }> {
  const handles = await fetchHandles();
  const roles: Roles = new Map();
  try {
    const response = await fetch("/api/members");
    if (response.ok) {
      const body: { members?: Array<{ pubkey: string; handle: string; role: MemberRole }> } =
        await response.json();
      for (const member of body.members ?? []) {
        handles.set(member.pubkey, member.handle);
        roles.set(member.pubkey, member.role);
      }
    }
  } catch {
    // Fall back to handles from nostr.json when /api/members is unavailable.
  }
  return { handles, roles };
}

export function useHandles(): { handles: Handles; roles: Roles; reload: () => void } {
  const [handles, setHandles] = useState<Handles>(new Map());
  const [roles, setRoles] = useState<Roles>(new Map());
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetchMemberDirectory()
      .then((directory) => {
        if (!cancelled) {
          setHandles(directory.handles);
          setRoles(directory.roles);
        }
      })
      // Without the list, posts just show without ticks.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [version]);

  const reload = useCallback(() => setVersion((v) => v + 1), []);
  return { handles, roles, reload };
}
