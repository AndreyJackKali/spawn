import { it } from "vitest";
import { observeBullSolanaDeployment } from "../src/external-work/bull-solana-archive";
import { createBullSolanaDeploymentReadPorts } from "../../verification/bull-solana-deployment-rpc";

// Explicit, bounded public diagnostic. These are documented public service
// URLs, not production credentials or proof of independent administration.
// Normal protocol tests do not contact either endpoint.
const enabled=process.env.BULL_SOLANA_PUBLIC_OBSERVE==="1";
const endpoints=["https://api.mainnet.solana.com","https://solana-rpc.publicnode.com"] as const;
it.skipIf(!enabled)("observes the real Solana deployment or records an explicit hold",async()=>{
  const ports=createBullSolanaDeploymentReadPorts(endpoints);
  const sources=endpoints.map(url=>new URL(url).hostname);
  try{
    const evidence=await observeBullSolanaDeployment(ports.primary,ports.secondary);
    if(!evidence)throw Error("incomplete observation");
    console.log("BULL_SOLANA_PUBLIC_DEPLOYMENT "+JSON.stringify({
      disposition:"observed",sources,diagnostics:ports.diagnostics(),evidence,
      independent_administration:"unverified",submission_authorized:false,live_effects:false,
    }));
  }catch(error){
    const known=["BULL_SOLANA_DEPLOYMENT_UNAVAILABLE","BULL_SOLANA_DEPLOYMENT_EVIDENCE_MISMATCH"];
    const code=error&&typeof error==="object"&&"code" in error&&typeof error.code==="string"&&known.includes(error.code)
      ?error.code:"BULL_SOLANA_PUBLIC_OBSERVATION_INCOMPLETE";
    console.log("BULL_SOLANA_PUBLIC_DEPLOYMENT "+JSON.stringify({
      disposition:"held",code,sources,diagnostics:ports.diagnostics(),
      independent_administration:"unverified",submission_authorized:false,live_effects:false,
    }));
    throw Error("BULL_SOLANA_PUBLIC_OBSERVATION_HELD");
  }
},140_000);
