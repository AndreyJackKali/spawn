import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkMarketsBoundary, marketFiles } from "../src/trading/offline-boundary.mjs";
const sources = Object.fromEntries(marketFiles.map(path => [path,readFileSync(new URL("../src/" + path, import.meta.url),"utf8")]));
describe("offline markets authority boundary", () => {
  it("closes the deterministic kernel import graph without signing, transport or execution modules", () => {
    expect(checkMarketsBoundary(sources).length).toBeGreaterThan(0);
  });
  it("rejects live and network escape paths", () => {
    for (const injected of ['import {sign} from "../wallet/signer";','import("node:net");','fetch("https://example.invalid");','process.env.LIVE_KEY;','sendTransaction({});',
      // A comment between the token and its parenthesis (or the dot in
      // process.env) is whitespace to the parser, not a different call.
      'import/*c*/("node:net");','fetch/*c*/("https://example.invalid");','fetch//c\n("https://example.invalid");',
      'process/*c*/./*c*/env.LIVE_KEY;','eval/*c*/("1");','new/*c*/Function/*c*/("return 1")();',
      'sendTransaction/*c*/({});','import/*c*/"../wallet/signer";','fetch//c\r("https://example.invalid");','fetch//c\u2028("https://example.invalid");','fetch//c\u2029("https://example.invalid");','eval//c\r("1");',
      // An optional chain reaches the same authority as the plain call,
      // and bare Function(code) compiles code like new Function(code).
      'fetch?.("https://example.invalid");','fetch ?. ("https://example.invalid");','eval?.("1");',
      'require?.("node:net");','process?.env.LIVE_KEY;','sendTransaction?.({});',
      'Function("return 1")();','Function?.("return 1")();',
      // A unicode escape in an identifier is the same identifier, and
      // bracket access reaches the same authority as the dotted spelling.
      'f\\u0065tch("https://example.invalid");','\\u0066etch("https://example.invalid");',
      'f\\u{65}tch("https://example.invalid");','ev\\u0061l("1");',
      'proc\\u0065ss.e\\u006ev.LIVE_KEY;','sendTrans\\u0061ction({});',
      'new F\\u0075nction("return 1")();','globalThis["fetch"]("https://example.invalid");',
      "globalThis['eval']('1');",'globalThis[`fetch`]("https://example.invalid");',
      'globalThis["f\\u0065tch"]("https://example.invalid");','process["env"].LIVE_KEY;',
      'process?.["env"].LIVE_KEY;',
      // A hex escape in the bracket string decodes to the same property
      // name as the unicode escape: "\x66etch" is "fetch".
      'globalThis["\\x66etch"]("https://example.invalid");',
      "globalThis['\\x66\\x65\\x74\\x63\\x68']('https://example.invalid');",
      'globalThis[`\\x65val`]("1");','process["\\x65nv"].LIVE_KEY;',
      'navigator["send\\x42eacon"]("https://example.invalid",data);',
      '(0,eval)("1");','(fetch)("https://example.invalid");',
      'fetch.call(null,"https://example.invalid");','eval.apply(null,["1"]);',
      'sendTransaction.call(null,{});',"process['env'].LIVE_KEY;",
      'Function.call(null,"return 1")();','require.call(null,"node:net");',
      // Bracket access spells the invocation suffix too, with either quote,
      // a template literal, an optional chain, or an escaped suffix name.
      'fetch["call"](null,"https://example.invalid");',"eval['apply'](null,['1']);",
      'fetch[`call`](null,"https://example.invalid");',
      'globalThis["fetch"]["call"](null,"https://example.invalid");',
      'sendTransaction?.["call"](null,{});','Function["bind"](null,"return 1")();',
      'fetch["c\\u0061ll"](null,"https://example.invalid");',
      // Constructors that open a network channel or run other code, and
      // sendBeacon's fire-and-forget POST, are the same transport/code
      // authority as fetch/eval under quieter names.
      'new EventSource("https://example.invalid");','new Worker("https://example.invalid/x.js");',
      'new SharedWorker("https://example.invalid/x.js");','new/*c*/EventSource/*c*/("https://example.invalid");',
      'navigator.sendBeacon("https://example.invalid",data);','globalThis["EventSource"]("https://example.invalid");',
      'navigator["sendBeacon"]("https://example.invalid",data);',
      // A tagged template calls the tag with the template-strings array,
      // which coerces to the URL/body string for fetch and Function.
      'fetch`https://example.invalid`;','Function`return 1`;',
      '({}).constructor.constructor("return fetch")()("https://example.invalid");',
      'const F = (() => {}).constructor("return 1");',
      'x["constructor"]["constructor"]("return 1")();',
      'x?.constructor?.("return 1");',
      // A member prefix or grouping reaches the same constructor.
      'new globalThis.WebSocket("wss://example.invalid");',
      'new window.EventSource("https://example.invalid");',
      'new globalThis.Worker("https://example.invalid/x.js");',
      'new self.XMLHttpRequest();','new globalThis?.SharedWorker("https://example.invalid/x.js");',
      'new (WebSocket)("wss://example.invalid");','new ((Worker))("https://example.invalid/x.js");',
      'new /*c*/ ( /*c*/ EventSource /*c*/ ) ("https://example.invalid");',
      'new (SharedWorker)("https://example.invalid/x.js");','new (globalThis.Worker)("https://example.invalid/x.js");',
      'globalThis["fetch"]`https://example.invalid`;','eval`1`;',
      // Grouping parentheses nest, and a grouped callee can still take a
      // `.call` suffix: these invoke the same authority as `(fetch)(url)`.
      '((fetch))("https://example.invalid");','((0,eval))("1");',
      '(fetch).call(null,"https://example.invalid");','((eval)).apply(null,["1"]);',
      // A grouped constructor, and a constructor with no argument list,
      // still open the channel the plain `new WebSocket(url)` does.
      'new (WebSocket)("https://example.invalid");','new ((Worker))("https://example.invalid/x.js");',
      'new WebSocket;']) {
      expect(() => checkMarketsBoundary({...sources,"trading/paper.ts":sources["trading/paper.ts"]+"\n"+injected})).toThrow();
    }
  });
  it("allows longer identifiers that merely contain a banned name", () => {
    for (const injected of ['myfetch("x");','fetch2("x");','fetch\\u0032("x");',
      'obj["fetchCount"]();','obj["\\x66etchCount"]();','process.environment.LIVE_KEY;','const x = ["fetch"];',
      'const same = value.constructor === Array;','const label = "constructor";',
      'value.constructorName.length;','new foo.WebSocketFactory("x");','const ctor = obj.WebSocket;',
      'new (EventSourceFactory)("x");',
      'fetch["callCount"](null);','obj["call"]();',
      'new EventSourceFactory("x");','const worker = makeWorker("x");','obj.sendBeaconCount("x");']) {
      expect(() => checkMarketsBoundary({...sources,"trading/paper.ts":sources["trading/paper.ts"]+"\n"+injected})).not.toThrow();
    }
  });
});
