import { describe, it, expect, vi, beforeEach } from "vitest";

// Section E5 — the admin diagnostics endpoint's new "automationIntegrationHealth" section
// (app/api/admin/diagnostics/route.ts): counts/lists Content-Portal-originated (integrationSource
// CONTENT_PORTAL) Automation rows that are FAILED or stuck past the activation worker's own full
// retry ladder. Everything else the route already returned is untouched — not re-tested here.
type AutomationFindManyArgs = {
  where: {
    workspaceId?: string
    integrationSource?: string
    integrationStatus?: string
    lastActivationAttemptAt?: { lt: Date }
  }
}
type AutomationCountArgs = { where: { workspaceId?: string } }

const { mockPrisma, mockGetWorkspaceId, mockGetDMQueue, mockGetWorkerHealth, mockGetWorkerAlerts } =
  vi.hoisted(() => ({
    mockPrisma: {
      webhookEvent: {
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 0),
        findFirst: vi.fn(async () => null),
      },
      dmLog: {
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 0),
        findFirst: vi.fn(async () => null),
      },
      operationalEvent: { findMany: vi.fn(async () => []) },
      automation: {
        findMany: vi.fn((_args: AutomationFindManyArgs): Promise<unknown[]> => Promise.resolve([])),
        count: vi.fn((_args: AutomationCountArgs): Promise<number> => Promise.resolve(0)),
      },
      // Section E5 (monitoring follow-up) — backs listAuthorizedAccountsHealth, called directly
      // (not mocked at module level) by this route.
      instagramAccount: {
        findMany: vi.fn((): Promise<Array<{ id: string; username?: string; webhookSubscribed?: boolean; tokenExpiresAt?: Date | null }>> => Promise.resolve([])),
      },
    },
    mockGetWorkspaceId: vi.fn(async (): Promise<string | null> => "workspace-1"),
    mockGetDMQueue: vi.fn(() => ({
      getJobCounts: vi.fn(async () => ({ waiting: 0, active: 0, delayed: 0, failed: 0 })),
    })),
    mockGetWorkerHealth: vi.fn(async () => ({ healthy: true, ageMs: 1000, heartbeat: null })),
    mockGetWorkerAlerts: vi.fn(async () => []),
  }));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: mockGetWorkspaceId }));
vi.mock("@/lib/queue/client", () => ({ getDMQueue: mockGetDMQueue }));
vi.mock("@/lib/ops/worker-health", () => ({
  getWorkerHealth: mockGetWorkerHealth,
  getWorkerAlerts: mockGetWorkerAlerts,
}));

import { GET } from "@/app/api/admin/diagnostics/route";

function failedAutomation(overrides: Record<string, unknown> = {}) {
  return {
    id: "auto-1",
    externalRef: "contentportal:post-1:v1",
    postId: "post-1",
    name: "Automation 1",
    activationError: "Instagram token expired",
    activationAttempts: 6,
    lastActivationAttemptAt: new Date(),
    ...overrides,
  };
}

