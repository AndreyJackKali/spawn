// A browser reduced to what the protocol depends on: one cookie jar per host,
// top-level redirects, consent forms and the guest page's own requests.
import assert from "node:assert/strict";

export function createVisitor(sites) {
  const jars = new Map();
  const jar = (origin) => jars.get(origin) ?? jars.set(origin, new Map()).get(origin);
  async function send(url, init = {}) {
    const { origin } = new URL(url);
    const site = sites[origin];
    assert.ok(site, "the visitor was sent to an unknown site: " + origin);
    const cookie = [...jar(origin)].map((pair) => pair.join("=")).join("; ");
    const response = await site(url, { ...init, headers: { ...init.headers, ...(cookie ? { cookie } : {}) } });
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0].split(/=(.*)/s);
      if (/Max-Age=0(?:;|$)/.test(line)) jar(origin).delete(name);
      else jar(origin).set(name, value);
    }
    return response;
  }
  // Follow redirects like a tab. Every address that the tab showed is kept.
  async function open(url, init) {
    const trail = [url];
    for (let hops = 0; hops < 10; hops++) {
      const response = await send(url, init);
      if (response.status !== 303) {
        const text = await response.text();
        return {
          url,
          trail,
          status: response.status,
          text,
          title: /<h1>(.*?)<\/h1>/.exec(text)?.[1],
          async press(action) {
            const nonce = /name="nonce" value="([\w-]{43})"/.exec(text)?.[1];
            assert.ok(nonce && text.includes(`value="${action}"`), "no such button: " + action);
            const { origin } = new URL(url);
            return open(origin + "/xwib/action", {
              method: "POST",
              headers: { origin, "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ nonce, action }).toString(),
            });
          },
        };
      }
      url = new URL(response.headers.get("location"), url).href;
      init = undefined;
      trail.push(url);
    }
    throw Error("redirect loop");
  }
  const room = (page) => {
    const { origin, pathname, searchParams } = new URL(page.url);
    assert.equal(pathname, "/world/portal");
    const visit = searchParams.get("visit");
    return async (action, generation) => {
      const response = await send(origin + "/xwib/v1/session", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ visit, action, generation }),
      });
      return { status: response.status, ...(await response.json()) };
    };
  };
  return { open, send, room, forget: (origin) => jars.delete(origin) };
}
