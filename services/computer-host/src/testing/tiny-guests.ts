import { mounted } from "./tiny-files.ts";
import { runTinyShell, type TinyFiles, type TinyProgram } from "./tiny-shell.ts";

/** The insides of virtax machines that aren't real: what is on their disks, in
 * their memory, and which commands virtax keeps by name. Both stand-ins for
 * virtax use it, the one in `virtax-fake.ts` and virtax's own at the wire. */
export class TinyGuests {
  now: () => number;
  private disks = new Map<string, TinyFiles>();
  private points = new Map<string, { memory: Record<string, string>; boot: string }>();
  private guests = new Map<string, { memory: Record<string, string>; boot: string; programs: Map<string, TinyProgram> }>();
  private boots = 0;
  constructor(now: () => number) { this.now = now; }

  disk(id: string): TinyFiles {
    let files = this.disks.get(id);
    if (!files) this.disks.set(id, (files = new Map()));
    return files;
  }
  /** A new one isn't quite empty: ext4 leaves a folder on it. */
  emptyDisk(id: string): void { this.disk(id).set("/workspace/lost+found", { type: "folder", modified_ms: 0 }); }
  copyDisk(from: string, to: string): void { this.disks.set(to, new Map(this.disk(from))); }

  private guest(machine: string) {
    let guest = this.guests.get(machine);
    if (!guest) this.guests.set(machine, (guest = { memory: {}, boot: `00000000-0000-4000-8000-${String(++this.boots).padStart(12, "0")}`, programs: new Map() }));
    return guest;
  }
  /** Its memory is gone, as after a stop or when it is removed. */
  end(machine: string): void {
    for (const program of this.guests.get(machine)?.programs.values() ?? []) program.kill("KILL");
    this.guests.delete(machine);
  }
  pause(machine: string): void { for (const program of this.guest(machine).programs.values()) program.pause(); }
  resume(machine: string): void { for (const program of this.guest(machine).programs.values()) program.resume(); }
  capture(machine: string, point: string): void { const { memory, boot } = this.guest(machine); this.points.set(point, { memory: { ...memory }, boot }); }
  /** Every machine from one point wakes with the same memory, its boot id too. */
  fromPoint(machine: string, point: string): void { const { memory, boot } = this.points.get(point)!; this.guests.set(machine, { memory: { ...memory }, boot, programs: new Map() }); }

  files(blocks: { boot: string; workspace: string | null }): TinyFiles { return mounted(this.disk(blocks.boot), blocks.workspace === null ? null : this.disk(blocks.workspace)); }
  kept(machine: string, name: string): TinyProgram | undefined { return this.guest(machine).programs.get(name); }
  run(machine: string, files: TinyFiles, exec: { words: readonly string[]; cwd: string; user: string; env: Readonly<Record<string, string>>; as?: string | undefined }): TinyProgram {
    const { memory, boot, programs } = this.guest(machine);
    const program = runTinyShell(exec.words, { cwd: exec.cwd, user: exec.user, env: exec.env, files, memory, now: this.now, boot, others: () => programs.values() });
    if (exec.as !== undefined) programs.set(exec.as, program);
    return program;
  }
}
