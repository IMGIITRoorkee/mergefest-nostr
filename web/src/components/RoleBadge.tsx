import { createContext, useContext } from "react";
import type { Roles } from "../lib/handles";

export const RolesContext = createContext<Roles>(new Map());

export const ROLE_LABELS = { club: "Club", bhawan: "Bhawan", department: "Department" } as const;

export function RoleBadge({ pubkey }: { pubkey: string }) {
  const role = useContext(RolesContext).get(pubkey);
  if (!role || role === "student") return null;
  return <span className={`role-badge role-${role}`}>{ROLE_LABELS[role]}</span>;
}
