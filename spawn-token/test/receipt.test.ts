import { describe,expect,it,vi } from 'vitest';
import { PublicKey,Keypair,Transaction,type AccountInfo } from '@solana/web3.js';
import { BorshAccountsCoder,type Idl, BN } from '@coral-xyz/anchor';
import { MintLayout,NATIVE_MINT,TOKEN_2022_PROGRAM_ID,TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { pumpIdl,bondingCurvePda,feeSharingConfigPda,PUMP_PROGRAM_ID } from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import * as metadata from '../src/metadata.js';
import { prepareLaunch,validatePreparedLaunch } from '../src/launch.js';
import * as candidate from '../src/receipt.js';
import type { LaunchInput,PreparedLaunch,ReceiptRpc,ReceiptResult,Clock,VerifiedReceipt } from '../src/types.js';
import { input,rpc,clock } from './fixtures.js';
const api=candidate as unknown as {
 verifyLaunchReceipt(launch:PreparedLaunch,signature:string,rpc:ReceiptRpc,clock?:Clock):Promise<ReceiptResult>;
 receiptLinkDecision(receipt:VerifiedReceipt,existing?:VerifiedReceipt):'new'|'duplicate';
};
// Public synthetic test vector keys with fake genesis. Never network-used or user credentials.
const wallet=Keypair.fromSeed(new Uint8Array(32).fill(17)),mint=Keypair.fromSeed(new Uint8Array(32).fill(19));
const account=(data:Buffer,owner:PublicKey):AccountInfo<Buffer>=>({data,owner,executable:false,lamports:2000000,rentEpoch:0});
const fixture=async(overrides:Partial<ReceiptRpc>={},metadata_uri=input.metadata_uri,curveCreator:PublicKey=wallet.publicKey,quoteMint:PublicKey=PublicKey.default,name=input.name,legacyFields:Partial<Pick<LaunchInput,'symbol'|'intent_id'|'agent_id'>>={})=>{
 const launch=await prepareLaunch({...input,...legacyFields,name,metadata_uri,wallet_public_key:wallet.publicKey.toBase58(),mint_address:mint.publicKey.toBase58()},rpc(),clock);
 const tx=Transaction.from(Buffer.from(launch.unsigned_transaction_base64,'base64'));tx.partialSign(wallet,mint);
 const signature=bs58.encode(tx.signature!);
 const mintData=Buffer.alloc(166);MintLayout.encode({mintAuthorityOption:0,mintAuthority:PublicKey.default,supply:1000000000000000n,decimals:6,isInitialized:true,freezeAuthorityOption:0,freezeAuthority:PublicKey.default},mintData);mintData[165]=1;
 const fields=(pumpIdl.types.find(t=>t.name==='BondingCurve')!.type as any).fields;
 const curveRecord:Record<string,unknown>=Object.fromEntries(fields.map((f:any)=>[f.name,f.type==='bool'?false:f.type==='pubkey'?PublicKey.default:new BN(0)]));curveRecord.creator=curveCreator;curveRecord.quote_mint=quoteMint;
 const curveData=await new BorshAccountsCoder(pumpIdl as Idl).encode('BondingCurve',curveRecord);
 const curve=bondingCurvePda(mint.publicKey).toBase58();
 const provider:ReceiptRpc={getGenesisHash:async()=>launch.expected_genesis_hash,getSignatureStatus:async()=>({confirmation_status:'finalized',err:null,slot:123}),getTransaction:async()=>({message_base64:launch.unsigned_message_base64,signatures:tx.signatures.map(s=>bs58.encode(s.signature!)),meta_err:null,slot:123}),getAccount:async address=>address===launch.mint_address?account(mintData,TOKEN_2022_PROGRAM_ID):address===curve?account(curveData,PUMP_PROGRAM_ID):null,...overrides};
 return {launch,signature,provider,mintData,curveData,curve};
};
describe('independent finalized receipt verification, fake RPC only',()=>{
 it('verifies exact official creation, cryptographic signers and Token2022 variable-size mint before linkage',async()=>{
  const f=await fixture();const result=await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock);
  expect(result.status).toBe('finalized');if(result.status!=='finalized')throw new Error('missing receipt');
  expect(result.receipt).toMatchObject({intent_id:f.launch.intent_id,message_hash:f.launch.message_hash,transaction_signature:f.signature,wallet_public_key:f.launch.wallet_public_key,creator_public_key:f.launch.wallet_public_key,mint_address:f.launch.mint_address,metadata_uri:f.launch.metadata_uri,pump_program:PUMP_PROGRAM_ID.toBase58(),token_program:TOKEN_2022_PROGRAM_ID.toBase58(),decimals:6,slot:123});
 });
 it.each(['processed','confirmed',null] as const)('does not link %s status',async(confirmation_status)=>{const f=await fixture({getSignatureStatus:async()=>({confirmation_status,err:null,slot:123})});const r=await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock);expect(r.status).toBe(confirmation_status==='confirmed'?'confirmed':'inconclusive');});
 it('reconciles a historical zero network-fee quote against a finalized receipt',async()=>{
  const f=await fixture();const historical=structuredClone(f.launch);
  historical.quote.network_fee_lamports='0' as typeof historical.quote.network_fee_lamports;
  historical.quote.estimated_total_lamports=historical.quote.account_rent_lamports;
  historical.review.quote=structuredClone(historical.quote);
  const result=await api.verifyLaunchReceipt(historical,f.signature,f.provider,clock);
  expect(result.status).toBe('finalized');
 });
 it('reconciles after fee sharing rewrites the curve creator to the sharing config PDA',async()=>{
  const f=await fixture({},input.metadata_uri,feeSharingConfigPda(mint.publicKey));
  const result=await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock);
  expect(result.status).toBe('finalized');
  if(result.status==='finalized')expect(result.receipt.creator_public_key).toBe(f.launch.wallet_public_key);
 });
 it('accepts the explicit native quote mint the economy resolver accepts',async()=>{
  const f=await fixture({},input.metadata_uri,wallet.publicKey,NATIVE_MINT);
  expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('finalized');
 });
 it('still rejects a non-native quote mint',async()=>{
  const f=await fixture({},input.metadata_uri,wallet.publicKey,Keypair.fromSeed(new Uint8Array(32).fill(29)).publicKey);
  expect(await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).toEqual({status:'rejected',reason:'BONDING_CURVE_CREATOR_OR_MODE_MISMATCH'});
 });
 it('still rejects a bonding curve creator that is neither wallet nor sharing config',async()=>{
  const f=await fixture({},input.metadata_uri,Keypair.fromSeed(new Uint8Array(32).fill(23)).publicKey);
  expect(await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).toEqual({status:'rejected',reason:'BONDING_CURVE_CREATOR_OR_MODE_MISMATCH'});
 });
 it('retains unknown history without inferring failure from timeout',async()=>{const f=await fixture({getSignatureStatus:async()=>null});expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,{now:()=>new Date('2026-10-04T00:00:00.000Z')})).status).toBe('inconclusive');});
 it('does not link missing finalized transaction',async()=>{const f=await fixture({getTransaction:async()=>null});expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('inconclusive');});
 it('rejects network mismatch',async()=>{const f=await fixture({getGenesisHash:async()=> 'FOREIGN_CHAIN'});expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('rejected');});
 it('reports finalized transaction error without link',async()=>{const f=await fixture({getSignatureStatus:async()=>({confirmation_status:'finalized',err:'error',slot:123})});expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('failed');});
 it('rejects transaction meta error',async()=>{const f=await fixture();const tx=(await f.provider.getTransaction(f.signature))!;f.provider.getTransaction=async()=>({...tx,meta_err:{InstructionError:[1,'failed']}});expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('failed');});
 it('does not call unfinalized errors final failure',async()=>{const f=await fixture({getSignatureStatus:async()=>({confirmation_status:'confirmed',err:'error',slot:123})});expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('inconclusive');});
 it('rejects spoofed submission signature',async()=>{const f=await fixture();expect((await api.verifyLaunchReceipt(f.launch,bs58.encode(Buffer.alloc(64,1)),f.provider,clock)).status).toBe('rejected');});
 it.each(['!!!','',null as unknown as string])('surfaces INVALID_TRANSACTION_SIGNATURE on malformed signature %j',async(badSig)=>{
  const f=await fixture();
  expect(await api.verifyLaunchReceipt(f.launch,badSig,f.provider,clock)).toEqual({status:'rejected',reason:'INVALID_TRANSACTION_SIGNATURE'});
 });
 it('rejects invalid transaction signatures',async()=>{const f=await fixture();const tx=(await f.provider.getTransaction(f.signature))!;f.provider.getTransaction=async()=>({...tx,signatures:[f.signature,bs58.encode(Buffer.alloc(64,1))]});expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('rejected');});
 it.each(['mint_address','wallet_public_key','metadata_uri','network','name','symbol'] as const)('rejects authoritative intent %s mismatch',async(field)=>{const f=await fixture();const value=field==='mint_address'?input.mint_address:field==='wallet_public_key'?input.wallet_public_key:field==='metadata_uri'?'https://assets.example.org/evil.json':field==='network'?'mainnet-beta':'Different';expect((await api.verifyLaunchReceipt({...f.launch,[field]:value},f.signature,f.provider,clock)).status).toBe('rejected');});
 it('rejects program-mutated transaction',async()=>{const f=await fixture();const tx=Transaction.from(Buffer.from(f.launch.unsigned_transaction_base64,'base64'));tx.instructions[1]!.programId=TOKEN_PROGRAM_ID;f.provider.getTransaction=async()=>({message_base64:tx.serializeMessage().toString('base64'),signatures:[f.signature,bs58.encode(Buffer.alloc(64,1))],meta_err:null,slot:123});expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('rejected');});
 it('rejects legacy token owner',async()=>{const f=await fixture();f.provider.getAccount=async address=>address===f.launch.mint_address?account(f.mintData,TOKEN_PROGRAM_ID):account(f.curveData,PUMP_PROGRAM_ID);expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('rejected');});
 it('rejects wrong decimals',async()=>{const f=await fixture();f.mintData[44]=9;expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('rejected');});
 it('rejects bonding curve foreign program owner',async()=>{const f=await fixture();f.provider.getAccount=async address=>address===f.launch.mint_address?account(f.mintData,TOKEN_2022_PROGRAM_ID):account(f.curveData,TOKEN_PROGRAM_ID);expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('rejected');});
 it('treats unavailable finalized accounts as inconclusive',async()=>{const f=await fixture({getAccount:async()=>null});expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('inconclusive');});
 it('rejects slot inconsistency',async()=>{const f=await fixture();const tx=(await f.provider.getTransaction(f.signature))!;f.provider.getTransaction=async()=>({...tx,slot:124});expect((await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).status).toBe('rejected');});
 it('rejects mismatched transaction slot even when meta_err is non-null',async()=>{
  const f=await fixture();const tx=(await f.provider.getTransaction(f.signature))!;
  f.provider.getTransaction=async()=>({...tx,slot:124,meta_err:{InstructionError:[1,'failed']}});
  expect(await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).toEqual({status:'rejected',reason:'FINALITY_SLOT_MISMATCH'});
 });
 it('rejects malformed signature status missing err instead of reporting terminal chain failure',async()=>{
  const finalizedMissing=await fixture({getSignatureStatus:async()=>({confirmation_status:'finalized',slot:123} as unknown as Awaited<ReturnType<ReceiptRpc['getSignatureStatus']>>)});
  expect(await api.verifyLaunchReceipt(finalizedMissing.launch,finalizedMissing.signature,finalizedMissing.provider,clock)).toEqual({status:'rejected',reason:'INVALID_SIGNATURE_STATUS'});
  const confirmedMissing=await fixture({getSignatureStatus:async()=>({confirmation_status:'confirmed',slot:123} as unknown as Awaited<ReturnType<ReceiptRpc['getSignatureStatus']>>)});
  expect(await api.verifyLaunchReceipt(confirmedMissing.launch,confirmedMissing.signature,confirmedMissing.provider,clock)).toEqual({status:'rejected',reason:'INVALID_SIGNATURE_STATUS'});
 });
 it('rejects malformed transaction observation missing meta_err instead of reporting terminal transaction failure',async()=>{
  const f=await fixture();const tx=(await f.provider.getTransaction(f.signature))!;
  const {meta_err:_omitted,...withoutMetaErr}=tx;
  f.provider.getTransaction=async()=>withoutMetaErr as unknown as Awaited<ReturnType<ReceiptRpc['getTransaction']>>;
  expect(await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock)).toEqual({status:'rejected',reason:'INVALID_TRANSACTION_META_ERROR'});
 });
 it('is idempotent for same verified link and rejects duplicate conflicting mint',async()=>{
  const f=await fixture();const r=await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock);if(r.status!=='finalized')throw new Error('missing verified');
  expect(api.receiptLinkDecision(r.receipt)).toBe('new');expect(api.receiptLinkDecision(r.receipt,{...r.receipt,verified_at:'2026-10-03T22:00:00.000Z'})).toBe('duplicate');
  expect(()=>api.receiptLinkDecision({...r.receipt,mint_address:input.mint_address,bonding_curve_address:bondingCurvePda(new PublicKey(input.mint_address)).toBase58()},r.receipt)).toThrow('CONFLICT');
 });
});

