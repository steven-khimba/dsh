import { describe, expect, it } from "vitest";
import { approximatePublicMapLocation } from "../apps/frontend/src/features/properties/PropertyEditor.js";

describe("property editor public map preview", () => {
  it("matches the CRM two-decimal approximation contract", () => {
    expect(
      approximatePublicMapLocation({
        latitude: 53.349_59,
        longitude: -6.260_51,
      }),
    ).toEqual({ latitude: 53.35, longitude: -6.26 });
  });

  it("normalises negative zero after rounding", () => {
    const result = approximatePublicMapLocation({
      latitude: -0.000_1,
      longitude: -0,
    });
    expect(result).toEqual({ latitude: 0, longitude: 0 });
    expect(Object.is(result.latitude, -0)).toBe(false);
    expect(Object.is(result.longitude, -0)).toBe(false);
  });
});
