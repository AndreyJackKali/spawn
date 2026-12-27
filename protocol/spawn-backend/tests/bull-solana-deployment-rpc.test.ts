import { describe, expect, it } from "vitest";
import bs58 from "bs58";
import { createBullSolanaDeploymentReadPorts } from "../../verification/bull-solana-deployment-rpc";
import { observeBullSolanaDeployment, type BullSolanaArchiveRpc } from "../src/external-work/bull-solana-archive";
import { bullHireChains } from "../src/external-work/bull-hire";

// Only the HTTP boundary is simulated in the normal suite. The real
// deployment observer and its raw account/block decoding run unchanged.
type PortPair={
  primary:BullSolanaArchiveRpc;
  secondary:BullSolanaArchiveRpc;
  diagnostics:()=>{calls:number;bytes:number;last_failure:string|null}[];
};
function ports(endpoints:readonly string[],fetchImpl:typeof fetch):PortPair{
  return createBullSolanaDeploymentReadPorts(endpoints,fetchImpl);
}
const endpoints=["https://reader-a.example/rpc/secret-a","https://reader-b.example/?key=secret-b"] as const;
const genesis="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const program=bullHireChains.solana.agreement,mint=bullHireChains.solana.token;
const programdata="9XfVqLDDatjBESgfbT4jakaQZYU8gXgEBhp6rxZ5JdUN";
const loader="BPFLoaderUpgradeab1e11111111111111111111111";
const spl="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const key=(n:number)=>bs58.encode(new Uint8Array(32).fill(n));
function account(owner:string,executable:boolean,raw:Buffer){
  return {owner,executable,lamports:2039280,space:raw.length,data:[raw.toString("base64"),"base64"]};
}
function fixture(){
  const programBytes=Buffer.alloc(36);programBytes.writeUInt32LE(2);programBytes.set(bs58.decode(programdata),4);
  const data=Buffer.alloc(45+128);data.writeUInt32LE(3);data.writeBigUInt64LE(80n,4);data[12]=1;data.set(bs58.decode(key(7)),13);
  data.set([0x7f,0x45,0x4c,0x46,2,1,1],45);
  const mintBytes=Buffer.alloc(82);mintBytes[44]=6;mintBytes[45]=1;
  const values=[account(loader,true,programBytes),account(loader,false,data),account(spl,false,mintBytes)];
  const requests:{method:string;params:unknown[];id:number;origin:string}[]=[];
  const fetchImpl:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    expect(init).toMatchObject({method:"POST",redirect:"error",credentials:"omit",cache:"no-store"});
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const msg=JSON.parse(String(init?.body));expect(msg.jsonrpc).toBe("2.0");
    requests.push({...msg,origin:url.origin});
    let result:unknown;
    switch(msg.method){
      case "getGenesisHash":expect(msg.params).toEqual([]);result=genesis;break;
      case "getSlot":expect(msg.params).toEqual([{commitment:"finalized"}]);result=120;break;
      case "getBlock":expect(msg.params[1]).toEqual({commitment:"finalized",transactionDetails:"none",rewards:false});result={blockhash:key(msg.params[0]===80?10:11)};break;
      case "getMultipleAccounts":expect(msg.params).toEqual([[program,programdata,mint],{commitment:"finalized",encoding:"base64",minContextSlot:120}]);result={context:{slot:120},value:values};break;
      default:throw Error("unexpected fixture request");
    }
    return Response.json({jsonrpc:"2.0",id:msg.id,result});
  };
  return {requests,fetchImpl};
}
describe("bounded operator-only Solana deployment RPC",()=>{
  it("runs the existing observer through two exact JSON-RPC transports",async()=>{
    const f=fixture(),p=ports(endpoints,f.fetchImpl);
    const evidence=await observeBullSolanaDeployment(p.primary,p.secondary);
    expect(evidence).toMatchObject({kind:"solana_deployment_observation",chain:"solana",genesis_hash:genesis,
      deployment:{program,programdata,last_deployed_slot:80,upgrade_authority:key(7)},
      matching_archive_observations:true,independent_rpc_administration_verified:false,
      program_semantics_verified:false,historical_program_version_verified:false,asset_qualified:false,
      funding_verified:false,settlement_verified:false,authorized_to_spend:false,authorized_to_serve:false,replacement_authorized:false});
    for(const origin of ["https://reader-a.example","https://reader-b.example"]){
      expect(f.requests.filter(r=>r.origin===origin&&r.method==="getMultipleAccounts")).toHaveLength(2);
      expect(f.requests.some(r=>r.origin===origin&&r.method==="getBlock"&&r.params[0]===80)).toBe(true);
    }
    expect(p.diagnostics().every(x=>x.calls>0&&x.bytes>0&&x.last_failure===null)).toBe(true);
    expect(JSON.stringify(p.diagnostics())).not.toContain("secret");
  });
  it.each([["https://reader-a.example","https://reader-a.example./other"],["https://a.example"],["http://a.example","https://b.example"],["https://user:pass@a.example","https://b.example"],["https://a.example#fragment","https://b.example"]].map(pair=>({pair})))
  ("refuses unsafe or non-distinct endpoints without fetching: $pair",async ({pair})=>{
    const f=fixture();
    expect(()=>ports(pair,f.fetchImpl)).toThrow("SOLANA_RPC_ENDPOINT_INVALID");
    expect(f.requests).toEqual([]);
  });
  it.each([["sendTransaction",["data"]],["simulateTransaction",["data"]],["getTransaction",["unrelated"]],["getSlot",[{commitment:"processed"}]],["getMultipleAccounts",[[program,programdata,key(9)],{commitment:"finalized",encoding:"base64",minContextSlot:120}]],["getBlock",[120,{commitment:"finalized",transactionDetails:"full",rewards:false}]]] as const)
  ("denies out-of-scope RPC method or parameters %s before network",async(method,params)=>{
    const f=fixture(),p=ports(endpoints,f.fetchImpl);
    await expect(p.primary(method,params)).rejects.toThrow("SOLANA_RPC_REQUEST_DENIED");
    expect(f.requests).toEqual([]);
  });
  it("refuses array holes and sends only its own copy of the parameters",async()=>{
    const f=fixture(),p=ports(endpoints,f.fetchImpl);
    const read={commitment:"finalized",encoding:"base64",minContextSlot:120};
    await expect(p.primary("getMultipleAccounts",[new Array(3),read])).rejects.toThrow("SOLANA_RPC_REQUEST_DENIED");
    await expect(p.primary("getSlot",new Array(1))).rejects.toThrow("SOLANA_RPC_REQUEST_DENIED");
    expect(f.requests).toEqual([]);
    // An inherited toJSON() and a getter that changes its answer pass the
    // check, but neither reaches the request.
    const disguised=Object.assign(Object.create({toJSON:()=>({commitment:"processed",extra:true})}),{commitment:"finalized"});
    expect(await p.primary("getSlot",[disguised])).toBe(120);
    let reads=0;
    const shifting=Object.defineProperty({commitment:"finalized",encoding:"base64"},"minContextSlot",{enumerable:true,get:()=>reads++===0?120:"injected"});
    await p.primary("getMultipleAccounts",[[program,programdata,mint],shifting]);
    expect(f.requests.map(r=>r.params)).toEqual([[{commitment:"finalized"}],[[program,programdata,mint],read]]);
  });
  it("refuses a pair of endpoints with a hole in it",()=>{
    const f=fixture();
    for(const pair of [new Array<string>(2),Object.assign(new Array<string>(2),{0:endpoints[0]})])
      expect(()=>ports(pair,f.fetchImpl)).toThrow("SOLANA_RPC_ENDPOINT_INVALID");
  });
  it.each(["wrong id","rpc error","missing result","bad json","http 429","redirect","transport failure","oversized body"] as const)
  ("holds and redacts %s",async fault=>{
    let calls=0;
    const stub:typeof fetch=async(_url,init)=>{
      calls++;const msg=JSON.parse(String(init?.body));
      if(fault==="transport failure")throw Error("private URL secret-a");
      if(fault==="http 429")return new Response("secret-a",{status:429});
      if(fault==="redirect")return new Response(null,{status:302,headers:{location:"https://other.example/secret-a"}});
      if(fault==="oversized body")return new Response(new Uint8Array(16*1024*1024+1));
      if(fault==="bad json")return new Response("secret-a");
      if(fault==="wrong id")return Response.json({jsonrpc:"2.0",id:msg.id+1,result:genesis});
      if(fault==="rpc error")return Response.json({jsonrpc:"2.0",id:msg.id,error:{code:-32000,message:"secret-a"}});
      return Response.json({jsonrpc:"2.0",id:msg.id});
    };
    const p=ports(endpoints,stub);
    await expect(p.primary("getGenesisHash",[])).rejects.toThrow("SOLANA_RPC_OBSERVATION_FAILED");
    expect(calls).toBe(1);
    expect(p.diagnostics()[0].last_failure).toBeTruthy();
    expect(JSON.stringify(p.diagnostics())).not.toContain("secret");
  });
  it("never retries a refused response and caps a source at forty requests",async()=>{
    let calls=0;
    const stub:typeof fetch=async(_url,init)=>{calls++;return Response.json({jsonrpc:"2.0",id:JSON.parse(String(init?.body)).id,result:genesis});};
    const p=ports(endpoints,stub);
    for(let i=0;i<40;i++)expect(await p.primary("getGenesisHash",[])).toBe(genesis);
    await expect(p.primary("getGenesisHash",[])).rejects.toThrow("SOLANA_RPC_BUDGET_EXHAUSTED");
    expect(calls).toBe(40);
  });
  it("rejects overlapping calls on one read port",async()=>{
    let release!:()=>void,started!:()=>void;
    const wait=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);
    const p=ports(endpoints,async(_url,init)=>{started();await wait;return Response.json({jsonrpc:"2.0",id:JSON.parse(String(init?.body)).id,result:genesis});});
    const pending=p.primary("getGenesisHash",[]);
    await entered;
    try{await expect(p.primary("getGenesisHash",[])).rejects.toThrow("SOLANA_RPC_REQUEST_IN_FLIGHT");}
    finally{release();}
    expect(await pending).toBe(genesis);
  });
});
