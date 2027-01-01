import {describe,expect,it} from 'vitest';
import {PublicKey} from '@solana/web3.js';
import {BorshCoder,type Idl} from '@coral-xyz/anchor';
import {PUMP_PROGRAM_ID,PUMP_EVENT_AUTHORITY_PDA,feeSharingConfigPda,bondingCurvePda,pumpIdl} from '@pump-fun/pump-sdk';
import {NATIVE_MINT} from '@solana/spl-token';
import bs58 from 'bs58';
import {buildUnsignedEconomyPlan,createEconomyPolicy,verifyEconomyFeeReceipt} from '../src/index.js';
import {canonicalJson,sha256} from '../src/metadata.js';
import type {EconomyBinding,EconomyChainState,EconomyReceiptRpc,FeeTransactionObservation,UnsignedEconomyPlan} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

const PLATFORM=new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const SIG=bs58.encode(new Uint8Array(64).fill(21));
const CONFIG=feeSharingConfigPda(new PublicKey(MINT)).toBase58();

const baseBinding:EconomyBinding={
 economy_id:'economy_01',agent_id:'agent_01',owner_id:'owner_01',launch_intent_id:'launch_01',
 network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',mint_address:MINT,creator_public_key:WALLET,
 launch_signature:'launch-sig',launch_slot:42,
};
const policy=createEconomyPolicy({
 economy_id:baseBinding.economy_id,owner_id:baseBinding.owner_id,version:1,
 fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',
 platform_recipient:PLATFORM,other_recipients:[{address:WALLET,share_bps:8000}],
 allowed_actions:['propose_fee_setup','propose_fee_claim'],
 max_proposal_lamports:'10000',max_reserved_lamports:'10000',
});
const sharing={
 version:2,status:'active' as const,admin:WALLET,admin_revoked:true,
 shareholders:[{address:PLATFORM,share_bps:2000},{address:WALLET,share_bps:8000}],
};

async function makePlan(observedSlot=45):Promise<UnsignedEconomyPlan>{
 const state:EconomyChainState={
  ...baseBinding,slot:observedSlot,creator_public_key:CONFIG,phase:'bonding_curve',
  holder_rewards:false,cashback:false,mayhem:false,quote_mint:NATIVE_MINT.toBase58(),
  sharing_config:sharing,
 };
 return buildUnsignedEconomyPlan(baseBinding,policy,state,{plan_id:'plan_01',fee_payer:WALLET,action:'distribute_creator_fees'});
}

async function rehashPlan(plan:UnsignedEconomyPlan,patch:Partial<UnsignedEconomyPlan>):Promise<UnsignedEconomyPlan>{
 const {plan_hash:_old,...unsigned}={...plan,...patch};
 return {...unsigned,plan_hash:await sha256(canonicalJson(unsigned))};
}

async function makeTx(plan:UnsignedEconomyPlan,slot=50,eventShareholders=sharing.shareholders):Promise<FeeTransactionObservation>{
 const {BN}=await import('@coral-xyz/anchor');
 const body=new BorshCoder(pumpIdl as Idl).types.encode('DistributeCreatorFeesEvent',{
  timestamp:new BN(1),mint:new PublicKey(MINT),bonding_curve:bondingCurvePda(new PublicKey(MINT)),
  sharing_config:new PublicKey(CONFIG),admin:new PublicKey(WALLET),
  shareholders:eventShareholders.map(x=>({address:new PublicKey(x.address),share_bps:x.share_bps})),
  distributed:new BN(100),quote_mint:NATIVE_MINT,
 });
 const discriminator=pumpIdl.events.find(x=>x.name==='DistributeCreatorFeesEvent')!.discriminator;
 const data=Buffer.concat([Buffer.from([228,69,165,46,81,203,154,29]),Buffer.from(discriminator),body]);
 return {
  slot,signatures:[SIG],fee_payer:WALLET,meta_err:null,network_fee_lamports:'5000',
  instructions:plan.instructions,
  inner_instructions:[{
   top_level_index:plan.instructions.length-1,program_id:PUMP_PROGRAM_ID.toBase58(),
   accounts:[PUMP_EVENT_AUTHORITY_PDA.toBase58()],data_base64:data.toString('base64'),
  }],
  balances:[
   {address:PLATFORM,pre_lamports:'10000',post_lamports:'10020'},
   {address:WALLET,pre_lamports:'10000',post_lamports:'5080'},
  ],
 };
}

function makeRpc(tx:FeeTransactionObservation|null,status:unknown={confirmation_status:'finalized',err:null,slot:50}):EconomyReceiptRpc{
 return {
  getGenesisHash:async()=>baseBinding.genesis_hash,
  getSignatureStatus:async()=>status as any,
  getFeeTransaction:async()=>tx,
 };
}

