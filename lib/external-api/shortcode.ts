/**
 * Extracts an Instagram media shortcode from a permalink, for matching a
 * Content-Portal-supplied "verified publication URL" against this account's
 * own media list (lib/external-api/resolve-media.ts) — never by timestamp
 * proximity, only by this exact, case-sensitive identifier.
 *
 * Deliberately strict: only instagram.com / www.instagram.com permalinks are
 * accepted, only the /p/, /reel/, /reels/ path shapes are recognised, and the
 * shortcode is matched byte-for-byte (shortcodes ARE case-sensitive — "AbC"
 * and "abc" are different posts). Anything else returns null rather than
 * guessing, so an unrecognised or malformed URL fails the request loudly
 * instead of silently matching nothing (or, worse, matching the wrong post).
 */

const ALLOWED_HOSTS = new Set(["instagram.com", "www.instagram.com"]);
const SHORTCODE_PATH = /^\/(?:p|reel|reels)\/([A-Za-z0-9_-]+)\/?/;

export function extractInstagramShortcode(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return null;

  const match = SHORTCODE_PATH.exec(parsed.pathname);
  return match ? match[1] : null;
}
