// Real HTTPS on several made-up hosts, all on this computer, with a one-day
// certificate. Chromium resolves *.xwib.test here and reaches nothing else.
import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, extname, sep } from "node:path";

const dist = resolve("dist");
const types = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
};
export async function assets(request) {
  const { pathname } = new URL(request.url);
  const path = resolve(
    dist,
    "." + pathname + (pathname.endsWith("/") ? "index.html" : ""),
  );
  if (!path.startsWith(dist + sep)) return new Response(null, { status: 404 });
  try {
    return new Response(await readFile(path), {
      headers: {
        "content-type": types[extname(path)] || "application/octet-stream",
      },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}

export const chromiumOptions = {
  executablePath: process.env.XWIB_CHROMIUM || undefined,
  args: [
    "--host-resolver-rules=MAP *.xwib.test 127.0.0.1",
    "--no-proxy-server",
    "--enable-unsafe-swiftshader",
  ],
};

export async function startHttps() {
  const dir = await mkdtemp(resolve(tmpdir(), "xwib-https-"));
  const key = resolve(dir, "key.pem");
  const cert = resolve(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=*.xwib.test",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const dispatch = new Map();
  const server = createServer(
    { key: await readFile(key), cert: await readFile(cert) },
    async (req, res) => {
      try {
        const origin = "https://" + req.headers.host;
        const handler = dispatch.get(origin);
        if (!handler || !req.url.startsWith("/") || req.url.startsWith("//"))
          return res.writeHead(404).end();
        const request = new Request(origin + req.url, {
          method: req.method,
          headers: req.headers,
          ...(["GET", "HEAD"].includes(req.method)
            ? {}
            : { body: req, duplex: "half" }),
        });
        const response = await handler(request);
        res.statusCode = response.status;
        for (const [k, v] of response.headers)
          if (k !== "set-cookie") res.setHeader(k, v);
        res.setHeader("set-cookie", response.headers.getSetCookie());
        res.end(new Uint8Array(await response.arrayBuffer()));
      } catch {
        res.writeHead(500).end();
      }
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    dispatch,
    port: server.address().port,
    async close() {
      server.close();
      await rm(dir, { force: true, recursive: true });
    },
  };
}
