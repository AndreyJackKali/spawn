import { afterEach, describe, expect, it, vi } from "vitest";
import { isRedirect, RequestBudget } from "../src/requests";

describe("RequestBudget and redirect handling", () => {
  afterEach(() => vi.restoreAllMocks());

  it("treats only RFC 9110 redirect statuses with non-empty Location as redirects", () => {
    for (const status of [301, 302, 303, 307, 308]) {
      expect(isRedirect(new Response(null, { status, headers: { location: "https://cdn.example/a" } }))).toBe(true);
    }
    expect(isRedirect(new Response(null, { status: 304, headers: { location: "https://cdn.example/a" } }))).toBe(false);
    expect(isRedirect(new Response(null, { status: 300, headers: { location: "https://cdn.example/a" } }))).toBe(false);
    expect(isRedirect(new Response(null, { status: 302, headers: { location: "   " } }))).toBe(false);
  });

  it("rejects credential-bearing https redirects and strips sensitive headers on cross-origin redirects", async () => {
    const seen: { url: string; auth: string | null; cookie: string | null; accept: string | null }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const h = new Headers(init?.headers);
      seen.push({ url, auth: h.get("authorization"), cookie: h.get("cookie"), accept: h.get("accept") });
      if (url === "https://a.example/start") {
        return new Response(null, { status: 302, headers: { location: "https://b.example/target" } });
      }
      if (url === "https://a.example/userinfo") {
        return new Response(null, { status: 302, headers: { location: "https://user:pass@b.example/secret" } });
      }
      return new Response("ok", { status: 200 });
    });

    const budget = new RequestBudget();
    const res = await budget.download("https://a.example/start", {
      headers: { Authorization: "Bearer secret", Cookie: "sid=1", Accept: "application/octet-stream" },
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      { url: "https://a.example/start", auth: "Bearer secret", cookie: "sid=1", accept: "application/octet-stream" },
      { url: "https://b.example/target", auth: null, cookie: null, accept: "application/octet-stream" },
    ]);

    const credRedirect = await budget.download("https://a.example/userinfo");
    expect(credRedirect.status).toBe(302);
    expect(seen.length).toBe(3);
  });
});
