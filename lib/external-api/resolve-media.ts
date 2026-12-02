import { getAllUserMedia, type InstagramMedia } from "@/lib/meta/client";
import { extractInstagramShortcode } from "./shortcode";

// Bounded, not "all time": a just-published post should appear within the
// first page or two of /me/media (newest-first). This cap keeps a single
// resolution attempt cheap even for an account that posts very frequently,
// while still tolerating some immediate-successor posts ahead of it.
const DEFAULT_MAX_MEDIA_TO_SCAN = 200;

export type ResolveMediaOutcome =
  | { outcome: "matched"; mediaId: string; media: InstagramMedia }
  | { outcome: "not_found" }
  | { outcome: "ambiguous"; candidateMediaIds: string[] }
  | { outcome: "invalid_url" };

/**
 * Resolve the real Instagram media id for a "verified publication URL", by
 * listing the connected account's own media and matching shortcodes exactly.
 *
 * Never falls back to "closest timestamp" or any other heuristic — an
 * ambiguous (should be impossible, since shortcodes are unique per media, but
 * handled defensively) or absent match is reported as such, not guessed at,
 * so the caller can retry later (not-yet-visible due to propagation lag) or
 * surface a FAILED state rather than silently binding the wrong post.
 */
export async function resolveNativeMediaId(
  accessToken: string,
  publishedUrl: string,
  maxMediaToScan = DEFAULT_MAX_MEDIA_TO_SCAN
): Promise<ResolveMediaOutcome> {
  const targetShortcode = extractInstagramShortcode(publishedUrl);
  if (!targetShortcode) {
    return { outcome: "invalid_url" };
  }

  const media = await getAllUserMedia(accessToken, maxMediaToScan);

  const matches = media.filter((m) => {
    if (!m.permalink) return false;
    return extractInstagramShortcode(m.permalink) === targetShortcode;
  });

  if (matches.length === 0) return { outcome: "not_found" };
  if (matches.length > 1) {
    return {
      outcome: "ambiguous",
      candidateMediaIds: matches.map((m) => m.id),
    };
  }

  return { outcome: "matched", mediaId: matches[0].id, media: matches[0] };
}
