import { Commands } from "../commands.ts";
import { ComputerRefusal, commandHasEnded, makeOperation, type CommandInput, type ComputerOperation } from "../contract.ts";
import type { ComputerHost } from "../host.ts";
import { Killed, newId } from "./host-bench.ts";
import { World } from "./world.ts";

const COMMANDS = new WeakMap<ComputerHost, Commands>();

/** The same story, with commands in it. Each runs once or not at all, whatever
 * happens to its machine, its host or an answer, and none is said to have
 * ended while it runs. */
export class CommandWorld extends World {
  private asked = new Map<string, ComputerOperation<CommandInput>>();
  private runs = new Map<string, number>();
  private stopped = new Set<string>();

  constructor(seed: number) {
    let world: CommandWorld | null = null;
    super(seed, (host) => {
      const { journal } = host, run = journal.run.bind(journal);
      // A write that fails now and then, in what the commands write alone.
      journal.run = (query, ...given) => { if (/\bcommands\b|command_output/.test(query) && world && world.roll() < world.faults / 4) throw new Error("the disk is full"); return run(query, ...given); };
      COMMANDS.set(host, new Commands(host, { gatherMs: 0, againMs: [0, 1, 2], restMs: 3, stopAgainMs: 3 }));
    });
    world = this;
    this.bench.server.ran = (id) => {
      this.runs.set(id, (this.runs.get(id) ?? 0) + 1);
      this.say(`${id.slice(-4)} runs`);
      if (this.runs.get(id)! > 1) this.wrong.push(`${id.slice(-4)} ran twice`);
      if (this.read(id)?.ended_at) this.wrong.push(`${id.slice(-4)} ran after it was said to have ended`);
    };
  }
  private get commands(): Commands { return COMMANDS.get(this.bench.host)!; }
  private read(id: string) { try { return this.commands.read(this.id, id); } catch { return null; } }
  private running(id: string): boolean { return [...this.bench.server.machines.values()].some((machine) => { const program = machine.programs.get(id); return program !== undefined && program.end === null; }); }

  async start(): Promise<void> {
    const old = [...this.asked.values()], again = this.roll() < 0.3 ? old[Math.floor(this.roll() * old.length)] : undefined, kind = this.roll();
    const operation = again ?? makeOperation("command", {
      op_id: newId("op"), computer_id: this.id, generation: this.record.generation, expires_at: new Date(this.bench.ms + 60_000).toISOString(),
      input: { command_id: newId("cmd"), words: kind < 0.4 ? ["true"] : kind < 0.8 ? ["sh", "-c", "echo start; sleep 0.003; echo finish"] : ["sleep", "600"], folder: "", time_limit_seconds: 30, asked_by: "agent-1" },
    });
    const { command_id } = operation.input;
    this.asked.set(command_id, operation);
    try { const { state } = await this.commands.start(operation); this.say(`${again ? "asked again for" : "asked for"} ${command_id.slice(-4)}: ${state}`); } catch (error) {
      if (!(error instanceof ComputerRefusal || error instanceof Killed || this.bench.died || (error as Error).message === "the disk is full")) throw error;
    }
    this.compare();
  }
  stop(): void {
    const all = [...this.asked.keys()].filter((id) => { const view = this.read(id); return view && !commandHasEnded(view.state); }), id = all[Math.floor(this.roll() * all.length)];
    if (!id || this.bench.died) return;
    try { this.commands.stop(this.id, id); this.stopped.add(id); this.say(`stops ${id.slice(-4)}`); } catch (error) { if (!(error instanceof Killed || (error as Error).message === "the disk is full")) throw error; }
  }
  private compare(): void {
    if (this.bench.died) return;
    for (const id of this.asked.keys()) {
      const view = this.read(id);
      if (view?.ended_at && this.running(id)) this.wrong.push(`${id.slice(-4)} is said to be ${view.state} and runs`);
      if (view?.state === "exited" && !this.runs.has(id)) this.wrong.push(`${id.slice(-4)} never ran and is said to have ended by itself`);
    }
  }
  override check(): void { this.compare(); super.check(); }
  /** While its computer is awake, what is open runs, and what should have ended did. */
  override async rest(): Promise<void> {
    await super.rest();
    let left: string[] = [];
    for (let tries = 0; tries < 200; tries++) {
      if (!this.usable()) return;
      left = [...this.asked.keys()].filter((id) => { const view = this.read(id); return view && !view.ended_at && (!this.running(id) || this.stopped.has(id)); });
      if (left.length === 0) return this.compare();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error(`nobody looks after ${left.map((id) => `${id.slice(-4)}, ${this.read(id)?.state}${this.running(id) ? ", which runs" : ""}${this.stopped.has(id) ? " and was stopped" : ""}`).join("; ")}`);
  }
  override live(events: number): Promise<void> { return super.live(events, [() => this.start(), () => this.start(), () => this.stop()]); }
}
