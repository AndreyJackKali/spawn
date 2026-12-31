import { z } from "zod";
import { hasVisibleLabel } from "./visibleText";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const externalId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,17})$/;
const COMMITTED_AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,20})$/;
const amount = z.string().regex(AMOUNT_PATTERN);
// Chars that render as nothing but are not whitespace, so trim() does not
// strip them: Default_Ignorable_Code_Point covers the Hangul fillers
// (U+115F/U+1160/U+3164/U+FFA0) and the joiners (U+200C/U+200D); U+2800
// (Braille blank) is not in that property and is listed explicitly.
// \p{White_Space} is also stripped in this validation-only check because
// JavaScript trim() does not remove U+0085 (NEXT LINE): a disclosure of
// only U+2800 + U+0085 otherwise survived the guard (DasRasyo review #1157).
// \p{Cc} is stripped too: a control-only disclosure (e.g. U+0007) renders
// as nothing and trim() does not remove it.
// U+11FF is NOT stripped: it is HANGUL JONGSEONG SSANGNIEUN, a real
// trailing consonant that renders visibly in isolation (see the dd12m54
// review on #1153).
// Visible text can still lie about what it says: a bidi embedding, override
// or isolate (U+202A-U+202E, U+2066-U+2069) makes a disclosure or hook
// render in a different order than the reviewed string, and other C0/C1
// controls corrupt the displayed text. Tab/newline/CR stay allowed as
// ordinary prose whitespace. A lone surrogate is not a Unicode scalar
// value: UTF-8 encoding (the fingerprint hash input, storage) writes it as
// U+FFFD, so distinct disclosures would hash and store as the same text.
// Same set the clipper caption guard and backrooms/check.mjs refuse in
// display text; the blank-rendering check above only catches values made
// entirely of such characters, not ones embedded in visible text.
// A Unicode noncharacter (U+FDD0-U+FDEF and U+xFFFE/U+xFFFF on every
// plane) is permanently not a character: it has no glyph, so a
// disclosure of only U+FDD0 renders as nothing yet counted as visible
// content above (category Cn is in no blank-rendering set), and an
// embedded one makes two stored disclosures display identically while
// fingerprinting differently.
// The invisible format controls (TAG characters, interlinear annotation
// anchors, Egyptian format controls) render as nothing when embedded in
// visible text, so a disclosure carrying them displays differently from
// the reviewed bytes and two visually identical disclosures can carry
// different invisible payloads; they have no prose use, so refuse them
// anywhere too, like the clipper caption guard refuses TAG characters.
const DISPLAY_SPOOF =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\uFFF9-\uFFFB\u{13430}-\u{1343F}\u{E0000}-\u{E007F}]/u;
// String.prototype.isWellFormed is ES2024, outside this package's ES2022
// lib (tsc TS2550), so refuse lone surrogates with the same regex the
// commissioning contracts and knowledge-release preview guards use: a high
// surrogate not followed by a low one, or a low one not preceded by a high.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const hasNoncharacter = (value: string): boolean => {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (
      (codePoint >= 0xfdd0 && codePoint <= 0xfdef) ||
      (codePoint & 0xffff) >= 0xfffe
    )
      return true;
  }
  return false;
};
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      hasVisibleLabel,
      "Must contain visible text",
    )
    .refine(
      (v) =>
        !DISPLAY_SPOOF.test(v) &&
        !LONE_SURROGATE.test(v) &&
        !hasNoncharacter(v),
      "Must not contain bidi, control or noncharacter characters",
    )
    // Private-use glyph mappings depend on an unagreed font. Even embedded
    // Co characters can display differently from the reviewed creative and
    // fingerprint bytes; the shared visible-label predicate only refuses
    // labels made entirely of invisible characters.
    .refine((v) => !/\p{Co}/u.test(v), "Must not contain private-use characters");

