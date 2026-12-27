# Computer gateway

The only way out of a Backroom's computer. [The specification](../../docs/backroom-computers.md#out-to-the-internet) says why.

**It is being built, and it runs nowhere.** Nothing here was run on a real server.

A computer's own network lets nothing out. virtax makes one exception, for services that run on the server itself. This is that service. It lets the sites through that the Backroom's rules name, and adds keys on the way, so that no key is ever inside a computer.

## Two have to agree

Nothing gets out unless both of these hold for the very machine that calls:

1. **The host opened it**, after it checked the machine and gave it an identity of its own.
2. **SPAWN's lease holds.** It lasts five minutes at most and is renewed by SPAWN.

Who calls is virtax's word, asked anew for each connection. When a permission ends, so does everything that goes on under it. All of this is only in memory: a gateway that starts again is shut until both said so again.

## What a program sees

| It asks for | It gets |
| --- | --- |
| `CONNECT site:443`, through the usual proxy variables | A tunnel, if the site is on the list and the name inside the connection is the same |
| `http://site/…` | The site over plain HTTP, if it is on the list |
| `http://gateway/keys/<name>/…` through the proxy, or the same path at the gateway's own address | The key's site over HTTPS, with the key added, if the key and the path are allowed |
| `http://gateway/` | What it may use right now: names of sites and keys |

A refusal has a code in the header `x-spawn-gateway` and says in a sentence what to do.

- A name that leads to a private, internal or link-local address, or to one of SPAWN's servers, is refused, also when only one of its addresses does. The connection goes to the address that was checked.
- An answer never brings a key back. If the site repeats it, plain, escaped, in hex, in Base64, or with some or all letters percent-encoded, it is cut out. A packed answer can't be checked, so it isn't passed on.
- A redirect goes back to the program, which has to ask again. The key doesn't follow it.
- Only HTTPS to port 443 and HTTP to port 80 get out. A database client that knows no HTTP proxy doesn't.

It logs which computer reached which site and how many bytes went each way. Never a path, a header or a key.

## Parts

| Part | File |
| --- | --- |
| What may be used now, and what is under way | [`src/book.ts`](src/book.ts) |
| Tunnels, plain requests and keys | [`src/proxy.ts`](src/proxy.ts), [`src/hello.ts`](src/hello.ts), [`src/hide.ts`](src/hide.ts) |
| Which addresses are outside, and connecting to one | [`src/address.ts`](src/address.ts), [`src/connect.ts`](src/connect.ts) |
| Who calls | [`src/who.ts`](src/who.ts) |
| What the host tells it, over a socket on the server | [`src/control.ts`](src/control.ts) |

## Check it

Node.js 24 or newer, from this folder:

```sh
npm ci --ignore-scripts
npm run check
```

The tests run real HTTP, TLS and tunnels on one machine. Whose address a caller has is a stand-in: only a real server can show that virtax's answer is right, and that a machine reaches nothing but this.
