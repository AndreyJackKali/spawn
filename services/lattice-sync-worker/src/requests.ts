/** Cloudflare's free plan allows 50 requests per run, and every redirect that is followed counts as one more. */
export const RUN_REQUESTS = 50;
/** Most redirects followed for one download. github.com can redirect twice. */
export const MAX_REDIRECTS = 2;

export type Send = (url: string, init?: RequestInit) => Promise<Response>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = ["authorization", "proxy-authorization", "cookie"];

export const isRedirect = (res: Response): boolean =>
  REDIRECT_STATUSES.has(res.status) && (res.headers.get("location")?.trim().length ?? 0) > 0;

const isHttps = (url: string): boolean => {
  const parsed = URL.parse(url);
  return parsed !== null && parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
};

function stripSensitiveHeaders(init: RequestInit): RequestInit {
  if (!init.headers) return init;
  const headers = new Headers(init.headers);
  for (const name of SENSITIVE_HEADERS) headers.delete(name);
  return { ...init, headers };
}

/** Sends the requests of one run and counts each one that really goes out. */
export class RequestBudget {
  constructor(public left: number = RUN_REQUESTS) {}

  /** One request. A redirect is not followed: the caller gets the 3xx answer, which is not `ok`. */
  readonly send: Send = async (url, init) => {
    if (this.left <= 0) throw new Error("The run has no requests left");
    this.left--;
    return fetch(url, { ...init, redirect: "manual" });
  };

  /** A GET without credentials that may follow MAX_REDIRECTS redirects, each to a URL that `allowed` accepts. */
  async download(url: string, init: RequestInit = {}, allowed: (url: string) => boolean = isHttps): Promise<Response> {
    let reqInit = init;
    for (let followed = 0; ; followed++) {
      const res = await this.send(url, reqInit);
      if (!isRedirect(res) || followed === MAX_REDIRECTS) return res;
      const parsedNext = URL.parse(res.headers.get("location")!, url);
      const next = parsedNext?.href;
      if (!next || !allowed(next)) return res;
      if (parsedNext.origin !== URL.parse(url)?.origin) reqInit = stripSensitiveHeaders(reqInit);
      await res.body?.cancel();
      url = next;
    }
  }
}
