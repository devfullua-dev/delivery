/**
 * Freshness budget of the daily summary on /support/reports (requirement: ≤ 1 minute behind).
 * Worst case seen by an operator = server cache age + client refresh period + one query:
 *   SUMMARY_MAX_AGE_SEC (20 s) + SUMMARY_POLL_MS (30 s) + ~0.2 s < 60 s.
 * The server age is measured from `generatedAt` of the cached value itself, so the per-instance
 * memory copy and the shared Redis copy never add up (no "60 s + 60 s").
 */
export const SUMMARY_MAX_AGE_SEC_DEFAULT = 20;
export const SUMMARY_POLL_MS = 30_000;
export const SUMMARY_FRESHNESS_BUDGET_MS = 60_000;