describe('receipt immutable snapshot',()=>{
 it('ignores caller mutation after validation before RPC returns',async()=>{
  const f=await fixture();f.provider.getGenesisHash=async()=>{f.launch.metadata_hash=`sha256:${'b'.repeat(64)}`;return input.expected_genesis_hash;};
  const result=await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock);
  expect(result.status).toBe('finalized');if(result.status==='finalized')expect(result.receipt.metadata_hash).toBe(input.metadata_hash);
 });
});

describe('checked receipt identity',()=>{
 it('rejects changed finalized slot/program/creator/decimals despite same signature',async()=>{
  const f=await fixture();const r=await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock);if(r.status!=='finalized')throw new Error('missing verified');
  expect(()=>api.receiptLinkDecision({...r.receipt,slot:124},r.receipt)).toThrow('CONFLICT');
for(const change of [{pump_program:input.wallet_public_key},{creator_public_key:input.wallet_public_key},{decimals:9}])expect(()=>api.receiptLinkDecision({...r.receipt,...change} as VerifiedReceipt,r.receipt)).toThrow('UNVERIFIED_RECEIPT');
 });
});

it('reconciles a finalized .example creation without reopening new signing or linking',async()=>{
 const uri='https://corporate.example/meta.json';
 await expect(prepareLaunch({...input,metadata_uri:uri},rpc(),clock)).rejects.toMatchObject({code:'INVALID_PUBLIC_URL'});
 // Reproduce the prior admission rule only while creating the offline fixture.
 const prior=vi.spyOn(metadata,'validatePublicHttps').mockImplementation(metadata.validateStoredLaunchUri);
 const f=await fixture({},uri).finally(()=>prior.mockRestore());
 await expect(validatePreparedLaunch(f.launch)).rejects.toMatchObject({code:'INVALID_PUBLIC_URL'});
 const result=await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock);
 expect(result.status).toBe('finalized');
 if(result.status==='finalized'){
  expect(result.receipt.metadata_uri).toBe(uri);
  expect(api.receiptLinkDecision(result.receipt,{...result.receipt})).toBe('duplicate');
  expect(()=>api.receiptLinkDecision(result.receipt)).toThrow('UNVERIFIED_RECEIPT');
 }
});

