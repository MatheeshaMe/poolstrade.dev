/**
 * One matcher, used by every tab.
 *
 * The bug this replaces: the search box rendered above the nav on all six tabs
 * but only ever filtered the Launches list, so typing on Overview did nothing
 * at all. Filtering is per-tab, but the *rule* has to be shared or the tabs
 * disagree about what "matches" means.
 *
 * Address handling is the part worth getting right. Addresses are what people
 * actually paste, and they paste them in three forms — full, checksummed, or
 * the truncated `0x6245…0c47` the table itself renders. All three resolve here.
 */

/** A row reduced to the strings it can be found by. */
export type Haystack = (string | null | undefined)[];

const ELLIPSES = /[…]/g;

function normalize(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * `0x6245…0c47` (or `0x6245...0c47`) copied out of a table cell, split into the
 * head and tail that a full address must start and end with.
 */
function truncatedParts(needle: string): [string, string] | null {
  const cleaned = needle.replace(ELLIPSES, "...");
  const m = /^(0x[0-9a-f]+)\.{2,}([0-9a-f]+)$/.exec(cleaned);
  return m ? [m[1], m[2]] : null;
}

export function matches(needle: string, hay: Haystack): boolean {
  const q = normalize(needle);
  if (!q) return true;

  const fields = hay.filter(Boolean).map((v) => normalize(String(v)));
  if (fields.length === 0) return false;

  const parts = truncatedParts(q);
  if (parts) {
    const [head, tail] = parts;
    return fields.some((f) => f.startsWith(head) && f.endsWith(tail));
  }

  return fields.some((f) => f.includes(q));
}

/** True when the query looks like a whole or partial address. */
export function looksLikeAddress(needle: string): boolean {
  return /^0x[0-9a-f]*$/i.test(needle.trim());
}

export function makeFilter<T>(needle: string, toHay: (row: T) => Haystack) {
  const q = needle.trim();
  if (!q) return (rows: T[]) => rows;
  return (rows: T[]) => rows.filter((r) => matches(q, toHay(r)));
}
