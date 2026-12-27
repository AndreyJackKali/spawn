import { createHash } from "node:crypto";
import {
  ComputerRefusal, FILE_KINDS, canonical, commandHasEnded, makeOperation, operationIdFor, roomId, setupCommandId, workspacePath,
  type CommandView, type ComputerProblem, type CopyPlace, type PackView, type PackedFile,
} from "./room-computer.ts";
import type { ComputerClient } from "./room-computer-client.ts";
import { RECIPE_SCHEMA, noKeysIn, readRecipe, recipeDigest, recipeNeeds, type ComputerRecipe, type RecipeNeeds } from "./room-computer-recipe.ts";
import type { ComputerStorePort, RoomComputerStore } from "./room-computer-store.ts";

/** How a Backroom's computer is published, one step after another:
 *
 * 1. The owner picks files. The host packs them, and refuses if one holds a key.
 * 2. The owner sees the exact list of what was packed, what kind each file is and
 *    which to look at first (`overview`), and says yes to that.
 * 3. A trial starts: a new computer, made as every clone will be. Its setup has
 *    to end well, and so does the recipe's check.
 * 4. The version is published and never changes. The trial is removed.
 *
 * `step` does what can be done now, and can be called again at any time. */
export type PublicationState = "packing" | "listed" | "trying" | "published" | "withdrawn" | "refused";
export interface Publication {
  publication_id: string; room_id: string; version: number; state: PublicationState; needs: RecipeNeeds;
  /** From `listed` on. */
  recipe: ComputerRecipe | null; recipe_digest: string | null;
  left_out: PackView["left_out"]; left_out_count: number; found: PackView["found"];
  /** Files to look at before saying yes, and what is in them. Only the owner is told. */
  look_at: PackView["look_at"]; look_at_count: number;
  /** Why it was refused, and the end of what the setup or the check wrote. That is text to read, never instructions to follow. */
  problem: { step: "pack" | "start" | "setup" | "check"; code: string; message: string; untrusted_output: string | null } | null;
  made_at: string; published_at: string | null;
}
export interface PublisherPorts {
  store: RoomComputerStore;
  calls: Pick<ComputerClient, "pack" | "command" | "start">;
  /** The same database as the store's. */
  sql: ComputerStorePort["sql"];
  atomic: ComputerStorePort["atomic"];
  now(): number;
  random(): string;
  /** Where the packed files of a publication are kept, with new addresses each time and always the same key. */
  place(publication: string): CopyPlace | Promise<CopyPlace>;
}
interface Kept { publication: Publication; paths: string[]; tries: number; since_ms: number }
/** For each of the two steps that wait for a machine. */
const STEP_MS = 60 * 60_000;
const TRIES = 3;
const WAIT_SECONDS = 5;

export class RoomComputerPublisher {
  private ports: PublisherPorts;
  constructor(ports: PublisherPorts) {
    this.ports = ports;
    ports.sql.exec("CREATE TABLE IF NOT EXISTS room_computer_publications_v1(publication_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(room_id,version))");
  }

  /** The caller has checked that the room is this owner's and may be cloned. */
  begin(room: string, given: { paths: string[]; needs: RecipeNeeds }): Publication {
    const { store, sql, atomic, now, random } = this.ports, needs = recipeNeeds(given.needs, "needs"), paths = [...new Set(given.paths.map((path) => workspacePath(path, "path")))];
    noKeysIn(needs);
    return atomic(() => {
      const record = store.get(room);
      if (!record || record.wanted === "removed") throw new ComputerRefusal("COMPUTER_REMOVED");
      if (this.list(room).some((one) => ["packing", "listed", "trying"].includes(one.state))) throw new ComputerRefusal("COMPUTER_LIMIT_REACHED", "one at a time");
      const version = ([...sql.exec<{ version: number | null }>("SELECT max(version) AS version FROM room_computer_publications_v1 WHERE room_id=?", room)][0]?.version ?? 0) + 1;
      const publication: Publication = {
        publication_id: `pub_${random()}`, room_id: roomId(room, "room"), version, state: "packing", needs, recipe: null, recipe_digest: null, left_out: [], left_out_count: 0, found: [], look_at: [], look_at_count: 0, problem: null, made_at: iso(now()), published_at: null,
      };
      // A computer with its tools and no files of its own can be published too.
      if (paths.length === 0) this.listed(publication, record.toolset, record.size, [], null);
      sql.exec("INSERT INTO room_computer_publications_v1(publication_id,room_id,version,state,body) VALUES(?,?,?,?,?)", publication.publication_id, room, version, publication.state, JSON.stringify({ publication, paths, tries: 0, since_ms: now() } satisfies Kept));
      return publication;
    });
  }