describe("admin diagnostics route — Section E5 automationIntegrationHealth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetWorkspaceId.mockResolvedValue("workspace-1");
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.count.mockResolvedValue(0);
  });

  it("rejects an unauthenticated caller before touching any automation data", async () => {
    mockGetWorkspaceId.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
    expect(mockPrisma.automation.findMany).not.toHaveBeenCalled();
  });

  it("returns empty automationIntegrationHealth when nothing is failed or stuck", async () => {
    const res = await GET();
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.automationIntegrationHealth).toEqual({
      activatingCount: 0,
      stuckActivatingThresholdMinutes: 90,
      recentFailures: [],
      stuckActivating: [],
    });
  });

  describe("Section E5 (monitoring follow-up) — accountsHealth / webhookHealth", () => {
    it("returns an empty account list and HEALTHY webhook status when there are no accounts or webhook events", async () => {
      const res = await GET();
      const body = await res.json();
      expect(body.data.accountsHealth).toEqual([]);
      expect(body.data.webhookHealth).toEqual({
        status: "HEALTHY",
        recentFailureCount: 0,
        lastProcessedAt: null,
      });
    });

    it("flags a workspace's webhook health as DEGRADED once recent failures hit the alert threshold", async () => {
      mockPrisma.webhookEvent.count.mockResolvedValueOnce(3);
      const res = await GET();
      const body = await res.json();
      expect(body.data.webhookHealth).toMatchObject({ status: "DEGRADED", recentFailureCount: 3 });
    });

    it("surfaces an account's connection state, token health, and delivery evidence", async () => {
      mockPrisma.instagramAccount.findMany
        .mockResolvedValueOnce([{ id: "acct-1" }]) // workspaceAccountIds query in the route itself
        .mockResolvedValueOnce([
          { id: "acct-1", username: "presence_re", webhookSubscribed: true, tokenExpiresAt: null },
        ]); // listAuthorizedAccountsHealth's own query
      mockPrisma.dmLog.count
        .mockResolvedValueOnce(0) // recentSuccessCount
        .mockResolvedValueOnce(4); // recentFailureCount — hits DELIVERY_FAILURE_ALERT_THRESHOLD
      const res = await GET();
      const body = await res.json();
      expect(body.data.accountsHealth).toHaveLength(1);
      expect(body.data.accountsHealth[0]).toMatchObject({
        instagramAccountId: "acct-1",
        username: "presence_re",
        connectionState: "HEALTHY",
        deliveryHealth: { status: "DEGRADED", recentSuccessCount: 0, recentFailureCount: 4 },
      });
    });

    it("marks a disconnected account from an expired token even with zero recent DM activity", async () => {
      mockPrisma.instagramAccount.findMany
        .mockResolvedValueOnce([{ id: "acct-1" }])
        .mockResolvedValueOnce([
          { id: "acct-1", username: "presence_re", webhookSubscribed: true, tokenExpiresAt: new Date(Date.now() - 1000) },
        ]);
      const res = await GET();
      const body = await res.json();
      expect(body.data.accountsHealth[0]).toMatchObject({
        connectionState: "DISCONNECTED",
        tokenHealth: "EXPIRED",
        deliveryHealth: { status: "NO_EVIDENCE" },
      });
    });
  });

  it("surfaces a recent Content-Portal activation failure with its sanitized error and attempt count", async () => {
    mockPrisma.automation.findMany
      .mockResolvedValueOnce([failedAutomation()]) // recentFailures query
      .mockResolvedValueOnce([]) // stuckActivating query
    const res = await GET();
    const body = await res.json();
    expect(body.data.automationIntegrationHealth.recentFailures).toHaveLength(1);
    expect(body.data.automationIntegrationHealth.recentFailures[0]).toMatchObject({
      postId: "post-1",
      activationError: "Instagram token expired",
      activationAttempts: 6,
    });
  });

  it("every automation query is scoped to the caller's own workspaceId and to integrationSource CONTENT_PORTAL", async () => {
    await GET();
    for (const call of mockPrisma.automation.findMany.mock.calls) {
      expect(call[0].where.workspaceId).toBe("workspace-1");
      expect(call[0].where.integrationSource).toBe("CONTENT_PORTAL");
    }
    expect(mockPrisma.automation.count.mock.calls[0][0].where.workspaceId).toBe("workspace-1");
  });

  it("queries stuckActivating using the 90-minute threshold — well past the activation ladder's own ~63-minute full span", async () => {
    const before = Date.now();
    await GET();
    const stuckCall = mockPrisma.automation.findMany.mock.calls.find(
      (c) => c[0].where.integrationStatus === "ACTIVATING"
    );
    expect(stuckCall).toBeDefined();
    const floor = stuckCall![0].where.lastActivationAttemptAt!.lt;
    const impliedThresholdMs = before - floor.getTime();
    expect(impliedThresholdMs).toBeGreaterThanOrEqual(90 * 60 * 1000 - 5000);
  });
});
