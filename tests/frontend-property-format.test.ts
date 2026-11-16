import { describe, expect, it } from "vitest";
import { formatArea } from "../apps/frontend/src/features/properties/PropertyDetail.js";

describe("property area presentation", () => {
  it("formats building measurements for scanning", () => {
    expect(formatArea(120.457, "building")).toBe("120 m²");
    expect(formatArea(52.75, "building")).toBe("52.8 m²");
  });

  it("adds hectares for larger land measurements", () => {
    expect(formatArea(105218.2669824, "land")).toBe("10.52 ha · 105,218 m²");
    expect(formatArea(1214, "land")).toBe("1,214 m²");
  });
});
