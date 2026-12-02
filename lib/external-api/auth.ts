import { timingSafeEqual } from "crypto";
import { NextRequest } from "next/server";

/**
 * Authentication for the Content Portal integration API (app/api/external/v1/**).
 *
 * Deliberately NOT the NextAuth session cookie used by the dashboard, and NOT
 * the Meta webhook HMAC signature used by app/api/webhook — this is a third,
 * separate mechanism for first-party service-to-service calls, matching the
 * style of the existing cron-secret bearer check (app/api/cron/*) but scoped
 * much more narrowly: a bearer key alone only proves "this caller is Content
 * Portal", never which workspace/account to act on. That binding is resolved
 * entirely server-side from env config below — a request can never select an
 * arbitrary workspace or Instagram account for itself.
 */

export interface ExternalApiContext {
  workspaceId: string;
  /** InstagramAccount.id values this integration identity may act on. */
  allowedInstagramAccountIds: string[];
}

export type ExternalApiAuthFailure =
  | "integration_disabled"
  | "server_misconfigured"
  | "missing_credentials"
  | "invalid_credentials";

export type ExternalApiAuthResult =
  | { ok: true; context: ExternalApiContext }
  | { ok: false; reason: ExternalApiAuthFailure };

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  // Buffers of different length would otherwise throw inside timingSafeEqual.
  // Comparing bufA against itself when lengths differ still takes the same
  // code path/time regardless of the (already-known-wrong) length, so this
  // adds no meaningful timing signal about the real key's length.
  if (bufA.length !== bufB.length) {
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function parseBearerToken(request: NextRequest): string | null {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

/**
 * Authenticate an incoming external-API request and resolve the ONE
 * workspace/account set it is authorised to act against. Fails closed: any
 * missing or malformed server configuration is treated identically to "not
 * authenticated", never as "allow everything".
 */
export function authenticateExternalRequest(
  request: NextRequest
): ExternalApiAuthResult {
  if (process.env.ENABLE_CONTENT_PORTAL_INTEGRATION !== "true") {
    return { ok: false, reason: "integration_disabled" };
  }

  const expectedKey = process.env.CONTENT_PORTAL_API_KEY;
  const workspaceId = process.env.CONTENT_PORTAL_WORKSPACE_ID;
  const accountIdsRaw = process.env.CONTENT_PORTAL_INSTAGRAM_ACCOUNT_IDS;

  if (!expectedKey || !workspaceId || !accountIdsRaw) {
    // Integration is "on" but not fully configured — never fall back to an
    // unrestricted/allow-all mode.
    return { ok: false, reason: "server_misconfigured" };
  }

  const allowedInstagramAccountIds = accountIdsRaw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  if (allowedInstagramAccountIds.length === 0) {
    return { ok: false, reason: "server_misconfigured" };
  }

  const providedKey = parseBearerToken(request);
  if (!providedKey) {
    return { ok: false, reason: "missing_credentials" };
  }

  if (!timingSafeStringEqual(providedKey, expectedKey)) {
    return { ok: false, reason: "invalid_credentials" };
  }

  return {
    ok: true,
    context: { workspaceId, allowedInstagramAccountIds },
  };
}
