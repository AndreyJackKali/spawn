/** Which of a computer's things have to stay: those of this generation, all of
 * them because something is under way, or none because no such computer exists. */
export type SweepRule = (computer: string) => number | "all" | null;

export interface Thing {
  id: string;
  kind: "machine" | "boot" | "workspace" | "network";
  computer_id: string;
  generation: number;
  made_ms: number;
  /** The ids of what a machine has attached. */
  uses?: readonly string[];
  /** A workspace that a computer worked in. */
  worked_in?: boolean;
}

/** What a sweep may take away, in the order in which it can go. The rule is the
 * same for every provider, because getting it wrong loses somebody's files:
 *
 * - Nothing that is younger than `before`, and nothing that a machine that stays has attached.
 * - Of a computer that exists, nothing at all until its own machine of the right
 *   generation runs with its workspace. Before that, an older disk may hold the only files there are.
 * - Never a second workspace of the same generation that somebody worked in. That needs a person. */
export function strays(things: readonly Thing[], keep: SweepRule, before: number): Thing[] {
  const of = new Map<string, Thing[]>(), byId = new Map(things.map((thing) => [thing.id, thing])), gone: Thing[] = [];
  for (const thing of things) of.set(thing.computer_id, [...(of.get(thing.computer_id) ?? []), thing]);
  const holdsWorkspace = (machine: Thing) => (machine.uses ?? []).some((id) => { const disk = byId.get(id); return disk?.kind === "workspace" && disk.computer_id === machine.computer_id; });
  for (const [computer, mine] of of) {
    const wanted = keep(computer);
    if (wanted === "all") continue;
    if (wanted === null) { gone.push(...mine); continue; }
    const home = mine.filter((thing) => thing.kind === "machine" && thing.generation === wanted && holdsWorkspace(thing)).sort((a, b) => a.made_ms - b.made_ms || (a.id < b.id ? -1 : 1))[0];
    if (!home) continue;
    gone.push(...mine.filter((thing) => {
      if (thing === home || thing.generation > wanted) return false;
      if (thing.generation < wanted) return true;
      return thing.kind === "machine" ? !holdsWorkspace(thing) : !(thing.kind === "workspace" && thing.worked_in);
    }));
  }
  const old = new Set(gone.filter((thing) => thing.made_ms < before));
  const used = new Set(things.flatMap((thing) => (thing.kind === "machine" && !old.has(thing) ? thing.uses ?? [] : [])));
  const order = ["machine", "boot", "workspace", "network"];
  return [...old].filter((thing) => !used.has(thing.id)).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/** Makes the changes to one computer wait for each other. */
export class Turns {
  private last = new Map<string, Promise<unknown>>();
  take<T>(key: string, act: () => Promise<T>): Promise<T> {
    const mine = (this.last.get(key) ?? Promise.resolve()).then(act, act);
    const done = mine.then(() => {}, () => {}).finally(() => { if (this.last.get(key) === done) this.last.delete(key); });
    this.last.set(key, done);
    return mine;
  }
}
