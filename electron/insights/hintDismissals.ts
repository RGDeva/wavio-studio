/**
 * The companion's dismissed hint ids, as current_hint's `dismissed` argument carries them (insights/currentHint.ts).
 * No imports: studioActions.ts reads this for the tool's schema, and the renderer bundles studioActions.ts, so it must
 * not pull in node:crypto with currentHint.ts.
 */
/** The most dismissed ids the companion may send. */
export const DISMISSED_MAX = 20;
/** Comma separated, each "hint_" and 16 hex digits, at most DISMISSED_MAX. */
export const DISMISSED_PATTERN = `^hint_[0-9a-f]{16}(?:,hint_[0-9a-f]{16}){0,${DISMISSED_MAX - 1}}$`;
/** dismiss_hint's `hintId`: one id as current_hint issues it (insights/dismissHint.ts). */
export const HINT_ID_PATTERN = '^hint_[0-9a-f]{16}$';
