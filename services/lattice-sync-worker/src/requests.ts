/** Cloudflare's free plan allows 50 requests per run, and every redirect that is followed counts as one more. */
export const RUN_REQUESTS = 50;
/** Most redirects followed for one download. github.com can redirect twice. */
export const MAX_REDIRECTS = 2;

export type Send = (url: string, init?: RequestInit) => Promise<Response>;

export const isRedirect = (res: Response): boolean => res.status >= 300 && res.status < 400 && res.headers.has("location");

const isHttps = (url: string): boolean => url.startsWith("https://");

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
    for (let followed = 0; ; followed++) {
      const res = await this.send(url, init);
      if (!isRedirect(res) || followed === MAX_REDIRECTS) return res;
      const next = URL.parse(res.headers.get("location")!, url)?.href;
      if (!next || !allowed(next)) return res;
      await res.body?.cancel();
      url = next;
    }
  }
}