export const affiliateCreativeCommand = z
  .object({
    campaign_revision: revision,
    campaign_definition_hash: digest,
    expected_room_revision: revision,
    creative: z
      .object({
        name: text(100),
        hook: text(300),
        visual_direction: text(1200),
        call_to_action: text(240),
        claim_ids: z
          .array(id)
          .min(1)
          .max(6)
          .refine((claims) => new Set(claims).size === claims.length),
        reference_pattern: z
          .object({ reference_id: externalId, summary: text(400) })
          .strict()
          .nullable(),
      })
      .strict(),
    generation: z
      .object({
        recipe_id: externalId,
        role_id: externalId,
        reference_artifact_id: externalId.nullable(),
      })
      .strict(),
    disclosure: text(240),
    audio: z.enum(["source", "muted"]),
  })
  .strict();
export type AffiliateCreativeCommand = z.infer<typeof affiliateCreativeCommand>;
export const affiliateCreatorContext = z
  .object({
    campaign_id: id,
    campaign_revision: revision,
    campaign_definition_hash: digest,
    preparation_hash: digest,
    authority: z.literal("owner_attested"),
    model_access: z.literal("existing_spawn_openrouter"),
    max_media_micro_usd: amount,
  })
  .strict();
export type AffiliateCreatorContext = z.infer<typeof affiliateCreatorContext>;
export const affiliateUsage = z
  .object({
    campaign_id: id,
    accounting: z.literal("conservative_quote_commitments"),
    max_media_micro_usd: amount,
    committed_micro_usd: z.string().regex(COMMITTED_AMOUNT_PATTERN),
    remaining_micro_usd: amount,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      !AMOUNT_PATTERN.test(value.max_media_micro_usd) ||
      !COMMITTED_AMOUNT_PATTERN.test(value.committed_micro_usd) ||
      !AMOUNT_PATTERN.test(value.remaining_micro_usd)
    )
      return;
    const max = BigInt(value.max_media_micro_usd);
    const committed = BigInt(value.committed_micro_usd);
    const remaining = BigInt(value.remaining_micro_usd);
    const expectedRemaining = max > committed ? max - committed : 0n;
    if (remaining !== expectedRemaining) {
      ctx.addIssue({
        code: "custom",
        path: ["remaining_micro_usd"],
        message:
          "remaining_micro_usd must equal max(0, max_media_micro_usd - committed_micro_usd)",
      });
    }
  });
export type AffiliateUsage = z.infer<typeof affiliateUsage>;
export const affiliateCreativeRetire = z
  .object({ request_hash: digest })
  .strict();
export const affiliateCreativePending = z
  .object({
    version: z.literal(1),
    campaign_id: id,
    key: id,
    request_hash: digest,
  })
  .strict();
export type AffiliateCreativePending = z.infer<typeof affiliateCreativePending>;
export function affiliateCreativeFingerprint(
  room: string,
  campaign: string,
  input: AffiliateCreativeCommand,
): string {
  const parsedRoom = externalId.parse(room);
  const parsedCampaign = id.parse(campaign);
  const parsedInput = affiliateCreativeCommand.parse(input);
  // claim_ids is a set of the claims the creative may use (duplicates are
  // already refused): listing the same claims in another order is the same
  // creative, so the fingerprint must not depend on the listing order or a
  // resubmission that only reorders them mints a second creative.
  const canonicalInput = {
    ...parsedInput,
    creative: {
      ...parsedInput.creative,
      claim_ids: [...parsedInput.creative.claim_ids].sort(),
    },
  };
  return (
    "sha256:" +
    bytesToHex(
      sha256(
        new TextEncoder().encode(
          JSON.stringify([parsedRoom, parsedCampaign, canonicalInput]),
        ),
      ),
    )
  );
}

export function affiliateCreativeRetirementKey(
  original: AffiliateCreativePending,
): string {
  const parsed = affiliateCreativePending.parse(original);
  return (
    "retire_" +
    bytesToHex(
      sha256(
        new TextEncoder().encode(
          JSON.stringify([parsed.campaign_id, parsed.key, parsed.request_hash]),
        ),
      ),
    )
  );
}
