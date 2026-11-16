import { describe, expect, it } from "vitest";
import { normalisePublicVirtualTours } from "../apps/frontend/src/features/properties/PropertyEditor.js";

describe("property editor public virtual tours", () => {
  it("represents clearing every selected tour as an explicit empty list", () => {
    expect(normalisePublicVirtualTours(" \n\t")).toEqual([]);
  });

  it("canonicalises, deduplicates and preserves selected YouTube embeds", () => {
    expect(normalisePublicVirtualTours([
      "https://www.youtube.com/embed/abc_DEF-123?rel=0",
      "https://www.youtube.com/embed/second2",
      "https://www.youtube.com/embed/abc_DEF-123",
    ].join("\n"))).toEqual([
      "https://www.youtube.com/embed/abc_DEF-123",
      "https://www.youtube.com/embed/second2",
    ]);
  });

  it.each([
    "https://youtu.be/abc_DEF-123",
    "http://www.youtube.com/embed/abc_DEF-123",
    "https://www.youtube.com:443/embed/abc_DEF-123",
    "https://www.youtube.com:444/embed/abc_DEF-123",
    "https://user@www.youtube.com/embed/abc_DEF-123",
    "https://www.youtube.com/embed/abc_DEF-123?autoplay=1",
    "https://www.youtube.com/embed/abc_DEF-123#chapter",
    "https://www.youtube.com/watch?v=abc_DEF-123",
  ])("rejects a tour URL outside the exact public contract: %s", (url) => {
    expect(normalisePublicVirtualTours(url)).toBeNull();
  });

  it("rejects more than ten selected tours", () => {
    expect(normalisePublicVirtualTours(Array.from({ length: 11 }, (_, index) =>
      `https://www.youtube.com/embed/video_${String(index).padStart(2, "0")}`).join("\n"))).toBeNull();
  });
});
