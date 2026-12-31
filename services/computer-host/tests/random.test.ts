import test from "node:test";
import { World, story } from "../src/testing/world.ts";
import { CommandWorld } from "../src/testing/world-commands.ts";

/** With `SEED=17` it tells one story again, and with `SEEDS=5000` it tries that many, from `SEED` on.
 * Its programs run in real time, so now and then a story that hangs on that comes out in another way. */
const first = Number(process.env["SEED"] ?? 1), many = Number(process.env["SEEDS"] ?? (process.env["SEED"] ? 1 : 150));
const seeds = Array.from({ length: many }, (_, index) => first + index);

test("in any order of wishes, faults and restarts, no files are lost in silence", async () => {
  await tell((seed) => new World(seed));
});
test("the same for a clone, whose first files are the published ones", async () => {
  await tell((seed) => new World(seed, undefined, { clone: true }));
});
test("in any order, a command runs once or not at all, and nothing runs that is said to have ended", async () => {
  await tell((seed) => new CommandWorld(seed));
});

async function tell(make: (seed: number) => World): Promise<void> {
  for (const seed of seeds) {
    const world = make(seed);
    try { for (let part = 0; part < 4; part++) await world.live(30); } catch (error) {
      throw new Error(`seed ${seed}: ${error instanceof Error ? error.message : String(error)}\n${story(world)}`, { cause: error });
    } finally { await world.close(); }
  }
}
