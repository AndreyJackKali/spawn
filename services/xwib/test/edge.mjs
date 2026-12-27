import { portalResponse } from "../edge.mjs";

// The sample serves only the built client and the portal namespace.
export default {
  fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (
      path === "/world/portal" ||
      path === "/.well-known/xwib-world.json" ||
      path.startsWith("/xwib/")
    ) {
      return portalResponse(request, env, path);
    }
    // The standalone room also backs the discovery document's public fallback.
    if (
      request.method === "GET" &&
      path === "/world" &&
      new URL(request.url).search === "?room=002" &&
      (env.XWIB?.fetch || env.XWIB_PREVIEW === "1")
    ) {
      return new Response(null, {
        status: 303,
        headers: {
          location: "/world/portal?mode=preview",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    }
    if (env.ASSETS && ["/app.js", "/app.css"].includes(path)) {
      return env.ASSETS.fetch(new Request(request.url));
    }
    return new Response(null, { status: 404 });
  },
};
