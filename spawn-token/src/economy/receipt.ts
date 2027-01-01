import {BorshEventCoder,type Idl} from '@coral-xyz/anchor';
import {PublicKey} from '@solana/web3.js';
import {NATIVE_MINT} from '@solana/spl-token';
import {pumpIdl,PUMP_PROGRAM_ID,PUMP_EVENT_AUTHORITY_PDA,bondingCurvePda,feeSharingConfigPda} from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import {LaunchError,canonicalJson,requireCondition,sha256} from '../metadata.js';
import {amount,lamports,frozen,onlyFields,normalizeStoredEconomyPolicy} from './policy.js';
import {distributionInstructions,policyRecipients,sameRecipientAllocations} from './pump.js';
import type {EconomyBinding,EconomyPolicy,UnsignedEconomyPlan,EconomyReceiptRpc,EconomyFeeResult,FeeRecipient} from './types.js';
const eventTag=Buffer.from([228,69,165,46,81,203,154,29]);
class RpcReadError extends Error{}
async function read<T>(operation:()=>Promise<T>):Promise<T>{try{return await operation();}catch{throw new RpcReadError('RPC_READ_UNAVAILABLE');}}
function key(value:unknown):string {requireCondition(value instanceof PublicKey,'MALFORMED_EVENT_PUBLIC_KEY');return value.toBase58();}
const ZERO_SIGNATURE=bs58.encode(Buffer.alloc(64));
const STRICT_BASE64=/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
function decodeStrictBase64(value:unknown):Buffer{
 requireCondition(typeof value==='string'&&STRICT_BASE64.test(value),'MALFORMED_FEE_TRANSACTION_OR_EVENT');
 const decoded=Buffer.from(value,'base64');
 requireCondition(decoded.toString('base64')===value,'MALFORMED_FEE_TRANSACTION_OR_EVENT');
 return decoded;
}
function assertValidSignature(signature:unknown):asserts signature is string {
 // A 64-byte signature is at most 88 base58 characters; cap before decoding
 // like the launch receipt verifier, since bs58 decoding is quadratic in
 // input length (20,000 chars took ~3.9s locally before being refused).
 requireCondition(typeof signature==='string'&&signature.length>0&&signature.length<=128,'INVALID_TRANSACTION_SIGNATURE');
 let decoded:Uint8Array;
 try{decoded=bs58.decode(signature);}catch{throw new LaunchError('INVALID_TRANSACTION_SIGNATURE');}
 requireCondition(decoded.length===64&&signature!==ZERO_SIGNATURE,'INVALID_TRANSACTION_SIGNATURE');
}
/** Server-only: exact immutable stored plan, trusted configured RPC, finalized success and authenticated official CPI event. */
export async function verifyEconomyFeeReceipt(binding:EconomyBinding,policy:EconomyPolicy,plan:UnsignedEconomyPlan,signature:string,rpc:EconomyReceiptRpc):Promise<EconomyFeeResult>{
 try{
  binding=structuredClone(binding);plan=structuredClone(plan);
  assertValidSignature(signature);
  // The policy is the stored one the plan was built from, so read it through the shared
  // stored-policy reader: omitted fee_basis/platform_share_bps take the same defaults the
  // plan builder applied instead of failing the identity check below.
  policy=normalizeStoredEconomyPolicy(policy);
  requireCondition(plan.action==='distribute_creator_fees','SETUP_SWEEP_REQUIRES_SEPARATE_ALLOCATION');
  // plan_hash only proves the stored body is self-consistent: a tampered
  // plan with a recomputed hash could claim signing/execution authority
  // (or carry unknown fields) and still verify. Hold it to the shape
  // buildUnsignedEconomyPlan produces for a distribute plan, as the
  // stored proposal audit and ledger readers hold their entries.
  onlyFields(plan,['plan_id','economy_id','agent_id','owner_id','policy_version','network','genesis_hash','mint_address','fee_payer','action','phase','observed_slot','instructions','plan_hash','recipient_shares','sharing_config_address','requires_human_review','can_sign','can_execute','irreversible_admin_revocation','warnings'],'PLAN_AUTHORITY_MISMATCH');
  requireCondition(plan.requires_human_review===true&&plan.can_sign===false&&plan.can_execute===false&&plan.irreversible_admin_revocation===false,'PLAN_AUTHORITY_MISMATCH');
  const {plan_hash,...unsigned}=plan;requireCondition(plan_hash===await sha256(canonicalJson(unsigned)),'PLAN_HASH_MISMATCH');
  requireCondition(plan.economy_id===binding.economy_id&&plan.agent_id===binding.agent_id&&plan.owner_id===binding.owner_id&&plan.policy_version===policy.version&&plan.network===binding.network&&plan.genesis_hash===binding.genesis_hash&&plan.mint_address===binding.mint_address&&policy.economy_id===binding.economy_id&&policy.owner_id===binding.owner_id&&policy.fee_basis==='creator_fees_received'&&policy.platform_share_bps===2000,'PLAN_IDENTITY_MISMATCH');
  requireCondition(Number.isSafeInteger(binding.launch_slot)&&binding.launch_slot>=1&&Number.isSafeInteger(plan.observed_slot)&&plan.observed_slot>=binding.launch_slot,'FINALITY_SLOT_MISMATCH');
  // A 32-byte mint is at most 44 base58 characters; refuse an overlong
  // mint by length before PublicKey base58-decodes it quadratically
  // here and at the bonding-curve derivation below, as
  // assertValidSignature does for signatures. publicKey() in
  // policy.ts applies the same bound to its callers.
  requireCondition(typeof binding.mint_address==='string'&&binding.mint_address.length<=44,'MALFORMED_FEE_TRANSACTION_OR_EVENT');
  requireCondition(plan.sharing_config_address===feeSharingConfigPda(new PublicKey(binding.mint_address)).toBase58(),'SHARING_CONFIG_MISMATCH');
  const recipients=policyRecipients(policy);
  // A distribution plan records the on-chain shareholder order, which can
  // differ from policy order for the same allocation; compare allocations
  // as address -> share_bps and rebuild the expected instruction in the
  // plan's recorded order.
  requireCondition(Array.isArray(plan.recipient_shares)&&sameRecipientAllocations(plan.recipient_shares,recipients),'PLAN_SHARE_MISMATCH');
  const expected=await distributionInstructions(binding.mint_address,plan.fee_payer,plan.phase,plan.recipient_shares);requireCondition(canonicalJson(expected)===canonicalJson(plan.instructions),'PLAN_INSTRUCTION_MISMATCH');
  requireCondition(await read(()=>rpc.getGenesisHash())===binding.genesis_hash,'NETWORK_GENESIS_MISMATCH');
  const rawStatus=await read(()=>rpc.getSignatureStatus(signature));if(rawStatus===null||rawStatus===undefined)return {status:'inconclusive',reason:'SIGNATURE_HISTORY_UNKNOWN'};
  requireCondition(typeof rawStatus==='object'&&!Array.isArray(rawStatus),'FINALITY_SLOT_MISMATCH');
  const status=structuredClone(rawStatus);
  const statusSlot=status.slot;
  requireCondition(Number.isSafeInteger(statusSlot)&&statusSlot>=plan.observed_slot,'FINALITY_SLOT_MISMATCH');
  requireCondition(Object.hasOwn(status,'err'),'MALFORMED_FEE_TRANSACTION_OR_EVENT');
  const statusErr=status.err;requireCondition(statusErr!==undefined,'MALFORMED_FEE_TRANSACTION_OR_EVENT');
  const confirmationStatus=status.confirmation_status;
  requireCondition(confirmationStatus===null||confirmationStatus==='processed'||confirmationStatus==='confirmed'||confirmationStatus==='finalized','INVALID_SIGNATURE_STATUS');
  if(confirmationStatus!=='finalized'){
   if(statusErr!==null)return {status:'inconclusive',reason:'NON_FINALIZED_ERROR'};
   return confirmationStatus==='confirmed'?{status:'confirmed',reason:'AWAITING_FINALITY'}:{status:'inconclusive',reason:'AWAITING_FINALITY'};
  }
  if(statusErr!==null)return {status:'failed',reason:'FINALIZED_CHAIN_ERROR'};
  const rawTransaction=await read(()=>rpc.getFeeTransaction(signature));if(rawTransaction===null||rawTransaction===undefined)return {status:'inconclusive',reason:'FINALIZED_TRANSACTION_UNAVAILABLE'};
  requireCondition(typeof rawTransaction==='object'&&!Array.isArray(rawTransaction),'MALFORMED_FEE_TRANSACTION_OR_EVENT');
  const transaction=structuredClone(rawTransaction);
  const transactionSlot=transaction.slot;requireCondition(Number.isSafeInteger(transactionSlot)&&transactionSlot===statusSlot,'FINALITY_SLOT_MISMATCH');
  requireCondition(Object.hasOwn(transaction,'meta_err'),'MALFORMED_FEE_TRANSACTION_OR_EVENT');
  const metaErr=transaction.meta_err;requireCondition(metaErr!==undefined,'MALFORMED_FEE_TRANSACTION_OR_EVENT');
  if(metaErr!==null)return {status:'failed',reason:'FINALIZED_TRANSACTION_ERROR'};
  // The planned distribution has exactly one signer, the fee payer, in both
  // phases (see distributionInstructions), so an observation carrying extra
  // signatures cannot be the planned transaction.
  requireCondition(Array.isArray(transaction.signatures)&&transaction.signatures.length===1&&transaction.signatures[0]===signature&&transaction.fee_payer===plan.fee_payer,'SUBMISSION_IDENTITY_MISMATCH');
  requireCondition(canonicalJson(transaction.instructions)===canonicalJson(expected),'TRANSACTION_INSTRUCTION_MISMATCH');
  if(transaction.inner_instructions===null||transaction.inner_instructions===undefined)return {status:'inconclusive',reason:'INNER_INSTRUCTIONS_UNAVAILABLE'};
  requireCondition(Array.isArray(transaction.inner_instructions),'MALFORMED_FEE_TRANSACTION_OR_EVENT');
  const decoder=new BorshEventCoder(pumpIdl as Idl);
  const events:{event:Record<string,unknown>;index:number}[]=[];
  for(let index=0;index<transaction.inner_instructions.length;index++){
   requireCondition(Object.hasOwn(transaction.inner_instructions,index),'MALFORMED_FEE_TRANSACTION_OR_EVENT');
   const instruction=transaction.inner_instructions[index];
   requireCondition(instruction!==null&&typeof instruction==='object'&&!Array.isArray(instruction)&&Array.isArray(instruction.accounts),'MALFORMED_FEE_TRANSACTION_OR_EVENT');
   if(instruction.program_id!==PUMP_PROGRAM_ID.toBase58()||instruction.top_level_index!==expected.length-1||instruction.accounts[0]!==PUMP_EVENT_AUTHORITY_PDA.toBase58())continue;
   const data=decodeStrictBase64(instruction.data_base64);if(data.length<=16||!data.subarray(0,8).equals(eventTag))continue;
   const decoded=decoder.decode(data.subarray(8).toString('base64'));if(decoded?.name==='DistributeCreatorFeesEvent')events.push({event:decoded.data as Record<string,unknown>,index});
  }
  requireCondition(events.length===1,'OFFICIAL_DISTRIBUTION_EVENT_REQUIRED');const {event,index}=events[0]!;
  requireCondition(key(event.mint)===binding.mint_address&&key(event.bonding_curve)===bondingCurvePda(new PublicKey(binding.mint_address)).toBase58()&&key(event.sharing_config)===plan.sharing_config_address&&key(event.quote_mint)===NATIVE_MINT.toBase58(),'FEE_EVENT_IDENTITY_MISMATCH');
  const shares=(event.shareholders as {address:PublicKey;share_bps:number}[]).map(item=>({address:key(item.address),share_bps:item.share_bps})) satisfies FeeRecipient[];
  requireCondition(sameRecipientAllocations(shares,recipients),'FEE_EVENT_SHARE_MISMATCH');
  const distributed=lamports(String(event.distributed));
  requireCondition(Array.isArray(transaction.balances),'MALFORMED_FEE_TRANSACTION_OR_EVENT');
  const seenBalances=new Set<string>();
  for(let i=0;i<transaction.balances.length;i++){
   requireCondition(Object.hasOwn(transaction.balances,i),'MALFORMED_FEE_TRANSACTION_OR_EVENT');
   const balance=transaction.balances[i];
   requireCondition(balance!==null&&typeof balance==='object'&&!Array.isArray(balance)&&typeof balance.address==='string'&&balance.address.length>0,'MALFORMED_FEE_TRANSACTION_OR_EVENT');
   requireCondition(!seenBalances.has(balance.address),'DUPLICATE_BALANCE_ACCOUNT');
   seenBalances.add(balance.address);
  }
  let eligible=0n,platform=0n;const fee=lamports(transaction.network_fee_lamports);
  for(const recipient of recipients){const balance=transaction.balances.find(item=>item.address===recipient.address);requireCondition(balance,'RECIPIENT_BALANCE_UNAVAILABLE');const credit=lamports(balance.post_lamports)-lamports(balance.pre_lamports)+(recipient.address===transaction.fee_payer?fee:0n);requireCondition(credit>=0n,'UNEXPLAINED_RECIPIENT_DEBIT');eligible+=credit;if(recipient.address===policy.platform_recipient)platform=credit;}
  requireCondition(eligible<=distributed,'RECEIPTS_EXCEED_SOURCE_DISTRIBUTION');
  return {status:'finalized',receipt:frozen({receipt_id:`${binding.network}:${signature}:${index}`,economy_id:binding.economy_id,network:binding.network,genesis_hash:binding.genesis_hash,mint_address:binding.mint_address,transaction_signature:signature,slot:statusSlot,event_index:index,status:'finalized',source:'pump_shared_creator_distribution',fee_basis:'creator_fees_received',eligible_received_lamports:amount(eligible),platform_received_lamports:amount(platform),source_distributed_lamports:amount(distributed),source_dust_lamports:amount(distributed-eligible),policy_version:policy.version})};
 }catch(error){if(error instanceof RpcReadError)return {status:'inconclusive',reason:error.message};return {status:'rejected',reason:error instanceof LaunchError?error.code:'MALFORMED_FEE_TRANSACTION_OR_EVENT'};}
}
