import { Connection,Message,PublicKey,VersionedTransaction } from '@solana/web3.js';
import { LaunchError,requireCondition,validateText } from './metadata.js';
import type { LaunchRpc,ReceiptRpc,Lamports,SimulationQuote } from './types.js';
// instanceof Uint8Array fails for bytes from another JavaScript realm
// (node:vm, a worker, an iframe); the intrinsic @@toStringTag getter does
// not. Buffer still passes.
const typedArrayTag=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype),Symbol.toStringTag)?.get;
function isUint8Array(value:unknown):value is Uint8Array{return typedArrayTag?.call(value)==='Uint8Array';}
// The PublicKey constructor also coerces numbers and byte arrays, and
// throws a raw web3.js Error on malformed base58; the adapter boundary
// refuses both as the typed code the rest of spawn-token matches on.
function publicKeyArg(value:string):PublicKey{
  requireCondition(typeof value==='string'&&value.length>0,'INVALID_PUBLIC_KEY');
  try{return new PublicKey(value);}catch{throw new LaunchError('INVALID_PUBLIC_KEY');}
}
function numberLamports(value:number):Lamports{requireCondition(Number.isSafeInteger(value)&&value>=0,'UNSAFE_RPC_LAMPORT_AMOUNT');return String(value) as Lamports;}
function safeSlot(value:unknown,code:string):number{requireCondition(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0,code);return value;}
function denseStrings(value:unknown,code:string):string[]{
  requireCondition(Array.isArray(value)&&value.length>0,code);
  const out:string[]=[];
  for(let i=0;i<value.length;i++){
    requireCondition(i in value&&typeof value[i]==='string'&&value[i].length>0,code);
    // A Solana transaction carries each signer's signature once; a repeated
    // entry is not a signature list any real transaction could have.
    requireCondition(!out.includes(value[i] as string),code);
    out.push(value[i] as string);
  }
  return out;
}
const BASE64_PATTERN=/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONFIRMATION_STATUSES=new Set(['processed','confirmed','finalized']);
/** Adapt an existing configured RPC connection. This wrapper exposes no signing, transport or wallet methods. */
export function createSolanaRpcAdapters(connection:Connection):{launch:LaunchRpc;receipt:ReceiptRpc}{
  // The declared contract is Promise<string>; a malformed RPC answer must not
  // reach callers dressed as a genesis hash. No base58 format check, so fake
  // genesis values in fixtures stay valid.
  const genesisHash=async():Promise<string>=>{
    const value=await connection.getGenesisHash();
    // Same text standard receipt.ts applies to genesis_hash: blank,
    // untrimmed, control-bearing, lone-surrogate and oversize answers
    // fail closed too, not just non-string/empty ones.
    validateText(value,256,'INVALID_GENESIS_HASH');
    return value;
  };
  const launch:LaunchRpc={
    getGenesisHash:genesisHash,
    getProgramAccount:async program=>{
      const account=await connection.getAccountInfo(publicKeyArg(program),'confirmed');
      if(account===null||account===undefined)return null;
      requireCondition(typeof account==='object'&&!Array.isArray(account),'INVALID_PROGRAM_ACCOUNT');
      const executable=account.executable;
      requireCondition(typeof executable==='boolean','INVALID_PROGRAM_ACCOUNT');
      return {executable};
    },
    getLatestBlockhash:async()=>{
      const value=await connection.getLatestBlockhash('confirmed');
      requireCondition(value!=null&&typeof value==='object'&&!Array.isArray(value),'INVALID_BLOCKHASH_RESPONSE');
      const blockhash=value.blockhash;
      const lastValidBlockHeight=value.lastValidBlockHeight;
      requireCondition(typeof blockhash==='string'&&blockhash.length>0&&Number.isSafeInteger(lastValidBlockHeight)&&lastValidBlockHeight>=0,'INVALID_BLOCKHASH_RESPONSE');
      return {blockhash,last_valid_block_height:lastValidBlockHeight};
    },
    getBlockHeight:async()=>safeSlot(await connection.getBlockHeight('confirmed'),'INVALID_BLOCK_HEIGHT'),
    getFeeForMessage:async bytes=>{
      requireCondition(typeof bytes==='string'&&bytes.length>0&&BASE64_PATTERN.test(bytes),'INVALID_MESSAGE_BASE64');
      const rawBytes=Buffer.from(bytes,'base64');
      requireCondition(rawBytes.toString('base64')===bytes,'INVALID_MESSAGE_BASE64');
      let message:Message;
      try{
        message=Message.from(rawBytes);
        // Message.from can ignore trailing bytes. Quote only the exact message supplied.
        requireCondition(rawBytes.equals(message.serialize()),'INVALID_MESSAGE_BASE64');
      }catch{throw new LaunchError('INVALID_MESSAGE_BASE64');}
      const result=await connection.getFeeForMessage(message,'confirmed');
      requireCondition(result!=null&&typeof result==='object'&&!Array.isArray(result)&&Object.hasOwn(result,'value'),'INVALID_FEE_RESPONSE');
      const value=result.value;
      return value===null?null:numberLamports(value);
    },
    async simulateAndQuote(transaction){
      requireCondition(transaction!=null&&typeof transaction==='object'&&transaction.feePayer!=null,'MISSING_PAYER');
      const message=transaction.compileMessage();
      const addresses=message.accountKeys.filter((_,i)=>message.isAccountWritable(i));
      const payerIndex=addresses.findIndex(key=>key.equals(transaction.feePayer!));
      requireCondition(payerIndex>=0,'MISSING_PAYER');
      const before=await connection.getMultipleAccountsInfoAndContext(addresses,{commitment:'confirmed'});
      requireCondition(before!=null&&typeof before==='object'&&!Array.isArray(before),'INVALID_ACCOUNT_SNAPSHOT');
      const beforeContext=before.context;
      const beforeValue=before.value;
      requireCondition(beforeContext!=null&&typeof beforeContext==='object'&&!Array.isArray(beforeContext),'INVALID_ACCOUNT_SNAPSHOT');
      const beforeSlot=beforeContext.slot;
      requireCondition(Number.isSafeInteger(beforeSlot)&&beforeSlot>=0&&Array.isArray(beforeValue),'INVALID_ACCOUNT_SNAPSHOT');
      requireCondition(beforeValue.length<=payerIndex||payerIndex in beforeValue,'INVALID_ACCOUNT_SNAPSHOT');
      const payerAccount=beforeValue[payerIndex];
      requireCondition(payerAccount===null||payerAccount===undefined||(typeof payerAccount==='object'&&!Array.isArray(payerAccount)),'INVALID_ACCOUNT_SNAPSHOT');
      const balance=payerAccount==null?0:payerAccount.lamports;
      const base:SimulationQuote={err:null,account_rent_lamports:null,wallet_balance_lamports:numberLamports(balance),rent_source:'simulation_account_allocations'};
      const simulation=await connection.simulateTransaction(new VersionedTransaction(message),{sigVerify:false,replaceRecentBlockhash:false,commitment:'confirmed',minContextSlot:beforeSlot,accounts:{encoding:'base64',addresses:addresses.map(key=>key.toBase58())}});
      requireCondition(simulation!=null&&typeof simulation==='object'&&!Array.isArray(simulation),'INVALID_SIMULATION_RESULT');
      const simValue=simulation.value;
      requireCondition(simValue!=null&&typeof simValue==='object'&&!Array.isArray(simValue)&&Object.hasOwn(simValue,'err'),'INVALID_SIMULATION_RESULT');
      const simErr=simValue.err;
      requireCondition(simErr!==undefined,'INVALID_SIMULATION_RESULT');
      if(simErr!==null)return {...base,err:simErr};
      const after=simValue.accounts;
      if(!Array.isArray(after)||after.length!==addresses.length||beforeValue.length!==addresses.length)return base;
      let rent=0n;
      for(let i=0;i<addresses.length;i++){
        if(i===payerIndex)continue;
        if(!(i in beforeValue)||!(i in after))return base;
        const previous=beforeValue[i];const current=after[i];
        const prevMissing=previous===null||previous===undefined;
        const currMissing=current===null||current===undefined;
        if(prevMissing&&currMissing)continue;
        if(!prevMissing){if(typeof previous!=='object'||Array.isArray(previous)||currMissing||typeof current!=='object'||Array.isArray(current)||numberLamports(previous.lamports)!==numberLamports(current.lamports))return base;continue;}
        if(currMissing||typeof current!=='object'||Array.isArray(current)||current.executable!==false)return base;
        const currentData=current.data;
        if(!Array.isArray(currentData)||currentData.length!==2||!(0 in currentData)||!(1 in currentData))return base;
        const rawB64=currentData[0];const encoding=currentData[1];
        if(typeof rawB64!=='string'||encoding!=='base64'||!BASE64_PATTERN.test(rawB64))return base;
        const data=Buffer.from(rawB64,'base64');
        if(data.toString('base64')!==rawB64)return base;
        const expectedRent=await connection.getMinimumBalanceForRentExemption(data.length,'confirmed');
        // Anything besides runtime account allocation rent is an unexplained debit and blocks preparation.
        if(numberLamports(current.lamports)!==numberLamports(expectedRent))return base;
        rent+=BigInt(expectedRent);
      }
      const fee=await connection.getFeeForMessage(message,'confirmed');
      if(!(payerIndex in after))return base;
      const payerAfter=after[payerIndex];
      if(!fee||typeof fee!=='object'||Array.isArray(fee)||!payerAfter||typeof payerAfter!=='object'||Array.isArray(payerAfter))return base;
      const feeValue=fee.value;
      if(feeValue===null||feeValue===undefined)return base;
      const paid=BigInt(numberLamports(balance))-BigInt(numberLamports(payerAfter.lamports));
      if(paid!==rent+BigInt(numberLamports(feeValue)))return base;
      return {...base,account_rent_lamports:String(rent) as Lamports};
    }
  };
  const receipt:ReceiptRpc={
    getGenesisHash:genesisHash,
    async getSignatureStatus(signature){
      const result=await connection.getSignatureStatuses([signature],{searchTransactionHistory:true});
      requireCondition(result!=null&&typeof result==='object'&&!Array.isArray(result),'INVALID_SIGNATURE_STATUS');
      const values=result.value;
      requireCondition(Array.isArray(values),'INVALID_SIGNATURE_STATUS');
      if(values.length===0)return null;
      // One signature was asked for; extra statuses are not evidence about it.
      requireCondition(values.length===1&&0 in values,'INVALID_SIGNATURE_STATUS');
      const value=values[0];
      if(value===null||value===undefined)return null;
      requireCondition(typeof value==='object'&&!Array.isArray(value)&&Object.hasOwn(value,'err'),'INVALID_SIGNATURE_STATUS');
      const err=value.err;
      requireCondition(err!==undefined,'INVALID_SIGNATURE_STATUS');
      const confirmationStatus=value.confirmationStatus;
      requireCondition(confirmationStatus===undefined||confirmationStatus===null||(typeof confirmationStatus==='string'&&CONFIRMATION_STATUSES.has(confirmationStatus)),'INVALID_SIGNATURE_STATUS');
      return {confirmation_status:confirmationStatus??null,err,slot:safeSlot(value.slot,'INVALID_STATUS_SLOT')};
    },
    async getTransaction(signature){
      const result=await connection.getTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0});
      if(result===null||result===undefined)return null;
      requireCondition(typeof result==='object'&&!Array.isArray(result),'MALFORMED_TRANSACTION_MESSAGE');
      const meta=result.meta;
      // Missing meta or meta.err does not prove execution success. Keep this lookup inconclusive.
      if(!meta||typeof meta!=='object'||Array.isArray(meta)||!Object.hasOwn(meta,'err'))return null;
      const metaErr=meta.err;
      if(metaErr===undefined)return null;
      const slot=safeSlot(result.slot,'INVALID_TRANSACTION_SLOT');
      const tx=result.transaction;
      requireCondition(tx!=null&&typeof tx==='object'&&!Array.isArray(tx),'INVALID_TRANSACTION_SIGNATURES');
      const signatures=denseStrings(tx.signatures,'INVALID_TRANSACTION_SIGNATURES');
      const message=tx.message;
      requireCondition(message!=null&&typeof message==='object'&&typeof message.serialize==='function','MALFORMED_TRANSACTION_MESSAGE');
      let serialized:unknown;
      try{serialized=message.serialize();}catch{throw new LaunchError('MALFORMED_TRANSACTION_MESSAGE');}
      const typedArrayProto=Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array;
      const typedArrayTag=Object.getOwnPropertyDescriptor(typedArrayProto,Symbol.toStringTag)!.get!;
      const typedArrayLength=Object.getOwnPropertyDescriptor(typedArrayProto,'length')!.get!;
      const typedArraySet=typedArrayProto.set;
      let serializedBytes:Uint8Array;
      try{
        if(typedArrayTag.call(serialized)!=='Uint8Array')throw new TypeError();
        const length=typedArrayLength.call(serialized) as number;
        serializedBytes=new Uint8Array(new ArrayBuffer(length));
        typedArraySet.call(serializedBytes,serialized as Uint8Array);
      }catch{
        throw new LaunchError('MALFORMED_TRANSACTION_MESSAGE');
      }
      const message_base64=Buffer.from(serializedBytes).toString('base64');
      return {message_base64,signatures,meta_err:metaErr,slot};
    },
    async getAccount(address,minimum_slot){
      requireCondition(Number.isSafeInteger(minimum_slot)&&minimum_slot>=0,'STALE_ACCOUNT_CONTEXT');
      const result=await connection.getAccountInfoAndContext(publicKeyArg(address),{commitment:'finalized',minContextSlot:minimum_slot});
      requireCondition(result!=null&&typeof result==='object'&&!Array.isArray(result),'STALE_ACCOUNT_CONTEXT');
      const context=result.context;
      requireCondition(context!=null&&typeof context==='object'&&!Array.isArray(context),'STALE_ACCOUNT_CONTEXT');
      const slot=context.slot;
      requireCondition(Number.isSafeInteger(slot)&&slot>=minimum_slot,'STALE_ACCOUNT_CONTEXT');
      const value=result.value;
      if(value===null||value===undefined)return null;
      // The declared return is AccountInfo<Buffer> | null; an incoherent RPC
      // value must not reach the receipt verifier dressed as chain evidence.
      requireCondition(typeof value==='object'&&!Array.isArray(value)
        &&typeof value.executable==='boolean'
        &&Number.isSafeInteger(value.lamports)&&value.lamports>=0
        &&value.owner!==null&&typeof value.owner==='object'&&typeof value.owner.toBase58==='function'
        &&isUint8Array(value.data),'INVALID_ACCOUNT_INFO');
      return value;
    }
  };
  return {launch,receipt};
}
