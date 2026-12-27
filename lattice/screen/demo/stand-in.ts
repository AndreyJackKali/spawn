import { setTimeout as sleep } from "node:timers/promises";
import type { CommandEnd, CommandSpec, CommandStream, Target } from "../../../services/computer-host/src/provider.ts";
import { MemoryProvider } from "../../../services/computer-host/src/providers/memory.ts";

/** A stand-in for a computer, for looking at screens without a server. One
 * program really runs in it: a season of games from a seed, worked out here line
 * by line. The host above it is the real one, and says that this is a stand-in. */
export class StandIn extends MemoryProvider {
  paceMs = 900;
  override async startCommand(target: Target, command: CommandSpec): Promise<CommandStream> {
    if (command.words[0] !== "season") return super.startCommand(target, command);
    const seed = Number(command.words[2]), { files } = this, pace = this.paceMs, encoder = new TextEncoder();
    let stopped = false, end!: (how: CommandEnd) => void;
    const ended = new Promise<CommandEnd>((resolve) => { end = resolve; });
    const put = (name: string, text: string) => files.write(target, `/workspace/${name}`, encoder.encode(text));
    return {
      output: (async function* () {
        const roll = dice(seed), table = new Map(["Harbour", "Foundry", "Orchard", "Signal"].map((name) => [name, 0])), names = [...table.keys()];
        const whole = (most: number) => Math.floor(roll() * most);
        yield encoder.encode(`season ${seed}, 24 games, 4 teams\n\n`);
        for (let game = 1; game <= 24 && !stopped; game++) {
          const home = names[whole(4)]!, away = names.filter((name) => name !== home)[whole(3)]!, a = whole(5), b = whole(5);
          table.set(home, table.get(home)! + (a > b ? 3 : a === b ? 1 : 0)); table.set(away, table.get(away)! + (b > a ? 3 : a === b ? 1 : 0));
          await sleep(pace);
          yield encoder.encode(`game ${String(game).padStart(2)}   ${home.padEnd(8)} ${a} : ${b}  ${away}\n`);
          if (game % 3 === 0) await put("season/table.csv", `team,points\n${[...table].map((row) => row.join()).join("\n")}\n`);
          if (game % 8 === 0) await put(`season/week-${game / 8}.md`, `# After game ${game}\n${[...table].map(([name, points]) => `- ${name}: ${points}`).join("\n")}\n`);
        }
        if (stopped) return end({ signal: "TERM" });
        yield encoder.encode(`\n${[...table].sort((one, other) => other[1] - one[1]).map(([name, points], at) => `${at + 1}  ${name.padEnd(10)}${String(points).padStart(3)}`).join("\n")}\n`);
        end({ code: 0 });
      })(),
      ended, missed: () => 0, async stop() { stopped = true; }, async leave() { stopped = true; end({ taken: true }); },
    };
  }
}
/** The same numbers for the same seed. */
function dice(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}
