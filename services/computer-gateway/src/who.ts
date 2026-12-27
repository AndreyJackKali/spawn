import type { HostServiceRuntime } from "virtax";
import { COMPUTER_LABEL, GENERATION_LABEL } from "../../computer-host/src/providers/virtax-labels.ts";
import type { Caller } from "./book.ts";
import { computerId } from "./contract.ts";

/** Asks virtax which machine has an address. It is virtax's word and not the
 * machine's, and it is never kept, since the next machine can get the same
 * address. Someone else's machine on the server is nobody. */
export function whoOnVirtax(runtime: Pick<HostServiceRuntime, "whoIs">): (address: string) => Promise<Caller | null> {
  return async (address) => {
    const machine = await runtime.whoIs(address), computer = machine?.labels?.[COMPUTER_LABEL], generation = Number(machine?.labels?.[GENERATION_LABEL]);
    if (!machine || computer === undefined || !Number.isSafeInteger(generation) || generation < 1) return null;
    try { return { machine: machine.id, computer_id: computerId(computer, "label"), generation }; } catch { return null; }
  };
}