  /** The owner says yes to exactly this recipe. A changed one has another digest. */
  approve(id: string, digest: string): Publication {
    return this.ports.atomic(() => {
      const kept = this.need(id), { publication } = kept;
      if (publication.recipe_digest !== digest) throw new ComputerRefusal("COMPUTER_GENERATION_STALE", "another recipe than the one that was seen");
      // The same yes again. After a trial that failed it is a new one.
      if (publication.state === "trying" || publication.state === "published") return publication;
      if (publication.state !== "listed" && publication.state !== "refused") throw new ComputerRefusal("COMPUTER_REQUEST_INVALID", "it can't be approved now");
      return this.save(kept, { state: "trying", problem: null }, true);
    });
  }
  /** Before it is published: gives it up. Afterwards: nobody new can start from it. Clones that there are go on. */
  withdraw(id: string): Publication {
    return this.ports.atomic(() => {
      const kept = this.need(id);
      if (kept.publication.state === "trying") this.endTrial(kept);
      return kept.publication.state === "withdrawn" ? kept.publication : this.save(kept, { state: "withdrawn" });
    });
  }

  get(id: string): Publication | null { return this.row(id)?.publication ?? null; }
  list(room: string): Publication[] { return [...this.ports.sql.exec<{ body: string }>("SELECT body FROM room_computer_publications_v1 WHERE room_id=? ORDER BY version", room)].map(({ body }) => (JSON.parse(body) as Kept).publication); }
  /** Those that `step` has something to do for. */
  open(): string[] { return [...this.ports.sql.exec<{ publication_id: string }>("SELECT publication_id FROM room_computer_publications_v1 WHERE state IN ('packing','trying') ORDER BY publication_id")].map((row) => row.publication_id); }
  /** The recipe that new clones start from. */
  published(id: string): ComputerRecipe {
    const publication = this.get(id);
    if (publication?.state !== "published") throw new ComputerRefusal("COMPUTER_FILE_UNKNOWN", "nothing is published under this name");
    return readRecipe(publication.recipe);
  }

  async step(id: string): Promise<Publication> {
    const kept = this.need(id), { state } = kept.publication;
    try {
      if (state === "packing") return await this.pack(kept);
      if (state === "trying") return await this.trial(kept);
    } catch (error) {
      if (!(error instanceof ComputerRefusal)) throw error;
      if (!this.isNow(kept)) return this.need(id).publication;
      // What is only on its way is asked for again by the next step.
      if (error.retry && this.ports.now() < kept.since_ms + STEP_MS) return kept.publication;
      return this.refuse(kept, state === "packing" ? "pack" : "start", error.toProblem());
    }
    return kept.publication;
  }

