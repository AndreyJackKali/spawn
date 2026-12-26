import { describe, expect, it } from "vitest";
import { providerDisplaySchema } from "../../src/features/models/providerDisplaySchema";

function makeDisplay(dimensions: string[]) {
  return {
    model_selection_id: "vendor/model-v1",
    name: "Model v1",
    output_modalities: ["text"],
    input_usd_per_million_tokens: "1.00",
    output_usd_per_million_tokens: "2.00",
    token_price_status: "known" as const,
    has_conditional_pricing: false,
    additional_price_dimensions: dimensions,
    additional_prices: dimensions.map((dimension) => ({
      dimension, unit: null, usd_per_unit: null,
      status: "price_unavailable" as const,
    })),
  };
}

describe("provider display price dimension identity", () => {
  it("keeps distinct dimensions and a retained blank dimension", () => {
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["video_output", "image_output"])).success).toBe(true);
    // Internal visible whitespace distinguishes dimensions.
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["cache read", "cacheread"])).success).toBe(true);
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["video output", "videooutput"])).success).toBe(true);
    // Retained snapshots keep a blank-rendering dimension; it renders
    // as "Price dimension unavailable" rather than refusing the row.
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["\u2800"])).success).toBe(true);
    // A retained private-use-only dimension likewise stays, rendering
    // as the unavailable label rather than refusing the row.
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["\uE000"])).success).toBe(true);
  });

  it("refuses one dimension respelled to render the same", () => {
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["video_output", " video_output "])).success).toBe(false);
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["video_output", "video_output\u200b"])).success).toBe(false);
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["\u2800", "\u200b"])).success).toBe(false);
    // priceDetails labels underscores as spaces, and a dimension with
    // no visible label falls back to "Price dimension unavailable".
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["video_output", "video output"])).success).toBe(false);
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["_", "\u200b"])).success).toBe(false);
    // Private-use characters carry no glyph without an agreed font
    // mapping, so a dimension respelled with one is the same dimension,
    // and a private-use-only dimension is the unavailable label again.
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["video_output", "video\uE000_output"])).success).toBe(false);
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["\uE000", "\u200b"])).success).toBe(false);
    // U+0600 is a format control (Cf) outside Default_Ignorable, and an
    // internal C0 control renders nothing either: both respellings show
    // the same label as the plain dimension.
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["video_output", "video_output\u0600"])).success).toBe(false);
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["videooutput", "video\u0007output"])).success).toBe(false);
    // Canonically equivalent spellings render as the same label:
    // composed vs decomposed accent, and Hangul jamo vs syllable.
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["caf\u00e9_output", "cafe\u0301_output"])).success).toBe(false);
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["\u1100\u1161_output", "\uac00_output"])).success).toBe(false);
    // A genuinely different accented dimension stays distinct.
    expect(providerDisplaySchema.safeParse(
      makeDisplay(["cafe_output", "caf\u00e9_output"])).success).toBe(true);
  });
});
