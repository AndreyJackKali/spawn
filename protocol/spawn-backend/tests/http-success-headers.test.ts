import { describe, expect, it } from "vitest";
import { success } from "../src/http";

describe("success response headers", () => {
  it("sends headers passed as an array of pairs", () => {
    const res = success({ ok: true }, 200, [["x-room", "abc"]]);
    expect(res.headers.get("x-room")).toBe("abc");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("sends headers passed as a Headers instance", () => {
    const res = success({ ok: true }, 201, new Headers({ "x-room": "def" }));
    expect(res.status).toBe(201);
    expect(res.headers.get("x-room")).toBe("def");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps a caller-set cache policy in any header form", () => {
    const res = success({ ok: true }, 200, [["Cache-Control", "private"]]);
    expect(res.headers.get("cache-control")).toBe("private");
  });

  it("preserves Headers instances, header tuples, and explicit cache-control on 204/205/304 null-body responses", () => {
    for (const status of [204, 205, 304]) {
      const fromHeaders = success(null, status, new Headers({ "x-etag": "v1", "cache-control": "public, max-age=60" }));
      expect(fromHeaders.status).toBe(status);
      expect(fromHeaders.body).toBeNull();
      expect(fromHeaders.headers.get("x-etag")).toBe("v1");
      expect(fromHeaders.headers.get("cache-control")).toBe("public, max-age=60");

      const fromTuples = success(null, status, [["x-trace", "abc"]]);
      expect(fromTuples.headers.get("x-trace")).toBe("abc");
      expect(fromTuples.headers.get("cache-control")).toBe("no-store");
    }
  });
});
