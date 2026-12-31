import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { noSecrets } from "../src/common";
import { labelledKey, SECRET_PATTERNS } from "../src/secret-patterns.mjs";

// Bodies are derived at run time, so no real-looking key sits in this file.
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const body = (seed: string, length: number, alphabet = LETTERS) => {
  let out = "";
  for (let i = 0; out.length < length; i++)
    for (const byte of createHash("sha256").update(seed + i).digest()) out += alphabet[byte % alphabet.length];
  return out.slice(0, length);
};
const hex = (seed: string, length: number) => body(seed, length, "0123456789abcdef");
const root = new URL("../../../", import.meta.url);

describe("labelledKey", () => {
  it("refuses a labelled random run for services that have no line of their own", () => {
    for (const label of ["apify_api_", "nvapi-", "msy_", "tlk_", "n8n_api_", "brand_new_service_", "sb_secret_", "ak_"])
      for (const length of [24, 32, 48, 64]) {
        let caught = 0;
        for (let seed = 0; seed < 200; seed++)
          if (labelledKey(`use ${label}${body(label + length + seed, length)} here`)) caught++;
        // Two digits are required, so a few short keys without them still pass.
        expect(caught, `${label}${length}`).toBeGreaterThan(length < 32 ? 160 : 180);
      }
  });

  it("passes the public ids, hashes and addresses SPAWN text is full of", () => {
    for (let seed = 0; seed < 300; seed++) {
      const s = String(seed);
      for (const text of [
        "token-" + body(s, 44, BASE58), "solana:" + body(s, 44, BASE58), body(s, 88, BASE58),
        "https://pump.fun/coin/" + body(s, 44, BASE58), "room_" + body(s, 32), "external_installation_" + hex(s, 32),
        "sha256:" + hex(s, 64), "0x" + hex(s, 40), "sha512-" + createHash("sha512").update(s).digest("base64"),
        `${hex(s, 8)}-${hex(s + "a", 4)}-4${hex(s + "b", 3)}-a${hex(s + "c", 3)}-${hex(s + "d", 12)}`,
      ]) expect(labelledKey(`see ${text} now`), text).toBeNull();
    }
  });

  it("passes ordinary names, versions, dates and code", () => {
    for (const text of [
      "live_market_notes_for_traders_weekly", "md-morning-market-notes-for-traders", "cal_weekly_planning_room_for_agents",
      "spawn-room-template-v2-beta-2026-12-20", "claude-opus-5-5-20261101", "llama-4-maverick-17b-128e-instruct-fp8",
      "tx.maxPriorityFeePerGasInWeiForBase", "codec.decodeCanonicalKnowledgeReleaseSelection", "NATIVE_ADMISSION_RECOVERY_MISMATCH",
    ]) expect(labelledKey(text), text).toBeNull();
  });

  it("stays fast on long hostile text", () => {
    for (const text of ["a".repeat(60_000), "a-".repeat(30_000), "A1b2".repeat(15_000), "a.".repeat(30_000)]) {
      const started = performance.now();
      labelledKey(text);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});

describe("SECRET_PATTERNS", () => {
  it("covers shapes the general rule cannot see, in noSecrets too", () => {
    for (const key of [
      "AKID" + body("a", 32), "dapi" + hex("b", 32), "SK" + hex("c", 32), "LTAI" + body("d", 20), "v2x" + hex("e", 64),
      "eyJrIjoi" + body("grafana", 70),
      "nsec1" + body("f", 58, "qpzry9x8gf2tvdw0s3jn54khce6mua7l"), "suiprivkey1" + body("g", 58, "qpzry9x8gf2tvdw0s3jn54khce6mua7l"),
      "00" + body("okta", 40),
      "xprv" + body("h", 107, BASE58), hex("i", 32) + "-us12", "rubygems" + hex("j", 48),
      "fmu1-" + body("k", 36), "pit-" + "01234567-89ab-cdef-0123-456789abcdef", "pat-" + "na1-" + "01234567-89ab-cdef-0123-456789abcdef",
      "sk_" + "sbox_" + body("l", 27, "abcdefghijklmnopqrstuvwxyz234567"), "sk_" + "test_" + "01234567-89ab-cdef-0123-456789abcdef",
      "00D" + body("m", 12) + "!" + body("n", 48), "S" + "a1B2c3D4e-" + "f5G6h7I8j9-" + "k0L1m2N3o4",
      "cnvca" + "aB1c".repeat(8), "AQVN" + body("o", 36), "EAACEdEose0cBA" + body("p", 40),
      "1//0" + body("k", 50),
      "GOCSPX-" + body("goc1", 28),
      "GOCSPX-" + body("goc2", 26, "abcdefghijklmnopqrstuvwxyz") + "_-",
      "secret-live-" + hex("l", 8) + "-" + hex("m", 4) + "-4" + hex("n", 3) + "-a" + hex("o", 3) + "-" + hex("p", 12),
      "sec-c-" + hex("q", 8) + "-" + hex("r", 4) + "-4" + hex("s", 3) + "-a" + hex("t", 3) + "-" + hex("u", 12),
      "amzn.mws." + hex("mws", 8) + "-" + hex("mwsa", 4) + "-4" + hex("mwsb", 3) + "-a" + hex("mwsc", 3) + "-" + hex("mwsd", 12),
      "RGAPI-" + hex("ri", 8) + "-" + hex("ri2", 4) + "-4" + hex("ri3", 3) + "-a" + hex("ri4", 3) + "-" + hex("ri5", 12),
      "token-" + body("rn", 5, "abcdefghijklmnopqrstuvwxyz0123456789") + ":" + body("rn2", 54),
      "_|WARNING:-DO-NOT-SHARE-THIS.--Sharing-this-will-allow-someone-to-log-in-as-you-and-to-steal-your-ROBUX-and-items.|_" + body("rb", 60),
      "A3-" + body("op", 32, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789").replace(/(.{6})(.{6})(.{5})(.{5})(.{5})(.{5})/, "$1-$2-$3-$4-$5-$6"),
      "PVEAPIToken=root@pam!monitoring=" + hex("px", 8) + "-" + hex("px2", 4) + "-4" + hex("px3", 3) + "-a" + hex("px4", 3) + "-" + hex("px5", 12),
    ]) {
      expect(SECRET_PATTERNS.some((pattern) => pattern.test(`key ${key} end`)), key.slice(0, 8)).toBe(true);
      expect(noSecrets(`key ${key} end`), key.slice(0, 8)).toBe(false);
    }
  });

  it("passes ordinary words with the same outline", () => {
    for (const text of [
      "Submission-management-department", "pit-stop-2026", "pat-on-the-back", "sk_test_placeholder", "cnvcatalogue_of_public_rooms",
      "GOCSPX-" + "a".repeat(27), "GOCSPX-" + "a".repeat(29), "gocspx-" + "a".repeat(28),
    ])
      expect(SECRET_PATTERNS.find((pattern) => pattern.test(text)), text).toBeUndefined();
  });

  it("never matches a Solana address or signature", () => {
    for (let seed = 0; seed < 2_000; seed++)
      for (const length of [44, 88]) {
        const text = body("address" + seed, length, BASE58);
        expect(SECRET_PATTERNS.find((pattern) => pattern.test(text)), text).toBeUndefined();
      }
  });

  it("stays fast on long hostile text, in noSecrets too", () => {
    for (const unit of ["KEY-", "KEY_", "st.", "prd:", "sbx:", "xaat-", "BSA-", "fnA_", "perm:a.", "dev:a-", "-----BEGIN ", "a1-", "0f", "eyJ", "cloudinary://1"]) {
      const text = unit.repeat(Math.ceil(60_000 / unit.length));
      for (const pattern of SECRET_PATTERNS) {
        const started = performance.now();
        pattern.test(text);
        expect(performance.now() - started, `${pattern} on ${unit}`).toBeLessThan(500);
      }
    }
  });

  it("holds each pattern once, without the stateful g or y flags", () => {
    const sources = SECRET_PATTERNS.map(String);
    expect(new Set(sources).size).toBe(sources.length);
    for (const pattern of SECRET_PATTERNS) expect(pattern.flags).not.toMatch(/[gy]/);
  });

  it("is the only copy: the checkers import it", () => {
    for (const file of ["backrooms/check.mjs", "mods/check.mjs", "connectors/check-connector.mjs"]) {
      const source = readFileSync(new URL(file, root), "utf8");
      expect(source).toContain("protocol/spawn-backend/src/secret-patterns.mjs");
      expect(SECRET_PATTERNS.map(String).filter((pattern) => source.includes(pattern)), file).toEqual([]);
    }
  });
});
