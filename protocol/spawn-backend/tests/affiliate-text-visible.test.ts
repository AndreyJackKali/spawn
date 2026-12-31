import { describe, expect, it } from "vitest";
import {
  affiliateCreativeCommand,
  affiliateCreativeFingerprint,
  type AffiliateCreativeCommand,
} from "../../src/api/affiliateExecutionSchemas";

const digest = `sha256:${"a".repeat(64)}`;
const validCommand: AffiliateCreativeCommand = {
  campaign_revision: 1,
  campaign_definition_hash: digest,
  expected_room_revision: 2,
  creative: {
    name: "Launch clip",
    hook: "See how it works",
    visual_direction: "Clean studio framing",
    call_to_action: "Try it today",
    claim_ids: ["claim_1"],
    reference_pattern: null,
  },
  generation: {
    recipe_id: "recipe_1",
    role_id: "role_1",
    reference_artifact_id: null,
  },
  disclosure: "Sponsored partner creative",
  audio: "source",
};

describe("affiliate creative text must be visible", () => {
  it("accepts visible disclosure and hook text", () => {
    expect(affiliateCreativeCommand.safeParse(validCommand).success).toBe(true);
  });

  it("rejects a control-only disclosure", () => {
    const parsed = affiliateCreativeCommand.safeParse({
      ...validCommand,
      disclosure: "\u0007",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects an annotation-only disclosure", () => {
    const parsed = affiliateCreativeCommand.safeParse({
      ...validCommand,
      disclosure: "\uFFF9",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a control-only hook", () => {
    const parsed = affiliateCreativeCommand.safeParse({
      ...validCommand,
      creative: { ...validCommand.creative, hook: "\u0000\u0007" },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects bidi, control and lone-surrogate characters embedded in visible text", () => {
    // Each value contains plenty of visible text, so the blank-rendering
    // guard alone accepts it; the embedded character is what must refuse.
    for (const disclosure of [
      "Sponsored\u202E partner creative",
      "Sponsored\u2066 partner creative",
      "Sponsored\u0007 partner creative",
      "Sponsored\u0085 partner creative",
      "Sponsored\uD800 partner creative",
    ]) {
      expect(
        affiliateCreativeCommand.safeParse({ ...validCommand, disclosure })
          .success,
      ).toBe(false);
    }
    expect(
      affiliateCreativeCommand.safeParse({
        ...validCommand,
        creative: { ...validCommand.creative, name: "Launch\u202Eclip" },
      }).success,
    ).toBe(false);
  });

  it("rejects noncharacters, alone or embedded in visible text", () => {
    // A noncharacter (U+FDD0-U+FDEF, U+xFFFE/U+xFFFF on every plane) has
    // no glyph: alone it renders as an empty disclosure, embedded it
    // makes distinct stored text display identically.
    for (const disclosure of [
      "\uFDD0",
      "\uFFFE",
      "Sponsored\uFDEF partner creative",
      "Sponsored\u{1FFFE} partner creative",
    ]) {
      expect(
        affiliateCreativeCommand.safeParse({ ...validCommand, disclosure })
          .success,
      ).toBe(false);
    }
    expect(
      affiliateCreativeCommand.safeParse({
        ...validCommand,
        creative: { ...validCommand.creative, name: "Launch\u{10FFFF}clip" },
      }).success,
    ).toBe(false);
  });

  it("accepts ordinary prose whitespace in visible text", () => {
    const parsed = affiliateCreativeCommand.safeParse({
      ...validCommand,
      creative: {
        ...validCommand.creative,
        visual_direction: "Clean studio framing.\n\tSecond line.",
      },
    });
    expect(parsed.success).toBe(true);
  });
});

describe("affiliate creative private-use text (#4123)", () => {
  const codePoints = [0xE000, 0xF8FF, 0xF0000, 0xFFFFD, 0x100000, 0x10FFFD];
  it.each(codePoints)("rejects category Co code point %s on every creative field", cp => {
    const character = String.fromCodePoint(cp);
    for (const value of [character, "Reviewed " + character + " text"]) {
      const commands = [
        { ...validCommand, disclosure: value },
        { ...validCommand, creative: { ...validCommand.creative, name: value } },
        { ...validCommand, creative: { ...validCommand.creative, hook: value } },
        { ...validCommand, creative: { ...validCommand.creative, visual_direction: value } },
        { ...validCommand, creative: { ...validCommand.creative, call_to_action: value } },
        { ...validCommand, creative: { ...validCommand.creative,
          reference_pattern: { reference_id: "ref_1", summary: value } } },
      ];
      for (const command of commands) {
        expect(affiliateCreativeCommand.safeParse(command).success).toBe(false);
        expect(() => affiliateCreativeFingerprint("room_1", "campaign_1", command)).toThrow();
      }
    }
  });

  it("retains ordinary multilingual prose, script shaping and fingerprint stability", () => {
    const command: AffiliateCreativeCommand = {
      ...validCommand,
      disclosure: "Sponsored partner creative",
      creative: {
        ...validCommand.creative,
        name: "Café \u{1F680}",
        visual_direction: "First line\n\tSecond line",
        hook: "می\u200cخواهم",
        reference_pattern: { reference_id: "ref_1", summary: "Original visual reference" },
      },
    };
    const parsed = affiliateCreativeCommand.safeParse(command);
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error("ordinary text refused");
    expect(parsed.data).toEqual(command);
    expect(affiliateCreativeFingerprint("room_1", "campaign_1", command))
      .toBe(affiliateCreativeFingerprint("room_1", "campaign_1", parsed.data));
  });
});
