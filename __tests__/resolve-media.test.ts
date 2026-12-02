import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockGetAllUserMedia } = vi.hoisted(() => ({
  mockGetAllUserMedia: vi.fn(),
}));

vi.mock("@/lib/meta/client", () => ({
  getAllUserMedia: mockGetAllUserMedia,
}));

import { resolveNativeMediaId } from "../lib/external-api/resolve-media";

beforeEach(() => {
  mockGetAllUserMedia.mockReset();
});

const PUBLISHED_URL = "https://www.instagram.com/p/TargetShortcode/";

describe("resolveNativeMediaId", () => {
  it("rejects an unrecognised URL without ever calling the Graph API", async () => {
    const result = await resolveNativeMediaId(
      "token",
      "https://not-instagram.example/p/x/"
    );
    expect(result).toEqual({ outcome: "invalid_url" });
    expect(mockGetAllUserMedia).not.toHaveBeenCalled();
  });

  it("matches exactly one media item by shortcode, not by timestamp proximity", async () => {
    mockGetAllUserMedia.mockResolvedValue([
      { id: "media_1", permalink: "https://www.instagram.com/p/OtherOne/" },
      { id: "media_2", permalink: "https://www.instagram.com/p/TargetShortcode/" },
    ]);

    const result = await resolveNativeMediaId("token", PUBLISHED_URL);
    expect(result.outcome).toBe("matched");
    if (result.outcome === "matched") {
      expect(result.mediaId).toBe("media_2");
    }
  });

  it("reports not_found rather than guessing when nothing matches", async () => {
    mockGetAllUserMedia.mockResolvedValue([
      { id: "media_1", permalink: "https://www.instagram.com/p/SomethingElse/" },
    ]);

    const result = await resolveNativeMediaId("token", PUBLISHED_URL);
    expect(result).toEqual({ outcome: "not_found" });
  });

  it("never auto-picks between multiple matches — reports ambiguous", async () => {
    mockGetAllUserMedia.mockResolvedValue([
      { id: "media_1", permalink: "https://www.instagram.com/p/TargetShortcode/" },
      { id: "media_2", permalink: "https://www.instagram.com/p/TargetShortcode/" },
    ]);

    const result = await resolveNativeMediaId("token", PUBLISHED_URL);
    expect(result.outcome).toBe("ambiguous");
    if (result.outcome === "ambiguous") {
      expect(result.candidateMediaIds).toEqual(["media_1", "media_2"]);
    }
  });

  it("ignores media with no permalink rather than throwing", async () => {
    mockGetAllUserMedia.mockResolvedValue([
      { id: "media_1", permalink: undefined },
    ]);

    const result = await resolveNativeMediaId("token", PUBLISHED_URL);
    expect(result).toEqual({ outcome: "not_found" });
  });

  it("passes the bounded scan limit through to the Graph API call", async () => {
    mockGetAllUserMedia.mockResolvedValue([]);
    await resolveNativeMediaId("token", PUBLISHED_URL, 50);
    expect(mockGetAllUserMedia).toHaveBeenCalledWith("token", 50);
  });
});
