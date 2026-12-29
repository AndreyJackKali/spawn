import {assert,DomainError,hash,type SqlLike} from "../common";
import {idSchema} from "./contracts";
import type {BullBaseBuyerWalletJournal,BullBuyerWalletRequest} from "./bull-base-buyer-wallet";
import type {BullBaseRpc} from "./bull-base-funding";
import type {BullBuyerStep} from "./bull-base-signed";
import type {BaseBullSigningMandates} from "./bull-base-signing-mandate";
import type {CircleHumanWalletProvisioning} from "./circle-human-wallet";
import {CircleBuyerChallengeJournal,type CircleBuyerScope} from "./bull-circle-buyer-challenge";
import {CircleBuyerSignOnlyProvider} from "./bull-circle-buyer-provider";

type Invocation={resolve(request:Readonly<BullBuyerWalletRequest>):CircleBuyerScope|null};
function check(ok:unknown,code="BULL_CIRCLE_COMPOSED_AUTHORITY_REQUIRED"):asserts ok {assert(ok,code,409);}
function parseOrderStep(orderId:unknown,step:unknown):{orderId:string;step:BullBuyerStep}{
  check(typeof orderId==="string"&&idSchema.safeParse(orderId).success,"BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
  check(step==="approve"||step==="fund","BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
  return {orderId,step};
}
function parseGrantId(grantId:unknown):string{
  check(typeof grantId==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(grantId));
  return grantId;
}
function ownString(obj:unknown,key:string):string{
  check(obj!==null&&typeof obj==="object");
  let isArr=false;
  let desc:PropertyDescriptor|undefined;
  try{
    isArr=Array.isArray(obj);
    if(!isArr)desc=Object.getOwnPropertyDescriptor(obj,key);
  }catch{
    check(false);
  }
  check(!isArr&&desc&&desc.enumerable&&"value" in desc&&typeof desc.value==="string");
  return desc.value;
}
function readCredentials(raw:unknown):{apiKey:string;userToken:string;encryptionKey:string}{
  return {
    apiKey:ownString(raw,"apiKey"),
    userToken:ownString(raw,"userToken"),
    encryptionKey:ownString(raw,"encryptionKey"),
  };
}

/** Host-only composition of existing enrollment, independent mandate and
 * original challenge journals. No alternative financial ledger, signer or
 * broadcaster. Host must serialize actual dispatch and revocation. */
export class CircleHumanBullBuyer<Subject>{
  private journal:CircleBuyerChallengeJournal<Invocation>;
  constructor(sql:SqlLike,atomic:<T>(fn:()=>T)=>T,private buyer:BullBaseBuyerWalletJournal,
    private wallets:CircleHumanWalletProvisioning<Subject>,private mandates:BaseBullSigningMandates<Subject>,
    now=Date.now){
    this.journal=new CircleBuyerChallengeJournal(sql,atomic,buyer,{resolve:(inv,request)=>inv.resolve(request)},now);
  }
  private async run<T>(subject:Subject,orderId:string,step:BullBuyerStep,grantId:string,
    fn:(inv:Invocation,provider:CircleBuyerSignOnlyProvider<Invocation>,session:{
      userToken:string;encryptionKey:string;refresh:()=>Promise<void>
    })=>Promise<T>){
    const parsed=parseOrderStep(orderId,step);
    const parsedGrantId=parseGrantId(grantId);
    const original=this.buyer.read(parsed.orderId,parsed.step);
    check(original,"BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
    const initial=this.mandates.verifiedScope(subject,parsedGrantId,original.request);
    check(initial); // Reject unauthorized provider traffic before token/inventory reads.
    return this.wallets.withVerifiedBoundSession(subject,async bound=>{
      const rawEnrollment=bound.enrollment;
      const e=Object.freeze({
        blockchain:ownString(rawEnrollment,"blockchain"),
        accountType:ownString(rawEnrollment,"accountType"),
        ownerId:ownString(rawEnrollment,"ownerId"),
        enrollmentRef:ownString(rawEnrollment,"enrollmentRef"),
        walletAddress:ownString(rawEnrollment,"walletAddress"),
        providerUserId:ownString(rawEnrollment,"providerUserId"),
        walletId:ownString(rawEnrollment,"walletId"),
      });
      check(e.blockchain==="EVM"&&e.accountType==="EOA"&&initial.ownerId===e.ownerId&&
        initial.enrollmentRef===e.enrollmentRef&&initial.wallet===e.walletAddress&&
        original.request.sender===e.walletAddress);
      const resolve=(request:Readonly<BullBuyerWalletRequest>):CircleBuyerScope|null=>{
        bound.assertCurrent();
        if(hash(request)!==hash(original.request))return null;
        const current=this.mandates.verifiedScope(subject,parsedGrantId,request);
        bound.assertCurrent();
        if(!current||hash(current)!==hash(initial))return null;
        return {ownerId:current.ownerId,installationId:current.installationId,hostId:current.hostId,
          epoch:current.epoch,mandateId:current.grantId,providerUserId:e.providerUserId,walletId:e.walletId,
          walletAddress:e.walletAddress,accountType:"EOA",blockchain:"EVM"};
      };
      const requireCurrent=()=>{check(resolve(original.request));};
      requireCurrent();
      const inv={resolve};
      const provider=new CircleBuyerSignOnlyProvider(this.journal,{
        credentials:(candidate,scope)=>{
          const current=resolve(original.request);
          check(candidate===inv&&current&&hash(scope)===hash(current));
          const creds=readCredentials(bound.credentials);
          return {apiKey:creds.apiKey,userToken:creds.userToken};
        },
        fetch:(url,init)=>{
          // Do not throw AFTER a POST response: its authenticated ID must
          // survive revocation while the original response is in flight.
          requireCurrent();return bound.fetch(url,init);
        },
      });
      const refresh=async()=>{requireCurrent();await bound.refresh();requireCurrent();};
      const sessionCreds=readCredentials(bound.credentials);
      const result=await fn(inv,provider,{userToken:sessionCreds.userToken,
        encryptionKey:sessionCreds.encryptionKey,refresh});
      requireCurrent();
      return result;
    });
  }
  create(subject:Subject,orderId:string,step:BullBuyerStep,grantId:string){
    return this.run(subject,orderId,step,grantId,(inv,provider)=>provider.create(inv,orderId,step));
  }
  /** Explicit SDK handoff only. Host must use no-store and suppress logging. */
  presentation(subject:Subject,orderId:string,step:BullBuyerStep,grantId:string){
    return this.run(subject,orderId,step,grantId,async(inv,provider,session)=>{
      const original=await provider.presentation(inv,orderId,step);
      return {...original,userToken:session.userToken,encryptionKey:session.encryptionKey,cacheControl:"no-store" as const};
    });
  }
  /** Authenticated result relay: possession of a challenge ID is insufficient.
   * The existing journal verifies the exact enrolled EOA and signed bytes. */
  retainResult(subject:Subject,orderId:string,step:BullBuyerStep,grantId:string,challengeId:string,signed:string){
    return this.run(subject,orderId,step,grantId,async inv=>{
      const saved=this.journal.retainResult(inv,orderId,step,challengeId,signed);
      return {requestId:saved.requestId,state:saved.state,transactionHash:saved.transactionHash};
    });
  }
  async accept(subject:Subject,orderId:string,step:BullBuyerStep,grantId:string,rpc:BullBaseRpc){
    check(typeof rpc==="function","BULL_CIRCLE_UNEXPECTED_RPC");
    return this.run(subject,orderId,step,grantId,async(inv,_provider,session)=>{
      const checkedRpc:BullBaseRpc=async(method,params)=>{
        check(method==="eth_chainId"||method==="eth_call","BULL_CIRCLE_UNEXPECTED_RPC");
        const original=this.buyer.read(orderId,step);
        check(original&&inv.resolve(original.request));
        let result:unknown;
        try{
          result=await rpc(method,params);
        }catch(error){
          if(error instanceof DomainError)throw error;
          check(false,"BULL_CIRCLE_UNEXPECTED_RPC");
        }
        await session.refresh();
        return result;
      };
      return this.journal.accept(inv,orderId,step,checkedRpc);
    });
  }
}
