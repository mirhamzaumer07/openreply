import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { authenticateExternalRequest } from "../lib/external-api/auth";

const ENV_KEYS = [
  "ENABLE_CONTENT_PORTAL_INTEGRATION",
  "CONTENT_PORTAL_API_KEY",
  "CONTENT_PORTAL_WORKSPACE_ID",
  "CONTENT_PORTAL_INSTAGRAM_ACCOUNT_IDS",
] as const;
const originalEnv: Record<string, string | undefined> = {};

function request(authHeader?: string): NextRequest {
  return new NextRequest("http://localhost/api/external/v1/accounts", {
    headers: authHeader ? { authorization: authHeader } : {},
  });
}

beforeEach(() => {
  for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe("authenticateExternalRequest", () => {
  it("fails closed when the integration is disabled (default)", () => {
    delete process.env.ENABLE_CONTENT_PORTAL_INTEGRATION;
    const result = authenticateExternalRequest(request("Bearer anything"));
    expect(result).toEqual({ ok: false, reason: "integration_disabled" });
  });

  it("fails closed when enabled but the API key is not configured", () => {
    process.env.ENABLE_CONTENT_PORTAL_INTEGRATION = "true";
    delete process.env.CONTENT_PORTAL_API_KEY;
    process.env.CONTENT_PORTAL_WORKSPACE_ID = "ws_1";
    process.env.CONTENT_PORTAL_INSTAGRAM_ACCOUNT_IDS = "ig_1";
    const result = authenticateExternalRequest(request("Bearer anything"));
    expect(result).toEqual({ ok: false, reason: "server_misconfigured" });
  });

  it("fails closed when the account allowlist is empty after trimming", () => {
    process.env.ENABLE_CONTENT_PORTAL_INTEGRATION = "true";
    process.env.CONTENT_PORTAL_API_KEY = "secret-key";
    process.env.CONTENT_PORTAL_WORKSPACE_ID = "ws_1";
    process.env.CONTENT_PORTAL_INSTAGRAM_ACCOUNT_IDS = "  , ,";
    const result = authenticateExternalRequest(request("Bearer secret-key"));
    expect(result).toEqual({ ok: false, reason: "server_misconfigured" });
  });

  it("rejects a request with no Authorization header", () => {
    process.env.ENABLE_CONTENT_PORTAL_INTEGRATION = "true";
    process.env.CONTENT_PORTAL_API_KEY = "secret-key";
    process.env.CONTENT_PORTAL_WORKSPACE_ID = "ws_1";
    process.env.CONTENT_PORTAL_INSTAGRAM_ACCOUNT_IDS = "ig_1";
    const result = authenticateExternalRequest(request());
    expect(result).toEqual({ ok: false, reason: "missing_credentials" });
  });

  it("rejects an incorrect bearer key", () => {
    process.env.ENABLE_CONTENT_PORTAL_INTEGRATION = "true";
    process.env.CONTENT_PORTAL_API_KEY = "secret-key";
    process.env.CONTENT_PORTAL_WORKSPACE_ID = "ws_1";
    process.env.CONTENT_PORTAL_INSTAGRAM_ACCOUNT_IDS = "ig_1";
    const result = authenticateExternalRequest(request("Bearer wrong-key"));
    expect(result).toEqual({ ok: false, reason: "invalid_credentials" });
  });

  it("rejects a key of a different length than the configured one", () => {
    process.env.ENABLE_CONTENT_PORTAL_INTEGRATION = "true";
    process.env.CONTENT_PORTAL_API_KEY = "a-much-longer-secret-key";
    process.env.CONTENT_PORTAL_WORKSPACE_ID = "ws_1";
    process.env.CONTENT_PORTAL_INSTAGRAM_ACCOUNT_IDS = "ig_1";
    const result = authenticateExternalRequest(request("Bearer short"));
    expect(result).toEqual({ ok: false, reason: "invalid_credentials" });
  });

  it("authenticates and resolves the server-bound workspace/account allowlist, never from the request", () => {
    process.env.ENABLE_CONTENT_PORTAL_INTEGRATION = "true";
    process.env.CONTENT_PORTAL_API_KEY = "secret-key";
    process.env.CONTENT_PORTAL_WORKSPACE_ID = "ws_1";
    process.env.CONTENT_PORTAL_INSTAGRAM_ACCOUNT_IDS = "ig_1, ig_2 ,ig_3";
    const result = authenticateExternalRequest(request("Bearer secret-key"));
    expect(result).toEqual({
      ok: true,
      context: {
        workspaceId: "ws_1",
        allowedInstagramAccountIds: ["ig_1", "ig_2", "ig_3"],
      },
    });
  });
});
