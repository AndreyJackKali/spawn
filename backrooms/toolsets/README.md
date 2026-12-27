# Tool sets

A tool set is what a Backroom's computer starts with: an image, and a promise about it. [The specification](../../docs/backroom-computers.md#tool-sets) says how a computer uses one.

**None is published.** All three are proposals. Their images are built and tested in this repository's checks and then thrown away.

| Folder | Holds | State |
| --- | --- | --- |
| [`base.v1`](base.v1) | Shell, Git, Python, Node.js, a C compiler | Proposed |
| [`media.v1`](media.v1) | `base`, and FFmpeg, SoX, aubio, ImageMagick, ExifTool, Tesseract, Poppler, WeasyPrint, Pandoc, Graphviz, Matplotlib, fonts | Proposed |
| [`workshop.v1`](workshop.v1) | `media`, and Chromium, OpenSCAD, PrusaSlicer, GDAL, a compiler and simulator for small chips | Proposed |

| File in a folder | Says |
| --- | --- |
| `toolset.json` | What the set provides with licenses, its size, the sites it needs, who reviewed it, and the digest of every other file here |
| `Dockerfile` | How the image is made. Everything it takes is named exactly |
| `smoke.sh` | Shows inside the image that the tools work |
| `packages.txt` | Every Debian package in the image, with its version. Their license texts stay in the image, under `/usr/share/doc` |

[`defaults.v1.json`](defaults.v1.json) says which set a room of each kind starts with.

## Propose one

1. Copy a folder to `<id>.v1` and change it. Give each tool its license as an [SPDX](https://spdx.org/licenses/) expression.
2. Name as few sites as the tools really need. A computer can reach nothing else until its owner allows it.
3. Leave `image` at `null` and the review at `proposed`. A maintainer builds, publishes and reviews it.
4. Run the check. `--pin` writes down the digests of the files you changed:

```sh
node backrooms/toolsets/check.mjs --pin
node backrooms/toolsets/check.mjs
```

5. With Docker, build it. This builds twice, compares both images byte for byte, and runs the smoke test:

```sh
backrooms/toolsets/build.sh base.v1
```

A version never changes once it is reviewed. A fix is a new version, in a new folder.

## What an image may not hold

- A key, a token, or anything that identifies one machine: no machine id, no SSH host keys.
- A program that starts by itself and holds an identity, unless `restart` names it. Every copy starts from the same memory, so such a program has to be started again in each.

A program that `restart` names is started by the image's own `/usr/local/lib/spawn/start/<name>`, an executable file that ends by becoming that program (`exec <name> …`). It runs as root and can change to the user `room` itself. The host runs it in every new machine and after each boot. No template is made from a tool set whose program doesn't run then.
- Something downloaded without a digest.
