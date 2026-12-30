import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeModelDesc } from "../lib/studio_client.js";

test("removing a bare URL keeps the surrounding description intact", () => {
  for (const [open, close] of [["(", ")"], ["[", "]"], ["<", ">"]]) {
    const link = open + "https://example.com/docs" + close;
    assert.equal(sanitizeModelDesc("Fast model " + link + " for art"), "Fast model for art");
    assert.equal(sanitizeModelDesc(link, "Default"), "Default");
  }
  assert.equal(sanitizeModelDesc("Fast (details https://example.com/docs) for art"), "Fast (details) for art");
  assert.equal(sanitizeModelDesc("See https://example.com/docs, then draw"), "See, then draw");
  assert.equal(sanitizeModelDesc("https://example.com/docs?", "Default"), "Default");
  assert.equal(sanitizeModelDesc("https://example.com/docs!", "Default"), "Default");
  assert.equal(sanitizeModelDesc("https://example.com/docs? https://example.com/again!", "Default"), "Default");
  assert.equal(sanitizeModelDesc("Enhance() at > 2x"), "Enhance() at > 2x");
});

test("Markdown links and images keep their labels without URL fragments or markers", () => {
  assert.equal(sanitizeModelDesc("[Flux](https://en.wikipedia.org/wiki/Flux_(model)) for art"), "Flux for art");
  assert.equal(sanitizeModelDesc("![badge](https://example.com/icon.png) **Fast**"), "badge Fast");
  assert.equal(sanitizeModelDesc("![](https://example.com/icon.png) Fast"), "Fast");
  assert.equal(sanitizeModelDesc("[Fast](https://example.com/truncated"), "Fast");
  assert.equal(sanitizeModelDesc("[https://example.com](https://example.com)", "Default"), "Default");
});

test("Markdown links keep only the label for angle-delimited destinations", () => {
  assert.equal(sanitizeModelDesc("[Fast](<https://example.com/docs>) for art"), "Fast for art");
  assert.equal(sanitizeModelDesc('[Fast](<https://example.com/a b)> "Docs") for art'), "Fast for art");
});

test("Markdown titles and nested destination parentheses stay out of descriptions", () => {
  for (const title of ['"Documentation"', "'Documentation'", "(Documentation)"]) {
    assert.equal(sanitizeModelDesc(`[Fast](https://example.com/docs ${title}) for art`), "Fast for art");
  }
  assert.equal(sanitizeModelDesc('![Fast](https://example.com/a(b(c)) "Docs (v2)" ) for art'), "Fast for art");
  assert.equal(sanitizeModelDesc('[Fast](https://example.com/a\\)b "A \\"guide\\"") for art'), "Fast for art");
  assert.equal(sanitizeModelDesc('[Fast](https://example.com/docs) "Sketch" for art'), 'Fast "Sketch" for art');
});

test("the description limit reserves the ellipsis without splitting emoji", () => {
  assert.equal(sanitizeModelDesc("a".repeat(70) + "🚀more"), "a".repeat(70) + "…");
  assert.equal(sanitizeModelDesc("a".repeat(69) + "🚀more"), "a".repeat(69) + "🚀…");
  assert.equal(sanitizeModelDesc("a".repeat(70) + "🚀"), "a".repeat(70) + "🚀");
});
