/**
 * Claude Code eligibility (architecture.md §F.3) — static, registration-time.
 */
export const eligibility: "eligible" | "conditional" | "hard-reject" = "eligible";
export const rejectionMessage: string | undefined = undefined;
export const hookCategory: "A" | "B" | "C" = "A";
