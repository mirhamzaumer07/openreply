import { describe, it, expect } from "vitest";
import {
  describeAccountHealth,
  summarizeConnectionStatus,
  type AccountHealthFields,
} from "@/lib/instagram-connection-status";

function account(overrides: Partial<AccountHealthFields> = {}): AccountHealthFields {
  return {
    tokenExpiresAt: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
    webhookSubscribed: true,
    connectionState: "HEALTHY",
    tokenHealth: "OK",
    ...overrides,
  };
}

describe("describeAccountHealth", () => {
  it("reports Healthy for a healthy, subscribed account", () => {
    const result = describeAccountHealth(account());
    expect(result.label).toBe("Healthy");
    expect(result.needsReauth).toBe(false);
  });

  it("reports an expiring-soon warning and flags reauth", () => {
    const result = describeAccountHealth(
      account({ connectionState: "DEGRADED", tokenHealth: "EXPIRING_SOON" })
    );
    expect(result.label).toBe("Expires soon");
    expect(result.needsReauth).toBe(true);
  });

  it("reports Expired and flags reauth for an expired token", () => {
    const result = describeAccountHealth(
      account({ connectionState: "DISCONNECTED", tokenHealth: "EXPIRED", webhookSubscribed: true })
    );
    expect(result.label).toBe("Expired — reauthorize");
    expect(result.needsReauth).toBe(true);
  });

  it("reports Expired/reauth for DISCONNECTED even if tokenHealth is reported as OK", () => {
    // Defensive: connectionState is the authoritative signal from the server; a client should
    // never trust a stale/inconsistent tokenHealth over a DISCONNECTED connectionState.
    const result = describeAccountHealth(
      account({ connectionState: "DISCONNECTED", tokenHealth: "OK" })
    );
    expect(result.label).toBe("Expired — reauthorize");
    expect(result.needsReauth).toBe(true);
  });

  it("reports a webhook-pending warning for DEGRADED without an expiring token", () => {
    const result = describeAccountHealth(
      account({ connectionState: "DEGRADED", tokenHealth: "OK", webhookSubscribed: false })
    );
    expect(result.label).toBe("Webhook pending");
    expect(result.needsReauth).toBe(false);
  });

  it("reports Status unknown when there is no token expiry evidence at all", () => {
    const result = describeAccountHealth(
      account({ connectionState: "HEALTHY", tokenHealth: "UNKNOWN", tokenExpiresAt: null })
    );
    expect(result.label).toBe("Status unknown");
    expect(result.needsReauth).toBe(false);
  });
});

describe("summarizeConnectionStatus", () => {
  it("reports Not connected for zero accounts", () => {
    const result = summarizeConnectionStatus([]);
    expect(result.label).toBe("Not connected");
    expect(result.anyNeedsAttention).toBe(false);
  });

  it("reports Connected when every account is healthy", () => {
    const result = summarizeConnectionStatus([account(), account()]);
    expect(result.label).toBe("Connected");
    expect(result.anyNeedsAttention).toBe(false);
  });

  it("reports Action needed when any account in a mixed set is not healthy", () => {
    const result = summarizeConnectionStatus([
      account(),
      account({ connectionState: "DISCONNECTED", tokenHealth: "EXPIRED" }),
    ]);
    expect(result.label).toBe("Action needed");
    expect(result.anyNeedsAttention).toBe(true);
  });

  it("reports Action needed when the single account is disconnected", () => {
    const result = summarizeConnectionStatus([
      account({ connectionState: "DISCONNECTED", tokenHealth: "EXPIRED" }),
    ]);
    expect(result.label).toBe("Action needed");
    expect(result.anyNeedsAttention).toBe(true);
  });
});
