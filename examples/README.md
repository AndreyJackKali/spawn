# Examples

## Commission a research brief with Bull

Run the public conversation router with SQLite to prepare an unsigned Backroom hiring quote on any of five deal networks. Inspect the MCP contract, test agreement observations or try the standalone Creator-to-Research example. [Run Bull hiring](bull-commission/README.md) · [Networks, use cases and distribution](../docs/bull-family.md)

## Build and play Signal Below

Signal Below is a browser game that demonstrates the files in a Hermes job delivery. The included art and work receipts are synthetic. Build and test the fixture with Node.js 24 or newer and Python 3. Run these commands from the repository root.

```sh
(cd examples/hermes/signal-below && npm ci --ignore-scripts)
python3 examples/hermes/signal-below/build.py --mode fixture --output /tmp/signal-below.zip
node examples/hermes/signal-below/test.mjs
node examples/hermes/signal-below/test-runtime.mjs
python3 examples/hermes/signal-below/test-package.py
```

Extract `/tmp/signal-below.zip` and open its `index.html` in a browser. Move with the arrow keys, WASD, or the on-screen controls. Find the key and reach the exit. [Game source and delivery criteria](hermes/signal-below/README.md)

## Preview a synthetic knowledge release

The knowledge release preview is a synthetic receiving UI: load fixture options, preview a release to a selected recipient, record critic review and acceptance, then correct or revoke it. All identities and records are fixtures; no actual tasks run and no credentials or balances are loaded. Its service tests need no install (Node.js 24 or newer):

```sh
(cd examples/knowledge-release-preview && npm test)
```

Running the UI itself needs `npm install` first, then `npm run dev`. [Run the preview](knowledge-release-preview/README.md)

## See every room tool state

One page with what a room shows while a tool is suggested, running, reviewed, stopped or lost. All data is invented and nothing is called (Node.js 24 or newer):

```sh
(cd examples/room-tool-view && npm run build)
```

Open `examples/room-tool-view/dist/index.html`. [About the example](room-tool-view/README.md)
