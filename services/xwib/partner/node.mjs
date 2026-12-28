// Mount the portal on Node's own server, or on Express before any body parser.
import { Readable } from 'node:stream';

export function nodeListener(portal, origin) {
  const host = new URL(origin).host;
  return async (req, res) => {
    try {
      // Express strips a mount path from url and keeps the whole one here.
      const path = req.originalUrl ?? req.url;
      if (!path.startsWith('/')) return void res.writeHead(400).end();
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string' && !name.startsWith(':')) headers.set(name, value);
      }
      headers.set('host', host);
      // The address comes from your settings, never from a forwarded header.
      const response = await portal.fetch(new Request(origin + path, {
        headers, method: req.method,
        ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Readable.toWeb(req), duplex: 'half' }),
      }));
      res.statusCode = response.status;
      for (const [name, value] of response.headers) if (name !== 'set-cookie') res.setHeader(name, value);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) res.setHeader('set-cookie', cookies);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(500, { 'cache-control': 'no-store' });
      res.end('Visit service unavailable');
    }
  };
}
