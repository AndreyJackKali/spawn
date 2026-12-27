# Third-party notices for the XWIB guest portal

The partner kit, edge handler and broker have no npm runtime dependencies. The sample room uses original SVG and CSS. No third-party models, images, audio, fonts or browser binaries are checked in.

## Client build

The example browser bundle includes React 19.3.0, React DOM 19.3.0 and Scheduler 0.28.0 from the React project. Retain their MIT notice with any redistributed build.

```text
MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Development and local testing

These packages are installed by npm for development. The [lockfile](package-lock.json) records the full dependency tree with package licenses, platform-specific binaries, versions and integrity hashes. All dependencies retain their original terms.

| Direct dependency | License | Purpose |
| --- | --- | --- |
| @playwright/test 1.63.0 | Apache-2.0 | Local browser checks and interactive example |
| @types/react and @types/react-dom 19.3.0 | MIT | Client declarations |
| esbuild 0.28.2 | MIT | Bundle the example and local Worker |
| Miniflare 5.20261217.1 | MIT | Local service and SQLite Durable Object simulation |
| TypeScript 7.0.2 | Apache-2.0 | Static checks |

Miniflare runs workerd 1.20261217.1 (Apache-2.0) and installs sharp 0.35.5 (Apache-2.0). Optional native packages include libvips (LGPL-3.0-or-later). They are used locally and excluded from the client bundle and partner kit. Chromium and OpenSSL are supplied separately by the developer.
