/** A report whose result fits is short: no file, and no summary needed. */
export const SUMMARY_MAX = 800;
export const MAX_PLAN_LENGTH = 64_000;
// ponytail: arbitrary cap so a runaway plan can't schedule an unbounded worker chain.
export const MAX_WAVES = 8;
// owner cap: independent chains per plan; only substantial separate-module parts split
export const MAX_CHAIN_HEADS = 3;
/** Each appended Simplify pass follows a chain of 2+ implementation waves, so there are at most MAX_WAVES / 2 of them. */
export const MAX_STORED_WAVES = MAX_WAVES + Math.floor(MAX_WAVES / 2);
export const MAX_REPORT_FAILS = 5;
export const MAX_FINDINGS = 40;
export const REPORT_TEXT_MAX = 4_000;
export const MAX_CARRIED_FAILS = 12;
/** The alert's Next line budget: the report intake clips past it, and the next-action text fits whole routes inside it. */
export const ACTION_ROOM = 1_200;
/** A reviewer finding's trimmed field limits: the report intake enforces them, and a gate reviewer checks its merged findings against them. */
export const FINDING_FILE_MAX = 300;
export const FINDING_MESSAGE_MAX = 1_000;
export const FINDING_FIX_MAX = 1_000;
