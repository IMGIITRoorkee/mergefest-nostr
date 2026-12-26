import type { MemberRole } from "./handles";

const LABELS: Record<MemberRole, string> = {
  student: "Student",
  club: "Club",
  bhawan: "Bhawan",
  department: "Department",
};

export function roleLabel(role: MemberRole): string {
  return LABELS[role];
}
