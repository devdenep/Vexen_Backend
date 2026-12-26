import { socialRuntime } from "./config.js";

export type SocialPage<T> = { items: T[]; nextCursor?: string | null };

/** Retain the cursor and original high-water mark when the page budget is exhausted. */
export async function collectNewSocialRows<T>(
  key: string, state: Record<string, unknown>, id: (row: T) => string,
  fetchPage: (cursor: string | null) => Promise<SocialPage<T>>
): Promise<{ rows: T[]; state: Record<string, unknown> }> {
  const next = {...state}, rows: T[] = [];
  const baseline = `${key}Baseline`, marker = `${key}LastId`, cursorKey = `${key}Cursor`, headKey = `${key}Head`;
  let cursor = String(next[cursorKey] || "") || null;
  let head = String(next[headKey] || "");
  for (let page = 0; page < socialRuntime.maxPagesPerCycle; page++) {
    const batch = await fetchPage(cursor);
    if (!head && batch.items[0]) head = id(batch.items[0]);
    if (!next[baseline]) {
      next[baseline] = true; next[marker] = head;
      delete next[cursorKey]; delete next[headKey];
      return {rows: [], state: next}; // Never announce old posts on first connection.
    }
    let reached = false;
    for (const row of batch.items) {
      const value = id(row);
      if (value && value === String(next[marker] || "")) { reached = true; break; }
      if (value) rows.push(row);
    }
    const following = batch.nextCursor || null;
    if (reached || !following || following === cursor) {
      if (head) next[marker] = head;
      delete next[cursorKey]; delete next[headKey];
      return {rows, state: next};
    }
    cursor = following;
    next[cursorKey] = cursor; next[headKey] = head;
  }
  return {rows, state: next};
}
