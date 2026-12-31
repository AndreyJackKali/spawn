import { keccak256 } from "ethers";
import { z } from "zod";
import { assert, DomainError, hash } from "../common";
import { bullHireChains } from "./bull-hire";

/**
 * Read-only prequalification of non-Base EVM deal rails, not an admission or
 * financial proof. Existing Base verification is intentionally not generalized.
 * Host selects bounded, independently administered historical execution RPCs.
 * Two distinct function references alone do not establish that independence.
 */
export type BullDeploymentRpc = (method: string, params: readonly unknown[]) => Promise<unknown>;
const chainSchema = z.enum(["robinhood", "arc", "elysium"]);
type Chain = z.infer<typeof chainSchema>;

// Provider-advertised fee mode from https://www.bull.family/api/v1/trust,
// checked 2026-12-04. These labels are NOT verified contract fee policy.
// Arc's ERC-20 USDC payment units are not its native USDC gas units.
const rail = {
  robinhood: { payment_symbol: "USDG", gas_symbol: "ETH", advertised_fee_mode: "burner" },
  arc: { payment_symbol: "USDC", gas_symbol: "USDC", advertised_fee_mode: "treasury" },
  elysium: { payment_symbol: "USDC", gas_symbol: "HYPE", advertised_fee_mode: "treasury" },
} as const;
const quantity = z.string().regex(/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/).transform(v => BigInt(v));
const digest = z.string().regex(/^0x[0-9a-fA-F]{64}$/).toLowerCase();
const headerSchema = z.object({ number: quantity, hash: digest, timestamp: quantity });
const runtime = z.string().max(262146).regex(/^0x(?:[0-9a-fA-F]{2})*$/).toLowerCase();
const retained = z.object({
  genesis_hash: digest,
  block_number: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  block_hash: digest,
  evidence_digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
}).strict();
const inputSchema = z.object({ chain: chainSchema, replay: retained.optional() }).strict();
const implementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const beaconSlot = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
const zero = "0x" + "0".repeat(64);
const decimalsSix = "0x" + "6".padStart(64, "0");
function check(ok: unknown): asserts ok {
  assert(ok, "BULL_EVM_DEPLOYMENT_EVIDENCE_MISMATCH", 409);
}
function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  try {
    const p = schema.safeParse(value);
    if (p.success) return p.data;
  } catch {
    // A hostile value can throw an arbitrary object, including a revoked
    // proxy. Do not inspect or preserve the thrown value as trusted evidence.
  }
  throw new DomainError("BULL_EVM_DEPLOYMENT_EVIDENCE_MISMATCH", 409);
}
async function read(rpc: BullDeploymentRpc, method: string, params: readonly unknown[]) {
  try { return await rpc(method, params); }
  catch { throw new DomainError("BULL_EVM_DEPLOYMENT_UNAVAILABLE", 503, true); }
}
async function header(rpc: BullDeploymentRpc, tag: string) {
  const response = await read(rpc, "eth_getBlockByNumber", [tag, false]);
  if (response === null) throw new DomainError("BULL_EVM_DEPLOYMENT_HISTORY_UNAVAILABLE", 503, true);
  const block = parse(headerSchema, response);
  check(block.number <= BigInt(Number.MAX_SAFE_INTEGER) &&
    block.timestamp <= BigInt(Number.MAX_SAFE_INTEGER) && block.hash !== zero);
  if (tag !== "finalized") check(block.number === BigInt(tag));
  return block;
}
type Header = Awaited<ReturnType<typeof header>>;
function sameHeader(a: Header, b: Header) {
  return a.number === b.number && a.hash === b.hash && a.timestamp === b.timestamp;
}
async function network(rpc: BullDeploymentRpc, chain: Chain) {
  check(parse(quantity, await read(rpc, "eth_chainId", [])) === BigInt(bullHireChains[chain].id));
}
function slotAddress(value: string) {
  if (value === zero) return null;
  check(/^0x0{24}[0-9a-f]{40}$/.test(value));
  return "0x" + value.slice(-40);
}
async function codeFingerprint(rpc: BullDeploymentRpc, address: string, at: { blockHash: string; requireCanonical: true }) {
  const bytes = parse(runtime, await read(rpc, "eth_getCode", [address, at]));
  // Empty (including system/native code representations) is unqualified, not
  // evidence that an agreement is absent or cannot have an original effect.
  if (bytes === "0x") throw new DomainError("BULL_EVM_DEPLOYMENT_CODE_UNAVAILABLE", 503, true);
  return { address, runtime_keccak256: keccak256(bytes), runtime_bytes: (bytes.length - 2) / 2 };
}
async function target(rpc: BullDeploymentRpc, address: string, at: { blockHash: string; requireCanonical: true }) {
  const code = await codeFingerprint(rpc, address, at);
  const implementation_slot = parse(digest, await read(rpc, "eth_getStorageAt", [address, implementationSlot, at]));
  const beacon_slot = parse(digest, await read(rpc, "eth_getStorageAt", [address, beaconSlot, at]));
  const implementation = slotAddress(implementation_slot), beacon = slotAddress(beacon_slot);
  check(!(implementation && beacon) && implementation !== address && beacon !== address);
  return {
    ...code, implementation_slot, beacon_slot,
    implementation: implementation ? await codeFingerprint(rpc, implementation, at) : null,
    beacon: beacon ? await codeFingerprint(rpc, beacon, at) : null,
    // This is not a complete proxy detector. Zero slots do not prove direct
    // deployment; beacon code alone does not prove its effective implementation.
    effective_execution_code_verified: false as const,
  };
}
async function snapshot(rpc: BullDeploymentRpc, chain: Chain, block: Header) {
  const config = bullHireChains[chain];
  const at = { blockHash: block.hash, requireCanonical: true as const };
  const agreement = await target(rpc, config.agreement, at);
  const payment = await target(rpc, config.token, at);
  // A proxy slot naming the other deal contract (including a mutual cycle)
  // has no distinct logic or beacon behind it, like the self-proxy target()
  // already refuses.
  const proxyTarget = (t: typeof agreement) =>
    t.implementation?.address ?? t.beacon?.address;
  check(proxyTarget(agreement) !== config.token &&
    proxyTarget(payment) !== config.agreement);
  const decimals = parse(digest, await read(rpc, "eth_call", [{ to: config.token, data: "0x313ce567" }, at]));
  check(decimals === decimalsSix);
  return { agreement, payment, payment_decimals: 6 as const };
}