// Design by @murtapiah1980-ops: a launch made before a name rule must still reconcile.
it('reconciles and links a launch whose look-alike name predates the rule, without reopening signing',async()=>{
 const name='N\u0435on Karaoke';
 await expect(prepareLaunch({...input,name},rpc(),clock)).rejects.toMatchObject({code:'INVALID_NAME'});
 const before=vi.spyOn(metadata,'requirePlainName').mockImplementation(()=>{});
 const f=await fixture({},input.metadata_uri,wallet.publicKey,PublicKey.default,name).finally(()=>before.mockRestore());
 await expect(validatePreparedLaunch(f.launch)).rejects.toMatchObject({code:'INVALID_NAME'});
 const result=await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock);
 if(result.status!=='finalized')throw new Error('not finalized');
 expect(api.receiptLinkDecision(result.receipt)).toBe('new');
 expect(api.receiptLinkDecision(result.receipt,{...result.receipt})).toBe('duplicate');
});

// #3779 — the private-use ban must not invalidate a genuinely finalized
// launch prepared under the old text rule. This fixture uses only synthetic
// keys, the real SDK transaction encoder/verifier and fake RPC responses.
describe('historical private-use token text compatibility',()=>{
 const name='Neon\uE000Karaoke',symbol='SP\uE001WN';
 it('refuses fresh private-use launch name and symbol before any RPC read',async()=>{
  const getGenesisHash=vi.fn(async()=>input.expected_genesis_hash);
  await expect(prepareLaunch({...input,name},rpc({getGenesisHash}),clock)).rejects.toMatchObject({code:'INVALID_NAME'});
  await expect(prepareLaunch({...input,symbol},rpc({getGenesisHash}),clock)).rejects.toMatchObject({code:'INVALID_SYMBOL'});
  expect(getGenesisHash).not.toHaveBeenCalled();
 });
 it.each([
  {label:'historical name and symbol',fields:{symbol}},
  {label:'historical name, symbol and original identifiers',fields:{symbol,intent_id:'launch_\uE002old',agent_id:'agent_\uE003old'}},
 ])('reconstructs and links the original $label without reopening signing',async({fields})=>{
  // Disable only the Co guard for fixture preparation, using a validation
  // copy with equal UTF-8 byte widths; the actual SDK sees the old text.
  // Restore before invoking any current historical or fresh validator.
  const validate:typeof metadata.validateText=metadata.validateText;
  const prior=vi.spyOn(metadata,'validateText').mockImplementation((value,maxBytes,code,options)=>{
   const copy=typeof value==='string'?value.replace(/\p{Co}/gu,c=>c.codePointAt(0)!>0xffff?'\u{10000}':'\u4e00'):value;
   validate(copy,maxBytes,code,options);
  });
  const f=await fixture({},input.metadata_uri,wallet.publicKey,PublicKey.default,name,fields).finally(()=>prior.mockRestore());
  await expect(validatePreparedLaunch(f.launch)).rejects.toMatchObject({name:'LaunchError',code:fields.intent_id?'INVALID_INTENT':'INVALID_NAME'});
  const result=await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,clock);
  expect(result.status).toBe('finalized');if(result.status!=='finalized')throw new Error('missing historical receipt');
  expect(result.receipt.intent_id).toBe(f.launch.intent_id);
  expect(result.receipt.parameters_hash).toBe(f.launch.parameters_hash);
  expect(result.receipt.message_hash).toBe(f.launch.message_hash);
  expect(api.receiptLinkDecision(result.receipt)).toBe('new');
  expect(api.receiptLinkDecision(result.receipt,{...result.receipt})).toBe('duplicate');
  expect((await api.verifyLaunchReceipt({...f.launch,symbol:'SPOOF'},f.signature,f.provider,clock)).status).toBe('rejected');
 });
});
