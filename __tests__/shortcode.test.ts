import { describe, it, expect } from "vitest";
import { extractInstagramShortcode } from "../lib/external-api/shortcode";

describe("extractInstagramShortcode", () => {
  it("extracts from a /p/ permalink", () => {
    expect(extractInstagramShortcode("https://www.instagram.com/p/AbC123_-xy/")).toBe(
      "AbC123_-xy"
    );
  });

  it("extracts from a /reel/ permalink", () => {
    expect(extractInstagramShortcode("https://instagram.com/reel/XyZ789/")).toBe(
      "XyZ789"
    );
  });

  it("extracts from a /reels/ permalink", () => {
    expect(extractInstagramShortcode("https://instagram.com/reels/XyZ789/")).toBe(
      "XyZ789"
    );
  });

  it("is case-sensitive — never lowercases the shortcode", () => {
    const shortcode = extractInstagramShortcode(
      "https://www.instagram.com/p/AbCdEf/"
    );
    expect(shortcode).toBe("AbCdEf");
    expect(shortcode).not.toBe("abcdef");
  });

  it("works without a trailing slash", () => {
    expect(extractInstagramShortcode("https://www.instagram.com/p/AbC123")).toBe(
      "AbC123"
    );
  });

  it("rejects a non-Instagram host", () => {
    expect(
      extractInstagramShortcode("https://evil-mirror.example/p/AbC123/")
    ).toBeNull();
  });

  it("rejects an Instagram URL with no recognised post path", () => {
    expect(
      extractInstagramShortcode("https://www.instagram.com/someaccount/")
    ).toBeNull();
  });

  it("rejects a malformed URL string", () => {
    expect(extractInstagramShortcode("not a url")).toBeNull();
  });

  it("rejects a non-http(s) protocol", () => {
    expect(
      extractInstagramShortcode("javascript:alert(1)//p/AbC123/")
    ).toBeNull();
  });
});