describe('verifyEconomyFeeReceipt slot and status shape guards',()=>{
 it('rejects plans whose observed_slot precedes binding.launch_slot even with a valid plan_hash',async()=>{
  const plan=await rehashPlan(await makePlan(45),{observed_slot:10});
  const tx=await makeTx(plan,20);
  const res=await verifyEconomyFeeReceipt(baseBinding,policy,plan,SIG,makeRpc(tx,{confirmation_status:'finalized',err:null,slot:20}));
  expect(res).toEqual({status:'rejected',reason:'FINALITY_SLOT_MISMATCH'});
 });

 it.each([-1,0,42.5,Number.NaN,Number.POSITIVE_INFINITY])('rejects invalid binding.launch_slot %s',async(badSlot)=>{
  const plan=await makePlan(45);
  const tx=await makeTx(plan,50);
  const res=await verifyEconomyFeeReceipt({...baseBinding,launch_slot:badSlot},policy,plan,SIG,makeRpc(tx));
  expect(res).toEqual({status:'rejected',reason:'FINALITY_SLOT_MISMATCH'});
 });

 it.each([-1,0])('rejects negative or pre-launch plan.observed_slot %s',async(badSlot)=>{
  const plan=await rehashPlan(await makePlan(45),{observed_slot:badSlot});
  const tx=await makeTx(plan,50);
  const res=await verifyEconomyFeeReceipt(baseBinding,policy,plan,SIG,makeRpc(tx));
  expect(res).toEqual({status:'rejected',reason:'FINALITY_SLOT_MISMATCH'});
 });

 it.each([-1,44,50.5,Number.NaN])('rejects non-finalized confirmed status with invalid or pre-observation slot %s',async(badSlot)=>{
  const plan=await makePlan(45);
  const res=await verifyEconomyFeeReceipt(baseBinding,policy,plan,SIG,makeRpc(null,{confirmation_status:'confirmed',err:null,slot:badSlot}));
  expect(res).toEqual({status:'rejected',reason:'FINALITY_SLOT_MISMATCH'});
 });

 it.each([[],'confirmed',123])('rejects non-object signature status %j instead of treating it as inconclusive',async(badStatus)=>{
  const plan=await makePlan(45);
  const res=await verifyEconomyFeeReceipt(baseBinding,policy,plan,SIG,makeRpc(null,badStatus));
  expect(res).toEqual({status:'rejected',reason:'FINALITY_SLOT_MISMATCH'});
 });

 it.each(['bogus','Finalized',123,{},undefined])('rejects unknown confirmation_status %j with INVALID_SIGNATURE_STATUS instead of AWAITING_FINALITY',async(badStatus)=>{
  const plan=await makePlan(45);
  const res=await verifyEconomyFeeReceipt(baseBinding,policy,plan,SIG,makeRpc(await makeTx(plan,50),{confirmation_status:badStatus,err:null,slot:50}));
  expect(res).toEqual({status:'rejected',reason:'INVALID_SIGNATURE_STATUS'});
 });

 it('keeps the known confirmation_status values on their existing paths',async()=>{
  const plan=await makePlan(45);
  const verify=(confirmation_status:unknown)=>verifyEconomyFeeReceipt(baseBinding,policy,plan,SIG,makeRpc(null,{confirmation_status,err:null,slot:50}));
  expect(await verify('confirmed')).toEqual({status:'confirmed',reason:'AWAITING_FINALITY'});
  expect(await verify('processed')).toEqual({status:'inconclusive',reason:'AWAITING_FINALITY'});
  expect(await verify(null)).toEqual({status:'inconclusive',reason:'AWAITING_FINALITY'});
  expect(await verify('finalized')).toEqual({status:'inconclusive',reason:'FINALIZED_TRANSACTION_UNAVAILABLE'});
 });

 it('rejects non-array transaction.signatures with SUBMISSION_IDENTITY_MISMATCH',async()=>{
  const plan=await makePlan(45);
  const tx={...(await makeTx(plan,50)),signatures:null as unknown as string[]};
  const res=await verifyEconomyFeeReceipt(baseBinding,policy,plan,SIG,makeRpc(tx));
  expect(res).toEqual({status:'rejected',reason:'SUBMISSION_IDENTITY_MISMATCH'});
 });

 it('rejects a fee event that duplicates one shareholder and omits the platform',async()=>{
  const plan=await makePlan(45);
  const tx=await makeTx(plan,50,[{address:WALLET,share_bps:8000},{address:WALLET,share_bps:8000}]);
  tx.balances[0]!.post_lamports=tx.balances[0]!.pre_lamports;
  const res=await verifyEconomyFeeReceipt(baseBinding,policy,plan,SIG,makeRpc(tx));
  expect(res).toEqual({status:'rejected',reason:'FEE_EVENT_SHARE_MISMATCH'});
 });

 it('rejects extra signatures beyond the sole fee-payer signer',async()=>{
  const plan=await makePlan(45);
  const tx=await makeTx(plan,50);
  // Control: the planned distribution has exactly one signer (the fee
  // payer) in both phases, so the single-signature observation finalizes.
  expect((await verifyEconomyFeeReceipt(baseBinding,policy,plan,SIG,makeRpc(tx))).status).toBe('finalized');
  const extra={...tx,signatures:[SIG,bs58.encode(new Uint8Array(64).fill(22))]};
  const res=await verifyEconomyFeeReceipt(baseBinding,policy,plan,SIG,makeRpc(extra));
  expect(res).toEqual({status:'rejected',reason:'SUBMISSION_IDENTITY_MISMATCH'});
 });
});
