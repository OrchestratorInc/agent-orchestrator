/**
 * A draft untouched for this long is not restored. On its own so what keeps
 * state for a draft's Start (cloud/fileStartDeps.ts) can last as long without
 * loading the draft store.
 */
export const SPAWN_DRAFT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
