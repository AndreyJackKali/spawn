import { describe, expect, it } from "vitest";
import { openGame } from "../src/game-repo";
import { buildCommit, buildPackfile, buildTree, FLUSH_PKT, gitObjectSha, pktLine } from "../src/git-http";

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function toBody(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function mockGitSend() {
  const enc = new TextEncoder();
  const yardIndex = enc.encode("export const YARD_INDEX = {};\n");
  const idxSha = gitObjectSha("blob", yardIndex);
  const rootTree = buildTree([{ mode: "100644", name: "yardIndex.js", sha: idxSha }]);
  const treeSha = gitObjectSha("tree", rootTree);
  const commit = buildCommit(treeSha, "0".repeat(40), "init");
  const commitSha = gitObjectSha("commit", commit);
  const pack = buildPackfile([
    { type: "commit", data: commit },
    { type: "tree", data: rootTree },
    { type: "blob", data: yardIndex },
  ]);
  const pushed: Uint8Array[] = [];
  const send = async (url: string, init?: RequestInit) => {
    if (url.includes("/info/refs?service=git-upload-pack")) {
      return new Response(toBody(concat([pktLine(`${commitSha} refs/heads/main\0ofs-delta\n`), FLUSH_PKT])), { status: 200 });
    }
    if (url.endsWith("/git-upload-pack")) {
      const sideband = new Uint8Array(pack.byteLength + 1);
      sideband[0] = 1;
      sideband.set(pack, 1);
      const len = (sideband.byteLength + 4).toString(16).padStart(4, "0");
      return new Response(toBody(concat([enc.encode(len), sideband, FLUSH_PKT])), { status: 200 });
    }
    if (url.endsWith("/git-receive-pack")) {
      pushed.push(new Uint8Array(await new Response(init?.body).arrayBuffer()));
      return new Response(toBody(concat([pktLine("unpack ok\n"), pktLine("ok refs/heads/main\n"), FLUSH_PKT])), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { send, pushed };
}

describe("openGame commit path validation", () => {
  it("rejects empty, nested, traversal, .git, and NUL-byte paths before pushing", async () => {
    const { send, pushed } = mockGitSend();
    const game = await openGame({ SPAWN_GIT_URL: "https://git.example/repo.git" }, send);
    for (const badPath of ["", "yard/", "foo/bar.js", "yard/nested/a.js", "..", "yard/..", "yard/.", ".git", "yard/a\x00b.js"]) {
      await expect(game.commit(new Map([[badPath, "x"]]), "bad")).rejects.toThrow(/Invalid commit path/);
    }
    expect(pushed.length).toBe(0);
  });
});
