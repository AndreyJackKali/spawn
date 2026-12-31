import { Message,PublicKey,Transaction } from '@solana/web3.js';
import { BorshInstructionCoder,type Idl } from '@coral-xyz/anchor';
import { unpackMint,NATIVE_MINT,TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { pumpIdl,PUMP_SDK,bondingCurvePda,feeSharingConfigPda,normalizeQuoteMint } from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import { validateHistoricalPreparedLaunch,OFFICIAL_PUMP_PROGRAM,TOKEN_PROGRAM } from './launch.js';
import { LaunchError,isRecord,requireCondition,canonicalJson,validatePublicHttps,validateStoredReceiptUri,validateText } from './metadata.js';
import type { PreparedLaunch,ReceiptRpc,ReceiptResult,VerifiedReceipt,Clock } from './types.js';
class RpcReadError extends Error {}
async function read<T>(operation:()=>Promise<T>):Promise<T>{try{return await operation();}catch{throw new RpcReadError('RPC_READ_UNAVAILABLE');}}
function pubkey(value:unknown):string {requireCondition(value !== null && typeof value === 'object' && 'toBase58' in value && typeof value.toBase58 === 'function','INVALID_DECODED_PUBLIC_KEY');return value.toBase58() as string;}
function optionFalse(value:unknown):boolean {return value !== null && typeof value === 'object' && (value as Record<string,unknown>)['0'] === false;}
const ZERO_SIGNATURE=bs58.encode(Buffer.alloc(64));
const typedArrayProto=Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array;
const typedArrayTag=Object.getOwnPropertyDescriptor(typedArrayProto,Symbol.toStringTag)!.get!;
const typedArrayLength=Object.getOwnPropertyDescriptor(typedArrayProto,'length')!.get!;
const typedArraySet=typedArrayProto.set;
function snapshotAccountData(value:unknown):Buffer {
  if (typedArrayTag.call(value)!=='Uint8Array') throw new LaunchError('MALFORMED_TRANSACTION_OR_ACCOUNT');
  const byteLength=typedArrayLength.call(value) as number;
  const copy=Buffer.allocUnsafe(byteLength);
  typedArraySet.call(copy,value as Uint8Array);
  return copy;
}
function assertValidSignature(signature:unknown,code='INVALID_TRANSACTION_SIGNATURE'):asserts signature is string {
  requireCondition(typeof signature==='string'&&signature.length>0&&signature.length<=128,code);
  let decoded:Uint8Array;
  try{decoded=bs58.decode(signature);}catch{throw new LaunchError(code);}
  requireCondition(decoded.length===64 && signature !== ZERO_SIGNATURE,code);
}
function assertValidPublicKey(value:unknown,code:string):void {
  requireCondition(typeof value==='string'&&value.length>0&&value.length<=64,code);
  let key:PublicKey;
  try{key=new PublicKey(value);}catch{throw new LaunchError(code);}
  requireCondition(key.toBase58()===value && !key.equals(PublicKey.default),code);
}
const RECEIPT_FIELDS = ['intent_id','parameters_hash','message_hash','transaction_signature','network','genesis_hash','slot','verified_at','wallet_public_key','creator_public_key','mint_address','metadata_uri','metadata_hash','pump_program','token_program','decimals','bonding_curve_address','status'] as const;
const RECEIPT_FIELD_SET = new Set<string>(RECEIPT_FIELDS);
// verifyLaunchReceipt returns a plain object literal carrying exactly the
// receipt fields above as enumerable data properties, and a stored receipt
// row parses back to the same plain shape. Snapshot the caller's object
// through its descriptors, as launch input validation does, so the checks
// below and the identity comparison in receiptLinkDecision read one
// consistent receipt: a forged object carrying extra fields was previously
// accepted as a verified receipt, and a getter that changed mint_address
// between validation and the identity comparison could link as a duplicate
// of a receipt it never validated as.
function snapshotVerifiedReceipt(value:unknown):VerifiedReceipt {
  requireCondition(value !== null && typeof value === 'object' && !Array.isArray(value),'UNVERIFIED_RECEIPT');
  let proto: unknown;
  let protoParent: unknown = null;
  let ownKeys: (string | symbol)[];
  try {
    proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) {
      protoParent = Object.getPrototypeOf(proto);
    }
    ownKeys = Reflect.ownKeys(value);
  } catch {
    throw new LaunchError('UNVERIFIED_RECEIPT');
  }
  requireCondition(proto === Object.prototype || proto === null || protoParent === null, 'UNVERIFIED_RECEIPT');
  requireCondition(ownKeys.length === RECEIPT_FIELDS.length, 'UNVERIFIED_RECEIPT');
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of ownKeys) {
    requireCondition(typeof key === 'string' && RECEIPT_FIELD_SET.has(key), 'UNVERIFIED_RECEIPT');
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new LaunchError('UNVERIFIED_RECEIPT');
    }
    requireCondition(descriptor !== undefined && descriptor.enumerable === true && 'value' in descriptor, 'UNVERIFIED_RECEIPT');
    snapshot[key] = descriptor.value;
  }
  return snapshot as unknown as VerifiedReceipt;
}
function validateVerifiedReceipt(value:unknown,mode:'new'|'replay'):VerifiedReceipt {
  const r=snapshotVerifiedReceipt(value);
  requireCondition(r.status==='finalized','UNVERIFIED_RECEIPT');
  requireCondition(r.network==='mainnet-beta'||r.network==='devnet','UNVERIFIED_RECEIPT');
  // Hold a stored receipt to the shapes verifyLaunchReceipt can produce:
  // launch validation caps intent_id and expected_genesis_hash at 128
  // bytes and metadata_uri as a public https URL of at most 200 bytes,
  // every hash it records is a sha256: digest, and verified_at is a
  // canonical ISO timestamp. The genesis_hash a receipt records is the
  // RPC genesis, checked equal to that capped expected_genesis_hash, so
  // no produced receipt carries a longer one. A forged row carrying
  // 'not-a-hash' hashes, an http://localhost metadata URI, a prose
  // verified_at or an overlong genesis_hash was previously accepted as
  // a verified receipt.
  // A receipt links an already finalized intent; it does not admit a new
  // token name or a new intent. Both first linkage of an old launch and
  // replay must keep its immutable historical identifiers readable.
  validateText(r.intent_id,128,'UNVERIFIED_RECEIPT',{allowPrivateUse:true});
  validateText(r.genesis_hash,128,'UNVERIFIED_RECEIPT',{allowPrivateUse:true});
  for(const field of ['parameters_hash','message_hash','metadata_hash'] as const)
    requireCondition(typeof r[field]==='string'&&/^sha256:[0-9a-f]{64}$/.test(r[field]),'UNVERIFIED_RECEIPT');
  requireCondition(typeof r.verified_at==='string'&&Number.isFinite(Date.parse(r.verified_at))&&new Date(r.verified_at).toISOString()===r.verified_at,'UNVERIFIED_RECEIPT');
  try{
    if(mode==='replay')validateStoredReceiptUri(r.metadata_uri);
    else validatePublicHttps(r.metadata_uri,200);
  }catch{throw new LaunchError('UNVERIFIED_RECEIPT');}
  assertValidSignature(r.transaction_signature,'UNVERIFIED_RECEIPT');
  for(const field of ['mint_address','wallet_public_key','creator_public_key','pump_program','token_program','bonding_curve_address'] as const)assertValidPublicKey(r[field],'UNVERIFIED_RECEIPT');
  // The wallet and the mint are the two signers of the verified
  // transaction (the wallet is its fee payer), and verifyLaunchReceipt
  // checks both signatures, so no produced receipt names an off-curve
  // wallet or mint: an off-curve point has no private key and cannot
  // sign. The bonding curve is a PDA and stays off-curve by design.
  requireCondition(PublicKey.isOnCurve(new PublicKey(r.wallet_public_key).toBytes())&&PublicKey.isOnCurve(new PublicKey(r.mint_address).toBytes()),'UNVERIFIED_RECEIPT');
  // Slot 0 is the genesis slot: it carries no transactions, so the finalized
  // create_v2 transaction verifyLaunchReceipt records (its slot comes from
  // the finalized signature status and transaction observation, which must
  // agree) can never sit there. A forged row naming slot 0 was previously
  // accepted as a verified receipt.
  requireCondition(Number.isSafeInteger(r.slot)&&r.slot>=1&&Number.isSafeInteger(r.decimals)&&r.decimals>=0,'UNVERIFIED_RECEIPT');
  // Launch validation refuses a mint equal to the wallet (launch.ts), so a
  // stored receipt naming the wallet as its own mint can never be genuine.
  requireCondition(r.pump_program===OFFICIAL_PUMP_PROGRAM&&r.token_program===TOKEN_PROGRAM&&r.decimals===6&&r.creator_public_key===r.wallet_public_key&&r.mint_address!==r.wallet_public_key,'UNVERIFIED_RECEIPT');
  // verifyLaunchReceipt requires the mint account to be a non-executable,
  // Token-2022-owned, initialized mint, so no produced receipt names the
  // pump or token program account itself as the mint: both are executable
  // programs, not mint accounts a creation transaction initializes.
  requireCondition(r.mint_address!==r.pump_program&&r.mint_address!==r.token_program,'UNVERIFIED_RECEIPT');
  // verifyLaunchReceipt checks the create_v2 curve key against this PDA and records exactly it.
  requireCondition(r.bonding_curve_address===bondingCurvePda(new PublicKey(r.mint_address)).toBase58(),'UNVERIFIED_RECEIPT');
  return r;
}
/** Runs only against backend-controlled RPC and immutable stored intents. Expired signed messages may still finalize. */
export async function verifyLaunchReceipt(launch:PreparedLaunch,signature:string,rpc:ReceiptRpc,clock:Clock={now:()=>new Date()}):Promise<ReceiptResult>{
  try {
    launch=structuredClone(launch);
    await validateHistoricalPreparedLaunch(launch);
    assertValidSignature(signature);
    const genesis=await read(()=>rpc.getGenesisHash());requireCondition(genesis===launch.expected_genesis_hash,'NETWORK_GENESIS_MISMATCH');
    const rawStatus=await read(()=>rpc.getSignatureStatus(signature));
    if(rawStatus===null||rawStatus===undefined) return {status:'inconclusive',reason:'SIGNATURE_HISTORY_UNKNOWN'};
    requireCondition(typeof rawStatus==='object'&&!Array.isArray(rawStatus),'INVALID_STATUS_SLOT');
    const status=structuredClone(rawStatus);
    const statusSlot=status.slot;
    requireCondition(Number.isSafeInteger(statusSlot)&&statusSlot>=0,'INVALID_STATUS_SLOT');
    requireCondition(Object.hasOwn(status,'err')&&status.err!==undefined,'INVALID_SIGNATURE_STATUS');
    const statusErr=status.err;
    const confirmationStatus=status.confirmation_status;
    requireCondition(confirmationStatus===null||confirmationStatus==='processed'||confirmationStatus==='confirmed'||confirmationStatus==='finalized','INVALID_SIGNATURE_STATUS');
    if(confirmationStatus!=='finalized'){
      if(statusErr!==null) return {status:'inconclusive',reason:'NON_FINALIZED_ERROR'};
      return confirmationStatus==='confirmed'?{status:'confirmed',reason:'AWAITING_FINALITY'}:{status:'inconclusive',reason:'AWAITING_FINALITY'};
    }
    if(statusErr!==null) return {status:'failed',reason:'FINALIZED_CHAIN_ERROR'};
    const rawObservation=await read(()=>rpc.getTransaction(signature));
    if(rawObservation===null||rawObservation===undefined) return {status:'inconclusive',reason:'FINALIZED_TRANSACTION_UNAVAILABLE'};
    requireCondition(typeof rawObservation==='object'&&!Array.isArray(rawObservation),'FINALITY_SLOT_MISMATCH');
    const observation=structuredClone(rawObservation);
    const observationSlot=observation.slot;
    requireCondition(Number.isSafeInteger(observationSlot)&&observationSlot===statusSlot,'FINALITY_SLOT_MISMATCH');
    requireCondition(Object.hasOwn(observation,'meta_err')&&observation.meta_err!==undefined,'INVALID_TRANSACTION_META_ERROR');
    if(observation.meta_err!==null) return {status:'failed',reason:'FINALIZED_TRANSACTION_ERROR'};
    const messageBase64=observation.message_base64;
    requireCondition(messageBase64===launch.unsigned_message_base64,'INTENT_MESSAGE_MISMATCH');
    const signatures=observation.signatures;
    requireCondition(Array.isArray(signatures)&&signatures.length===2&&Object.hasOwn(signatures,0)&&Object.hasOwn(signatures,1)&&signatures[0]===signature&&typeof signatures[1]==='string','SUBMISSION_SIGNATURE_MISMATCH');
    const tx=Transaction.populate(Message.from(Buffer.from(messageBase64,'base64')),signatures);
    requireCondition(tx.verifySignatures(true),'INVALID_CHAIN_SIGNATURES');
    requireCondition(tx.feePayer?.toBase58()===launch.wallet_public_key,'PAYER_MISMATCH');
    requireCondition(tx.instructions.length===2 && tx.instructions[1]?.programId.toBase58()===OFFICIAL_PUMP_PROGRAM,'CREATION_PROGRAM_MISMATCH');
    const instruction=tx.instructions[1]!;
    const decoded=new BorshInstructionCoder(pumpIdl as Idl).decode(instruction.data);
    requireCondition(decoded?.name==='create_v2','NOT_OFFICIAL_CREATE_V2');
    const data=decoded.data as Record<string,unknown>;
    requireCondition(data.name===launch.name && data.symbol===launch.symbol && data.uri===launch.metadata_uri && pubkey(data.creator)===launch.wallet_public_key,'CREATOR_OR_METADATA_MISMATCH');
    requireCondition(data.is_mayhem_mode===false && optionFalse(data.is_cashback_enabled) && optionFalse(data.is_holder_reward),'UNSUPPORTED_CREATION_MODE');
    requireCondition(instruction.keys[0]?.pubkey.toBase58()===launch.mint_address && instruction.keys[5]?.pubkey.toBase58()===launch.wallet_public_key && instruction.keys[7]?.pubkey.toBase58()===TOKEN_PROGRAM,'MINT_PAYER_OR_TOKEN_PROGRAM_MISMATCH');
    const curveAddress=bondingCurvePda(new PublicKey(launch.mint_address)).toBase58();
    requireCondition(instruction.keys[2]?.pubkey.toBase58()===curveAddress,'BONDING_CURVE_PDA_MISMATCH');
    const rawMintAccount=await read(()=>rpc.getAccount(launch.mint_address,observationSlot));
    const rawCurveAccount=await read(()=>rpc.getAccount(curveAddress,observationSlot));
    if(rawMintAccount===null||rawMintAccount===undefined||rawCurveAccount===null||rawCurveAccount===undefined) return {status:'inconclusive',reason:'FINALIZED_ACCOUNTS_UNAVAILABLE'};
    const ownerBase58=(owner:unknown):string|null=>owner!==null&&typeof owner==='object'&&'toBase58' in owner&&typeof owner.toBase58==='function'?owner.toBase58() as string:null;
    requireCondition(typeof rawMintAccount==='object'&&!Array.isArray(rawMintAccount),'MINT_OWNER_MISMATCH');
    const mintExecutable=rawMintAccount.executable;
    const mintOwner=rawMintAccount.owner;
    const mintData=rawMintAccount.data;
    requireCondition(mintExecutable===false && ownerBase58(mintOwner)===TOKEN_PROGRAM,'MINT_OWNER_MISMATCH');
    const mintAccount={...rawMintAccount,executable:mintExecutable,owner:mintOwner,data:snapshotAccountData(mintData)};
    const mint=unpackMint(new PublicKey(launch.mint_address),mintAccount,TOKEN_2022_PROGRAM_ID);
    requireCondition(mint.isInitialized && mint.decimals===6,'MINT_DECIMALS_OR_INITIALIZATION_MISMATCH');
    requireCondition(typeof rawCurveAccount==='object'&&!Array.isArray(rawCurveAccount),'BONDING_CURVE_OWNER_MISMATCH');
    const curveExecutable=rawCurveAccount.executable;
    const curveOwner=rawCurveAccount.owner;
    const curveData=rawCurveAccount.data;
    requireCondition(curveExecutable===false && ownerBase58(curveOwner)===OFFICIAL_PUMP_PROGRAM,'BONDING_CURVE_OWNER_MISMATCH');
    const curveAccount={...rawCurveAccount,executable:curveExecutable,owner:curveOwner,data:snapshotAccountData(curveData)};
    const curve=PUMP_SDK.decodeBondingCurve(curveAccount);
    // Fee-sharing setup rewrites the curve creator to the mint's sharing-config PDA
    // (the economy state resolver expects exactly that), so delayed reconciliation of a
    // finalized creation must accept it; the create_v2 instruction creator checked above
    // remains the wallet recorded on the receipt.
    const curveCreator=curve.creator.toBase58();
    // The curve stores the native quote mint as either the zero key or the
    // explicit wrapped-SOL mint; the economy state resolver accepts both via
    // normalizeQuoteMint, so receipt verification must too or such a finalized
    // creation is terminally rejected and can never link.
    requireCondition((curveCreator===launch.wallet_public_key || curveCreator===feeSharingConfigPda(new PublicKey(launch.mint_address)).toBase58()) && !curve.isMayhemMode && !curve.isCashbackCoin && !curve.isHolderReward && normalizeQuoteMint(curve.quoteMint).equals(NATIVE_MINT),'BONDING_CURVE_CREATOR_OR_MODE_MISMATCH');
    requireCondition(isRecord(clock),'INVALID_VERIFICATION_CLOCK');
    // Like prepareLaunch's quoteTime: duck-typed rather than instanceof Date, since the browser bundle may get a Date from another realm.
    const nowFn=clock.now;
    requireCondition(typeof nowFn==='function','INVALID_VERIFICATION_CLOCK');
    const verifiedAt:unknown=nowFn.call(clock);
    requireCondition(isRecord(verifiedAt),'INVALID_VERIFICATION_CLOCK');
    const getTimeFn=verifiedAt.getTime;
    const toIsoFn=verifiedAt.toISOString;
    requireCondition(typeof getTimeFn === 'function' && typeof toIsoFn === 'function','INVALID_VERIFICATION_CLOCK');
    const ms=getTimeFn.call(verifiedAt);
    requireCondition(typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= 8.64e15,'INVALID_VERIFICATION_CLOCK');
    const expectedIso=new Date(ms).toISOString();
    const iso=toIsoFn.call(verifiedAt);
    requireCondition(typeof iso === 'string' && iso === expectedIso,'INVALID_VERIFICATION_CLOCK');
    // Verification cannot predate the launch it verifies: the quote is the
    // earliest moment this prepared launch existed. A clock before it (a
    // 1970 stamp on a 2026 quote) is a broken clock, not a receipt.
    // Verification after expires_at stays valid: an expired signed message
    // may still finalize, so expiry is not the lower bound.
    requireCondition(ms>=Date.parse(launch.quote.quoted_at),'INVALID_VERIFICATION_CLOCK');
    return {status:'finalized',receipt:{intent_id:launch.intent_id,parameters_hash:launch.parameters_hash,message_hash:launch.message_hash,transaction_signature:signature,network:launch.network,genesis_hash:genesis,slot:observationSlot,verified_at:expectedIso,wallet_public_key:launch.wallet_public_key,creator_public_key:launch.wallet_public_key,mint_address:launch.mint_address,metadata_uri:launch.metadata_uri,metadata_hash:launch.metadata_hash,pump_program:OFFICIAL_PUMP_PROGRAM,token_program:TOKEN_PROGRAM,decimals:6,bonding_curve_address:curveAddress,status:'finalized'}};
  }catch(error){
    if(error instanceof RpcReadError) return {status:'inconclusive',reason:error.message};
    return {status:'rejected',reason:error instanceof LaunchError?error.code:'MALFORMED_TRANSACTION_OR_ACCOUNT'};
  }
}
/** Call only after verifyLaunchReceipt. Backend must apply unique intent and (network,mint) constraints atomically. */
export function receiptLinkDecision(receipt:VerifiedReceipt,existing?:VerifiedReceipt):'new'|'duplicate'{
  // Only a match against an existing receipt can return duplicate. The
  // identity comparison below includes the complete original metadata URI.
  const validated=validateVerifiedReceipt(receipt,existing===undefined?'new':'replay');
  if(existing===undefined)return 'new';
  const validatedExisting=validateVerifiedReceipt(existing,'replay');
  const identity=(r:VerifiedReceipt)=>({intent_id:r.intent_id,parameters_hash:r.parameters_hash,message_hash:r.message_hash,transaction_signature:r.transaction_signature,network:r.network,genesis_hash:r.genesis_hash,mint_address:r.mint_address,wallet_public_key:r.wallet_public_key,metadata_uri:r.metadata_uri,metadata_hash:r.metadata_hash,creator_public_key:r.creator_public_key,slot:r.slot,pump_program:r.pump_program,token_program:r.token_program,decimals:r.decimals,bonding_curve_address:r.bonding_curve_address});
  requireCondition(canonicalJson(identity(validated))===canonicalJson(identity(validatedExisting)),'TOKEN_LINK_CONFLICT');return 'duplicate';
}
