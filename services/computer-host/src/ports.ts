import type { ComputerRules, SavedCopyPin } from "./contract.ts";
import type { Target } from "./provider.ts";
import type { Toolset } from "./toolsets.ts";

/** The parts beside the host that it needs to open a computer safely. */

/** The only way out of a computer. Closed is what it is when nobody said otherwise. */
export interface GatewayPort {
  /** Lets this machine, under this room lease, reach what the rules name. */
  open(target: Target, lease: { lease_generation: number; rules: ComputerRules }): Promise<void>;
  /** Shuts it. It must not fail because it is shut already. */
  close(target: Target): Promise<void>;
}

/** What gives a computer an identity of its own. */
export interface RoomAgentPort {
  /** True once the machine has replaced everything a copy shares with another,
   * and has started the tool set's programs anew. False when it answers wrongly,
   * late or not at all. */
  renew(target: Target, programs: readonly string[]): Promise<boolean>;
  /** Starts the tool set's programs after a boot. False when one of them doesn't run. */
  start(target: Target, programs: readonly string[]): Promise<boolean>;
}

/** Puts a saved copy into the workspace of a new machine. After a try that broke
 * off it is called again, and starts by emptying what that one left. */
export interface RestorePort {
  restore(target: Target, copy: Pick<SavedCopyPin, "id" | "digest">): Promise<void>;
}

/** Tool sets by their digest: the image and disk that new machines need. */
export interface ToolsetPort {
  find(digest: string): { image: string; boot_disk_bytes: number; retired: boolean; restart: readonly string[] } | null;
  /** Those that new computers may get, for which a template is kept ready. */
  current(): Toolset[];
}

export interface HostPorts {
  gateway: GatewayPort;
  agent: RoomAgentPort;
  restore: RestorePort;
  toolsets: ToolsetPort;
}