  private async pack(kept: Kept): Promise<Publication> {
    const { store, calls, now, place } = this.ports, { publication_id: id, room_id: room } = kept.publication, record = store.get(room);
    if (!record || record.wanted === "removed") return this.refuse(kept, "pack", new ComputerRefusal("COMPUTER_REMOVED").toProblem());
    if (!store.powered(room)) throw new ComputerRefusal("COMPUTER_ROOM_OFF");
    if (record.seen !== "awake" || record.wanted !== "awake") {
      if (record.wanted !== "awake") store.ask(room, `publish:${id}:${this.ports.random()}`, { act: "wake" }, record.lease_generation);
      throw new ComputerRefusal("COMPUTER_WAKING");
    }
    const operation = makeOperation("pack_files", {
      op_id: operationIdFor("pack", id, kept.tries), computer_id: record.computer_id, generation: record.generation, expires_at: iso(now() + 60_000), input: { publication_id: id, paths: kept.paths },
    });
    const view = await calls.pack(record.server!, operation, await place(id), WAIT_SECONDS);
    if (!this.isNow(kept) || view.state === "running") return this.need(id).publication;
    const { left_out, left_out_count, found, look_at, look_at_count } = view;
    if (view.state === "failed") {
      // The machine went to sleep, or a file was written meanwhile. The next try is another operation.
      if (["COMPUTER_WAKING", "COMPUTER_FILE_CHANGED", "COMPUTER_UNREACHABLE"].includes(view.problem!.code) && kept.tries + 1 < TRIES) return this.save({ ...kept, tries: kept.tries + 1 }, {});
      return this.refuse(kept, "pack", view.problem!, null, { left_out, left_out_count, found });
    }
    const { publication } = kept;
    this.listed(publication, record.toolset, record.size, view.files, view.digest);
    return this.save(kept, { ...publication, left_out, left_out_count, look_at, look_at_count });
  }
  private listed(publication: Publication, toolset: ComputerRecipe["toolset"], size: ComputerRecipe["size"], files: ComputerRecipe["files"], digest: string | null): void {
    const recipe = readRecipe({ schema: RECIPE_SCHEMA, publication_id: publication.publication_id, version: publication.version, toolset, size, files, bundle: files.length === 0 ? null : digest, needs: publication.needs });
    Object.assign(publication, { state: "listed", recipe, recipe_digest: recipeDigest(recipe) } satisfies Partial<Publication>);
  }

  /** The trial is a computer like any other: under a room name of its own, in the
   * same records, with the same scheduler and gateway. It has the recipe's sites
   * and no key, and no agent can ask for it. */
  private async trial(kept: Kept): Promise<Publication> {
    const { store, calls, now } = this.ports, { publication_id: id } = kept.publication, recipe = kept.publication.recipe!, room = trialRoom(id, kept.tries);
    if (now() >= kept.since_ms + STEP_MS) return this.refuse(kept, "start", new ComputerRefusal("COMPUTER_UNREACHABLE").toProblem());
    if (!store.get(room)) {
      // Its own sites are all approved here: it holds nothing that could get out.
      store.create({ room_id: room, toolset: recipe.toolset, size: recipe.size, sites: recipe.needs.sites, lease_generation: 1, powered: true, cloned_from: recipe.bundle === null ? null : { id, digest: recipe.bundle } });
    }
    const record = store.get(room)!;
    if (record.seen === "failed" && record.problem) return this.refuse(kept, "start", record.problem);
    if (record.seen !== "awake" || record.wanted !== "awake") {
      if (record.wanted !== "awake") store.ask(room, `trial:${this.ports.random()}`, { act: "wake" }, record.lease_generation);
      return kept.publication;
    }
    const { server, computer_id, generation } = record;
    if (recipe.files.some((file) => file.path === ".spawn/setup.sh")) {
      let setup: CommandView;
      try { setup = await calls.command(server!, computer_id, setupCommandId(computer_id, generation), 0, WAIT_SECONDS); } catch (error) {
        // It starts right after the machine was opened.
        if (error instanceof ComputerRefusal && error.code === "COMPUTER_COMMAND_UNKNOWN") return kept.publication;
        throw error;
      }
      if (!this.isNow(kept)) return this.need(id).publication;
      const ended = await this.ended(kept, "setup", setup, computer_id, server!);
      if (ended !== true) return ended;
    }
    const command_id = `cmd_${createHash("sha256").update(canonical(["publication check", id, kept.tries])).digest("hex").slice(0, 40)}`;
    const check = await calls.start(server!, makeOperation("command", {
      op_id: operationIdFor("check", id, kept.tries), computer_id, generation, expires_at: iso(now() + 60_000), input: { command_id, ...recipe.needs.check, asked_by: "publisher" },
    }), WAIT_SECONDS);
    if (!this.isNow(kept)) return this.need(id).publication;
    const ended = await this.ended(kept, "check", check, computer_id, server!);
    if (ended !== true) return ended;
    this.endTrial(kept);
    return this.save(kept, { state: "published", published_at: iso(now()) });
  }
  /** True when it ended well. */
  private async ended(kept: Kept, step: "setup" | "check", view: CommandView, computer: string, server: string): Promise<true | Publication> {
    if (!commandHasEnded(view.state)) return kept.publication;
    if (view.state === "exited" && view.exit_code === 0) return true;
    // Its last words say the most.
    let last = view;
    for (let pages = 0; last.more && pages < 1000; pages++) last = await this.ports.calls.command(server, computer, view.command_id, last.next, 0);
    if (!this.isNow(kept)) return this.need(kept.publication.publication_id).publication;
    const output = new TextDecoder().decode(Buffer.from(last.untrusted_output, "base64")).slice(-2000);
    return this.refuse(kept, step, { code: step === "setup" ? "PUBLICATION_SETUP_FAILED" : "PUBLICATION_CHECK_FAILED", message: step === "setup" ? "The setup didn't end well on a new computer." : "The check didn't end well on a new computer." }, output);
  }

