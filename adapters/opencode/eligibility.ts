/**
 * OpenCode adapter eligibility declaration (architecture.md §F.3).
 * Static, fixed at registration time; owner cannot hot-change it.
 */
export const eligibility: "eligible" | "conditional" | "hard-reject" = "eligible";

export const rejectionMessage: string | undefined = undefined;

export const hookCategory: "A" | "B" | "C" = "A";