/**
 * Compare the two nodes at one common finalized block; optionally reproduce
 * an exact retained observation after a restart. RPC agreement, code hashes
 * and ERC-20 decimals do not prove source, immutable semantics, proxy lineage,
 * L1 finality, fee enforcement or historical funding/settlement.
 */
export async function observeBullEvmDeployment(
  input: { chain: Chain; replay?: z.input<typeof retained> },
  rpc: BullDeploymentRpc, independentRpc: BullDeploymentRpc,
) {
  const { chain, replay } = parse(inputSchema, input);
  check(typeof rpc === "function" && typeof independentRpc === "function" && rpc !== independentRpc);
  const ports = [rpc, independentRpc];
  for (const port of ports) await network(port, chain);
  const [genesis, otherGenesis] = await Promise.all(ports.map(p => header(p, "0x0")));
  check(sameHeader(genesis, otherGenesis));
  const [finalized, otherFinalized] = await Promise.all(ports.map(p => header(p, "finalized")));
  if (finalized.number === otherFinalized.number) check(sameHeader(finalized, otherFinalized));
  const common = finalized.number < otherFinalized.number ? finalized.number : otherFinalized.number;
  const number = replay ? BigInt(replay.block_number) : common;
  check(!replay || replay.genesis_hash === genesis.hash);
  if (number > common) return null;
  const tag = "0x" + number.toString(16);
  const [block, otherBlock] = await Promise.all(ports.map(p => header(p, tag)));
  check(sameHeader(block, otherBlock) &&
    (number !== finalized.number || sameHeader(block, finalized)) &&
    (number !== otherFinalized.number || sameHeader(block, otherFinalized)) &&
    (!replay || block.hash === replay.block_hash));
  const [first, second] = await Promise.all(ports.map(p => snapshot(p, chain, block)));
  check(hash(first) === hash(second));
  // Recheck chain/genesis, canonical anchor and finality after all reads.
  for (const port of ports) {
    await network(port, chain);
    check(sameHeader(await header(port, "0x0"), genesis));
    check(sameHeader(await header(port, tag), block));
    const root = await header(port, "finalized");
    if (root.number < number) return null;
    check(root.number !== number || sameHeader(root, block));
  }
  const evidence = {
    schema: "spawn.bull-evm-deployment-observation.v1" as const,
    chain, chain_id: bullHireChains[chain].id, genesis_hash: genesis.hash,
    block_number: Number(number), block_hash: block.hash, block_timestamp_seconds: Number(block.timestamp),
    ...rail[chain], gas_decimals: 18 as const, ...first,
    // These false flags cannot be upgraded by an RPC fingerprint or replay.
    source_verified: false as const, finality_policy_qualified: false as const,
    fee_enforcement_qualified: false as const, funded_lifecycle_qualified: false as const,
    authorized_to_spend: false as const,
  };
  const evidence_digest = hash(evidence);
  check(!replay || replay.evidence_digest === evidence_digest);
  return { ...evidence, evidence_digest };
}
