import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockPrisma, mockGetRecentMediaComments, mockDecryptToken } = vi.hoisted(() => ({
  mockPrisma: {
    automation: { findMany: vi.fn() },
    dmLog: { findMany: vi.fn().mockResolvedValue([]) },
    operationalEvent: { create: vi.fn().mockResolvedValue({}) },
  },
  mockGetRecentMediaComments: vi.fn().mockResolvedValue([]),
  mockDecryptToken: vi.fn().mockReturnValue("plain-token"),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({ getDMQueue: () => ({ add: vi.fn() }) }));
vi.mock("@/lib/meta/client", () => ({
  getRecentMediaComments: mockGetRecentMediaComments,
  getUserMedia: vi.fn().mockResolvedValue([]),
  MetaApiError: class MetaApiError extends Error {},
}));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: mockDecryptToken }));
vi.mock("@/lib/utils/keyword-matcher", () => ({
  matchKeywords: () => ({ matched: false, matchedKeyword: null }),
}));

import { reconcileComments } from "../lib/polling/comment-reconciler";

function campaign(overrides: Record<string, unknown> = {}) {
  return {
    id: "auto_1",
    name: "Test campaign",
    postId: "media_1",
    matchAnyPost: false,
    matchAnyWord: true,
    keywords: [],
    wholeWordMatch: true,
    publicReplyEnabled: false,
    workspaceId: "ws_1",
    integrationSource: "MANUAL",
    createdAt: new Date(),
    instagramAccount: {
      id: "ig_row_1",
      instagramId: "ig_1",
      username: "test",
      accessToken: "encrypted",
    },
    ...overrides,
  };
}

const GLOBAL_LOOKBACK_MS = 72 * 60 * 60 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
  mockGetRecentMediaComments.mockResolvedValue([]);
  mockDecryptToken.mockReturnValue("plain-token");
});

describe("reconcileComments — eligibility boundary", () => {
  it("manual campaigns are unaffected — still use the plain global 72h lookback regardless of createdAt", async () => {
    const before = Date.now();
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign({ integrationSource: "MANUAL", createdAt: new Date() }), // created moments ago
    ]);

    await reconcileComments();

    const sinceMsUsed = mockGetRecentMediaComments.mock.calls[0][2];
    expect(sinceMsUsed).toBeLessThanOrEqual(before - GLOBAL_LOOKBACK_MS + 1000);
    expect(sinceMsUsed).toBeGreaterThanOrEqual(before - GLOBAL_LOOKBACK_MS - 1000);
  });

  it("a campaign prepared long before activation (normal flow) is unaffected — global floor is already more restrictive", async () => {
    const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign({ integrationSource: "CONTENT_PORTAL", createdAt: fiveDaysAgo }),
    ]);

    await reconcileComments();

    const sinceMsUsed = mockGetRecentMediaComments.mock.calls[0][2];
    // The 72h global floor wins (it's more recent/restrictive than 5 days ago),
    // so the designed "recover the publish-to-activation gap" behavior is
    // fully preserved for the normal case.
    expect(sinceMsUsed).toBeGreaterThan(fiveDaysAgo.getTime());
  });

  it("a campaign prepared and activated today against a historical/restored post never reaches back into its old comment backlog", async () => {
    const justNow = new Date();
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign({ integrationSource: "CONTENT_PORTAL", createdAt: justNow }),
    ]);

    await reconcileComments();

    const sinceMsUsed = mockGetRecentMediaComments.mock.calls[0][2];
    // createdAt (just now) is far more restrictive than the 72h global floor,
    // and wins — a comment posted on this post last year is correctly
    // excluded, since this exact automation didn't exist to answer it.
    expect(sinceMsUsed).toBe(justNow.getTime());
  });

  it("never excludes comments from the intended publish-to-activation gap in the designed flow (prepare always precedes publish)", async () => {
    // Prepare happened 10 minutes ago; the post was published and activated
    // moments after. Any comment posted in that short gap is still >= createdAt,
    // so it is never excluded by using createdAt as the floor.
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign({ integrationSource: "CONTENT_PORTAL", createdAt: tenMinutesAgo }),
    ]);

    await reconcileComments();

    const sinceMsUsed = mockGetRecentMediaComments.mock.calls[0][2];
    expect(sinceMsUsed).toBe(tenMinutesAgo.getTime());
  });
});
