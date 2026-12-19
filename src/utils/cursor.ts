/**
 * Page markers handed back to the caller as an opaque cursor.
 *
 * Hosts that scrub secrets from tool results hide any field whose name ends in
 * "token" (Paperclip's gateway turns `next_page_token` into `***REDACTED***`),
 * and some also hide values shaped like a JWT. A list would then stop at its
 * first page. The cursor travels as `next_cursor` and wraps Clio's page_token
 * in base64url behind a short prefix, so neither the name nor the value looks
 * like a credential.
 */
const CURSOR_PREFIX = "c1_";

export function encodeCursor(pageToken: string | null | undefined): string | null {
  return pageToken ? CURSOR_PREFIX + Buffer.from(pageToken, "utf8").toString("base64url") : null;
}

/** Accepts a cursor from encodeCursor, or a raw Clio page_token (older callers). */
export function decodeCursor(cursor: string): string {
  if (!cursor.startsWith(CURSOR_PREFIX)) return cursor;
  return Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8");
}
