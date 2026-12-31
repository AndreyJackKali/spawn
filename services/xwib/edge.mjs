// A separate service binding keeps portal records and partner credentials off
// the normal application worker. No service or registry is enabled by default.
export async function portalResponse(request, env, path) {
  const scrub = () =>
    new Response(null, {
      status: 303,
      headers: {
        location: "/world/portal",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  const arriving = path === "/xwib/arrive" && request.method === "GET";
  const closed = (status) =>
    arriving ? scrub() : new Response(null, { status, headers: { "cache-control": "no-store" } });
  const standalone =
    env.XWIB_PREVIEW === "1" &&
    path === "/world/portal" &&
    new URL(request.url).search === "?mode=preview";
  if (!env.XWIB?.fetch && !standalone) return closed(404);
  if (path === "/world/portal") {
    if (!["GET", "HEAD"].includes(request.method)) return closed(405);
    const asset = await env.ASSETS.fetch(
      new Request(new URL("/", request.url), { method: request.method }),
    );
    const headers = new Headers(asset.headers);
    headers.set("referrer-policy", "no-referrer");
    headers.set(
      "content-security-policy",
      "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; frame-src 'self'; connect-src 'self'",
    );
    headers.set("cache-control", "private, no-store");
    headers.set("x-robots-tag", "noindex");
    return new Response(asset.body, { status: asset.status, headers });
  }
  const headers = new Headers();
  for (const key of ["origin", "content-type", "content-length"]) {
    if (request.headers.has(key)) headers.set(key, request.headers.get(key));
  }
  // Only for rate limits. The broker never stores it, and a caller cannot set it
  // because these headers start empty.
  const client = request.headers.get("cf-connecting-ip");
  if (client) headers.set("x-xwib-client", client);
  // Keep first-party account cookies and unrelated authorizations out.
  const starting = path === "/xwib/start";
  if (path === "/xwib/v1/session" || arriving || starting) {
    const params = new URL(request.url).searchParams;
    const cookies = (request.headers.get("cookie") || "")
      .split(";")
      .map((c) => c.trim())
      .filter((c) => {
        const match = /^__Host-xwib-(init-)?([a-zA-Z0-9_-]{43})=/.exec(c);
        if (!match) return false;
        if (arriving) return match[2] === params.get(match[1] ? "state" : "visit");
        return Boolean(match[1]) === starting;
      });
    if (cookies.length) headers.set("cookie", cookies.join("; "));
  } else if (
    /^\/xwib\/v1\/(?:prepare|abort|status|redeem)$/.test(path) &&
    request.headers.has("authorization")
  ) {
    headers.set("authorization", request.headers.get("authorization"));
  }
  try {
    const response = await env.XWIB.fetch(new Request(request, { headers, redirect: "manual" }));
    if (arriving && response.status !== 303) return scrub();
    return response;
  } catch {
    return closed(503);
  }
}
