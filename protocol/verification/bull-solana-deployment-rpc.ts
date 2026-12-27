import { bullHireChains } from "../spawn-backend/src/external-work/bull-hire";
import type { BullSolanaArchiveRpc } from "../spawn-backend/src/external-work/bull-solana-archive";

// Operator-only transport for the EXISTING deployment observer. There is
// no user-facing URL input, production route, signer or write RPC. Endpoint
// selection and independent administration remain separate host obligations.
const PROGRAMDATA="9XfVqLDDatjBESgfbT4jakaQZYU8gXgEBhp6rxZ5JdUN";
const accounts=[bullHireChains.solana.agreement,PROGRAMDATA,bullHireChains.solana.token];
const MAX_BODY=16*1024*1024,MAX_TOTAL=64*1024*1024,MAX_CALLS=40;
const TIMEOUT_MS=10_000,SESSION_MS=120_000;
type Diagnostic={calls:number;bytes:number;last_failure:string|null};
type RecordValue=Record<string,unknown>;
function object(value:unknown):value is RecordValue{
  return value!==null&&typeof value==="object"&&!Array.isArray(value);
}
function slot(value:unknown):value is number{
  return typeof value==="number"&&Number.isSafeInteger(value)&&value>=0;
}
function sameKeys(value:RecordValue,keys:readonly string[]){
  return Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
}
// Returns the parameters to send, built here from constants and slots read
// once, or null when the request is not one of the four deployment reads.
// The caller's own objects are never serialized, so array holes, toJSON()
// and getters cannot put anything else on the wire.
function permitted(method:string,p:readonly unknown[]):unknown[]|null{
  if(!Array.isArray(p))return null;
  const [first,second]=p as unknown[];
  if(method==="getGenesisHash")return p.length===0?[]:null;
  if(method==="getSlot"){
    if(p.length!==1||!object(first)||!sameKeys(first,["commitment"])||first.commitment!=="finalized")return null;
    return [{commitment:"finalized"}];
  }
  if(method==="getBlock"){
    if(p.length!==2||!slot(first)||!object(second)||!sameKeys(second,["commitment","transactionDetails","rewards"])||
      second.commitment!=="finalized"||second.transactionDetails!=="none"||second.rewards!==false)return null;
    return [first,{commitment:"finalized",transactionDetails:"none",rewards:false}];
  }
  if(method==="getMultipleAccounts"){
    if(p.length!==2||!Array.isArray(first)||first.length!==accounts.length||
      !accounts.every((account,i)=>first[i]===account)||
      !object(second)||!sameKeys(second,["commitment","encoding","minContextSlot"])||
      second.commitment!=="finalized"||second.encoding!=="base64")return null;
    const minContextSlot=second.minContextSlot;
    if(!slot(minContextSlot))return null;
    return [[...accounts],{commitment:"finalized",encoding:"base64",minContextSlot}];
  }
  return null;
}
function endpoint(raw:string){
  try{
    const url=new URL(raw);
    if(url.protocol!=="https:"||url.username||url.password||url.hash||!url.hostname)throw Error();
    return url;
  }catch{throw Error("SOLANA_RPC_ENDPOINT_INVALID");}
}
function host(url:URL){return url.hostname.toLowerCase().replace(/\.$/,"");}

export function createBullSolanaDeploymentReadPorts(endpoints:readonly string[],fetchImpl:typeof fetch=fetch){
  if(!Array.isArray(endpoints)||endpoints.length!==2)throw Error("SOLANA_RPC_ENDPOINT_INVALID");
  // Array.from fills holes with undefined, so a sparse pair is refused too.
  const pair=Array.from(endpoints as readonly unknown[]);
  if(!pair.every((e):e is string=>typeof e==="string"))throw Error("SOLANA_RPC_ENDPOINT_INVALID");
  const urls=pair.map(endpoint);
  if(host(urls[0])===host(urls[1]))throw Error("SOLANA_RPC_ENDPOINT_INVALID");
  const diagnostics:Diagnostic[]=urls.map(()=>({calls:0,bytes:0,last_failure:null}));
  const deadline=performance.now()+SESSION_MS;
  function port(url:URL,state:Diagnostic):BullSolanaArchiveRpc{
    let busy=false;
    return async(method,params)=>{
      const allowed=permitted(method,params);
      if(!allowed)throw Error("SOLANA_RPC_REQUEST_DENIED");
      if(busy)throw Error("SOLANA_RPC_REQUEST_IN_FLIGHT");
      const remaining=deadline-performance.now();
      if(state.calls>=MAX_CALLS||state.bytes>=MAX_TOTAL||remaining<=0){
        state.last_failure="budget_exhausted";
        throw Error("SOLANA_RPC_BUDGET_EXHAUSTED");
      }
      busy=true;
      const id=++state.calls;
      let phase="transport_failed";
      try{
        const response=await fetchImpl(url.href,{
          method:"POST",redirect:"error",credentials:"omit",cache:"no-store",
          headers:{"content-type":"application/json","accept":"application/json"},
          signal:AbortSignal.timeout(Math.min(TIMEOUT_MS,Math.max(1,Math.ceil(remaining)))),
          body:JSON.stringify({jsonrpc:"2.0",id,method,params:allowed}),
        });
        if(!response.ok||response.redirected){
          phase=response.status===429?"rate_limited":response.status===403?"access_denied":
            response.redirected||response.status>=300&&response.status<400?"redirect_refused":"http_unavailable";
          await response.body?.cancel().catch(()=>{});
          throw Error();
        }
        phase="body_unavailable";
        if(!response.body)throw Error();
        const reader=response.body.getReader(),chunks:Uint8Array[]=[];
        let length=0;
        try{
          for(;;){
            const next=await reader.read();
            if(next.done)break;
            length+=next.value.byteLength;
            state.bytes+=next.value.byteLength;
            phase="body_budget_exceeded";
            if(length>MAX_BODY||state.bytes>MAX_TOTAL)throw Error();
            chunks.push(next.value);
            phase="body_unavailable";
          }
        }finally{
          await reader.cancel().catch(()=>{});
          reader.releaseLock();
        }
        phase="invalid_envelope";
        const body=new Uint8Array(length);let offset=0;
        for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.byteLength;}
        const decoded:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(body));
        if(!object(decoded)||decoded.jsonrpc!=="2.0"||decoded.id!==id||
          !Object.hasOwn(decoded,"result")||Object.hasOwn(decoded,"error"))throw Error();
        return decoded.result;
      }catch{
        // Never propagate endpoint URLs, provider payloads, raw errors or
        // credentials into CI logs, public diagnostics or observer errors.
        state.last_failure=phase;
        throw Error("SOLANA_RPC_OBSERVATION_FAILED");
      }finally{busy=false;}
    };
  }
  return {
    primary:port(urls[0],diagnostics[0]),
    secondary:port(urls[1],diagnostics[1]),
    diagnostics:()=>diagnostics.map(x=>({...x})),
  };
}