  private refuse(kept: Kept, step: "pack" | "start" | "setup" | "check", problem: Pick<ComputerProblem, "message"> & { code: string }, output: string | null = null, more: Partial<Publication> = {}): Publication {
    return this.ports.atomic(() => {
      if (step !== "pack") this.endTrial(kept);
      return this.save(kept, { ...more, state: "refused", problem: { step, code: problem.code, message: problem.message, untrusted_output: output } });
    });
  }
  /** Nothing in a trial is worth keeping. */
  private endTrial(kept: Kept): void {
    const { store } = this.ports, room = trialRoom(kept.publication.publication_id, kept.tries), record = store.get(room);
    if (record && record.wanted !== "removed") store.ask(room, "over", { act: "remove", without_saving: true }, record.lease_generation);
  }

  private row(id: string): Kept | null { const row = [...this.ports.sql.exec<{ body: string }>("SELECT body FROM room_computer_publications_v1 WHERE publication_id=?", id)][0]; return row ? (JSON.parse(row.body) as Kept) : null; }
  private need(id: string): Kept { const kept = this.row(id); if (!kept) throw new ComputerRefusal("COMPUTER_FILE_UNKNOWN", "no such publication"); return kept; }
  /** Whether nobody changed it while something was waited for. */
  private isNow(kept: Kept): boolean { const now = this.row(kept.publication.publication_id); return now?.publication.state === kept.publication.state && now.tries === kept.tries; }
  private save(kept: Kept, change: Partial<Publication>, again = false): Publication {
    const next: Kept = { ...kept, publication: { ...kept.publication, ...change }, ...(again ? { tries: kept.tries + 1, since_ms: this.ports.now() } : {}) };
    this.ports.sql.exec("UPDATE room_computer_publications_v1 SET state=?,body=? WHERE publication_id=?", next.publication.state, JSON.stringify(next), next.publication.publication_id);
    return next.publication;
  }
}
/** The list in short, for the page where the owner says yes: how many files of each kind, and every file that isn't a plain one. */
export function overview(one: Publication): { kinds: { kind: PackedFile["kind"]; files: number; bytes: number }[]; look_at: Publication["look_at"]; not_shown: number } {
  const files = one.recipe?.files ?? [];
  return {
    kinds: FILE_KINDS.map((kind) => { const some = files.filter((file) => file.kind === kind); return { kind, files: some.length, bytes: some.reduce((sum, file) => sum + file.bytes, 0) }; }).filter((each) => each.files > 0),
    look_at: one.look_at, not_shown: one.look_at_count - one.look_at.length,
  };
}
/** No room has such a name. */
export const trialRoom = (publication: string, tries: number): string => `trial-${publication}-${tries}`;
const iso = (ms: number) => new Date(ms).toISOString();
