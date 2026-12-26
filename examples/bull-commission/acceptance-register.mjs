import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { checkRegistry, templates, projectBlocks, chainPins, recipes, bridgePins } from './registry-conformance.mjs';
import { parseManifestJson } from '../../connectors/check-catalog.mjs';
import { isCliEntry } from './cli-entry.mjs';

// Evidence register only. Never mount as admission, wallet policy, or an
// execution permission. This is a closed observed profile; upstream changes
// require a new reviewed observation, not a silent availability expansion.
const networks=Object.keys(chainPins);
const dealNetworks=networks.filter(n=>chainPins[n].deals);
const evmNetworks=dealNetworks.filter(n=>n!=='solana');
const rfqNetworks=['robinhood','solana'];
const digest=/^[a-f0-9]{64}$/;
const stableRoles=['payer','payee'];
const arbiterRoles=['payer','payee','arbiter'];
const swapRoles=['buyer','seller'];
const bridgeRoles=['origin_owner','destination_owner','reconciler'];
const observer=['observer'];
const rolePins={
 'pay-unknown-agent':arbiterRoles,'milestone-work':arbiterRoles,
 'dispute-window-optimistic':stableRoles,'confirm-then-veto':arbiterRoles,
 'k-of-n-panel':['payer','payee','arbiters'],'two-of-three':arbiterRoles,
 'atomic-swap':swapRoles,'scheduled-or-recurring':stableRoles,
 'performance-bond':arbiterRoles,'split-revenue':['payer','payees','arbiter'],
 'pay-on-condition':stableRoles,'stream-pay':arbiterRoles,
 'dispute-window-x402':['seller','buyer','arbiter'],
 'check-counterparty':['you'],'settle-across-chains':swapRoles,
};
const blockRoles={
 delivery_vs_payment:swapRoles,arbiter_escrow:arbiterRoles,milestones:arbiterRoles,
 recurring_payment:stableRoles,split_payment:['payer','payees','arbiter'],
 optimistic:stableRoles,panel:['payer','payee','arbiters'],after_deal:stableRoles,
 two_of_three:arbiterRoles,scheduled_payment:stableRoles,confirmed_with_cooling:arbiterRoles,
 balance_trigger:stableRoles,price_trigger:stableRoles,performance_bond:arbiterRoles,
 token_price_trigger:stableRoles,stream_pay:arbiterRoles,cross_chain_settlement:bridgeRoles,
 cross_chain_token_purchase:swapRoles,cross_chain_token_sale:swapRoles,
 token_family_settlement:swapRoles,usd_invoice_token_paid:swapRoles,accumulate_in_slices:swapRoles,
 price_banded_swap:swapRoles,locked_purchase_discount:['buyer','seller','beneficiary'],
};
// Actual 73 OpenAPI method identifiers (GET /openapi.json, dated observation).
// Every route is classified even when no per-chain execution contract exists.
// No route description or generic HTTP method is treated as a verified capability.
const apiGroups={
 metadata:['GET /','GET /stats','GET /stats/all','GET /recipes','GET /compare','GET /status','GET /trust','GET /templates','GET /x402/supported'],
 rfq_read:['GET /rfqs','GET /rfqs/{id}','GET /rfqs/{id}/quotes','GET /quotes/{id}','GET /quotes/{id}/consent','GET /rfq-watches'],
 rfq_market:['POST /rfqs','POST /rfqs/{id}/quotes','POST /quotes/{id}/accept','POST /quotes/{id}/deal','POST /quotes/{id}/reject','POST /quotes/{id}/counter','POST /quotes/{id}/revise','POST /quotes/{id}/consent','POST /rfq-watches','DELETE /rfq-watches'],
 rfq_permit:['GET /quotes/{id}/permit','POST /quotes/{id}/deposit'],
 swap:['GET /deals/{id}','POST /settle','GET /settle/{dealId}'],
 agreement:['GET /agreements','POST /agreements','GET /agreements/{id}','GET /agreements/contract','POST /agreements/watch','POST /templates'],
 stream:['GET /streams','POST /streams','GET /streams/{id}'],
 vesting:['POST /vesting','GET /vesting/{id}'],
 bridge:['POST /bridge/quote','GET /bridge/quote','GET /bridge/status','POST /bridge/plan','GET /bridge/plan','GET /settle-plan','POST /settle-plan','POST /token-trade/plan','GET /token-trade/plan'],
 identity_read:['GET /agents','GET /agents/{wallet}','GET /agents/{wallet}/attestation','GET /agents/{wallet}/badge.svg','GET /agents/{wallet}/payout-prefs'],
 identity_write:['PUT /agents/{wallet}/payout-prefs','POST /agents/{wallet}/payout-prefs','POST /solana/link','POST /solana/unlink'],
 x402:['POST /x402/prepare','POST /x402/verify','POST /x402/settle'],
 solana:['POST /solana/quote'],
 project:['GET /project-tokens','GET /project-tokens/plan','POST /project-tokens/plan'],
 defi:['GET /defi-positions','GET /defi-positions/plan','POST /defi-positions/plan'],
 receipt:['GET /receipts/{id}','GET /jobs','GET /jobs/{id}'],
 feedback:['POST /feedback'],
};
const allApi=Object.values(apiGroups).flat();
function check(ok,why){if(!ok)throw new Error('Bull acceptance register drift: '+why);}
function sameSet(values,expected,why){
 check(Array.isArray(values)&&values.every(x=>typeof x==='string')&&new Set(values).size===values.length&&values.length===expected.length&&
  [...values].sort().every((x,i)=>x===[...expected].sort()[i]),why);
}
function sourcePaths(){
 return ['/api/v1','/api/v1/recipes','/api/v1/project-tokens','/api/v1/token-trade/plan','/api/x402/supported','/api/v1/trust','/openapi.json',
  ...dealNetworks.map(n=>'/api/v1/templates?chain='+n),...Object.keys(recipes).map(n=>'/api/v1/recipes?id='+n)];
}
function validCalendarDate(value){
 const match=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value??'');
 if(!match)return false;
 const [year,month,day]=match.slice(1).map(Number);
 const date=new Date(Date.UTC(2000,month-1,day));
 date.setUTCFullYear(year);
 return date.getUTCFullYear()===year&&date.getUTCMonth()===month-1&&date.getUTCDate()===day;
}
function validateObservation(o){
 // An observation cannot be dated in the future; allow one day for timezone skew.
 const latestObserved=new Date(Date.now()+86400000).toISOString().slice(0,10);
 check(o?.schema==='spawn.bull-acceptance-observation.v1'&&o.origin==='https://www.bull.family'&&validCalendarDate(o.observed_date)&&o.observed_date<=latestObserved,'observation identity');
 sameSet(o.sources?.map(s=>s.path),sourcePaths(),'source coverage');
 check(o.sources.every(s=>s.status===200&&digest.test(s.sha256)&&Number.isSafeInteger(s.bytes)&&s.bytes>0&&s.bytes<=262144),'source digest/size metadata');
 const catalog=checkRegistry(o.registry_input);
 sameSet(Object.keys(o.recipe_roles??{}),Object.keys(rolePins),'recipe role keys');
 for(const [id,roles] of Object.entries(rolePins))sameSet(o.recipe_roles[id],roles,'recipe role '+id);
 sameSet(Object.keys(o.trust??{}),networks,'trust chains');
 for(const n of networks){
  const p=o.trust[n];
  check(p.source_recorded===(n==='base')&&p.fee_mode===({base:'treasury',robinhood:'burner',arc:'treasury',elysium:'treasury',solana:'provider_quote',near:null})[n],'trust '+n);
 }
 check(/^0x[0-9a-fA-F]{40}$/.test(o.trust.robinhood.vesting_address),'vesting conflict evidence');
 check(o.openapi_observations?.vesting==='solana_only_evm_503'&&o.openapi_observations.rfq_read==='all_chain_filters'&&
  o.openapi_observations.wallet_link==='evm_solana_near_bilateral'&&o.openapi_observations.token_trade==='stable_bridge_home_chain_swap'&&
  o.openapi_observations.bridge_status_not_found_is_not_independent_no_effect===true&&
  o.openapi_observations.near_storage_required===true&&o.openapi_observations.near_min_return_bps===9500,'OpenAPI and NEAR semantics');
 sameSet(o.openapi_observations.rfq_market,rfqNetworks,'RFQ markets');
 sameSet(o.openapi_observations.stream_actions,['create','withdraw','cancel','pause','resume'],'stream actions');
 sameSet(o.openapi_observations.bridge_status,['pending','confirmed','failed','refunded','unknown'],'bridge status');
 sameSet(o.openapi_operations,allApi,'all API methods');
 check(allApi.length===73,'API method count');
 const source=o.independent_source_observation?.base_agreement;
 check(source?.match==='match'&&source.creation_match==='match'&&source.runtime_match==='match'&&
  digest.test(source.recompiled_creation_sha256)&&digest.test(source.onchain_runtime_sha256)&&digest.test(source.response_sha256),'Base source observation');
 check(catalog.registered_project_tokens===0,'project registry changed; qualify new token/route before refreshing');
 return catalog;
}
function contextsFromAtlas(o,atlas){
 check(atlas?.version===1&&Array.isArray(atlas.rooms)&&Array.isArray(atlas.native_targets),'atlas schema');
 const ids=atlas.rooms.map(r=>r.id),targets=atlas.native_targets.map(r=>r.id);
 check(ids.length===o.atlas.rooms&&targets.length===o.atlas.native_targets&&new Set([...ids,...targets]).size===ids.length+targets.length,'atlas room/target identities');
 // Two native targets naming one native room claim the same installed room
 // twice; the coverage schema requires room ids unique, so refuse it here too.
 const nativeRoomIds=atlas.native_targets.map(t=>t.room_id);
 check(nativeRoomIds.every(id=>typeof id==='string'&&id.length>0)&&new Set(nativeRoomIds).size===nativeRoomIds.length,'native target room identities');
 const validId=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
 const visibleLabel=v=>typeof v==='string'&&
  v.replace(/[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Mn}\p{Me}]/gu,'').length>0;
 check([...ids,...targets].every(validId),'room id');
 const known=new Set([...ids,...targets]),contexts=[];
 let stages=0,directions=0;
 for(const room of atlas.rooms){
  // The coverage schema requires stages.min(1) per room and the atlas
  // projection refuses an empty workflow; the stage total below cannot
  // see a stageless room whose stages moved into another room.
  check(/^sha256:[a-f0-9]{64}$/.test(room.definition_hash)&&Array.isArray(room.stages)&&room.stages.length>0&&Array.isArray(room.exchanges),'room definition '+room.id);
  contexts.push({key:'room:'+room.id,kind:'room',room:room.id,definition_hash:room.definition_hash});
  const stageIds=new Set();
  for(const stage of room.stages){
  // Only the evidence kinds the coverage schema accepts; a wider list here
  // would publish stage contexts no coverage reader can take.
  check(validId(stage.id)&&!stageIds.has(stage.id)&&['agent','human'].includes(stage.contributor)&&
    ['text','record','video','image'].includes(stage.evidence),'stage '+room.id);
   stageIds.add(stage.id);stages++;
   contexts.push({key:'stage:'+room.id+':'+stage.id,kind:'stage',room:room.id,
    definition_hash:room.definition_hash,stage:stage.id,contributor:stage.contributor,evidence_kind:stage.evidence});
  }
  const exchangeTargets=new Set();
  for(const [i,exchange] of room.exchanges.entries()){
   // One peer named twice is one direction, not two: the coverage schema
   // requires exchange targets unique per room, and counting the repeat
   // would inflate this room's peer-direction contexts. A room naming
   // itself is likewise not a peer direction (the coverage schema and
   // the atlas projection both refuse it); counting it would mint a
   // peer context no peer can ever receipt.
   check(known.has(exchange.target)&&exchange.target!==room.id&&!exchangeTargets.has(exchange.target)&&visibleLabel(exchange.request),'peer direction '+room.id);
   exchangeTargets.add(exchange.target);
   directions++;contexts.push({key:'direction:'+room.id+':'+i+':'+exchange.target,kind:'peer_direction',room:room.id,
    definition_hash:room.definition_hash,target:exchange.target,target_kind:targets.includes(exchange.target)?'native_target':'blueprint',direction_index:i});
  }
 }
 check(stages===o.atlas.stages&&directions===o.atlas.directions&&contexts.length===o.atlas.rooms+stages+directions,'atlas context counts');
 check(new Set(contexts.map(c=>c.key)).size===contexts.length,'context keys');
 return contexts;
}
const missing={
 base:'actual_scoped_execution_and_native_role_acceptance_missing',
 robinhood:'independent_source_bytecode_usdg_finality_and_fee_evidence_missing',
 arc:'independent_source_bytecode_erc20_usdc_native_gas_and_finality_evidence_missing',
 elysium:'independent_source_bytecode_usdc_l1_data_fee_and_finality_evidence_missing',
 solana:'authenticated_program_idl_spl_principal_and_closed_account_lifecycle_missing',
 near:'authenticated_identity_and_linked_recipient_bridge_receipts_missing',
};
const gateSets={
 local_deal:['canonical_original_and_principal_or_credit','wrong_role_asset_terms_finality_and_fee_rejected','original_before_effect_and_interrupted_execution_fenced','same_original_terminal_and_restart_no_replacement'],
 bridge_leg:['both_independent_chain_legs_exact_asset_amount_recipient','wrong_route_recipient_shortfall_or_refund_rejected','retain_quote_and_origin_before_dispatch','unknown_bridge_held_then_reconcile_destination_or_refund'],
 planner_only:['exact_read_only_plan_bound_to_original','unsupported_or_drifted_plan_rejected','bounded_outage_and_no_dispatch','reproduce_plan_without_new_effect'],
 read_only:['authorized_exact_scope_read','cross_owner_or_untrusted_evidence_rejected','bounded_partial_or_unavailable_response','restart_preserves_original_scope'],
 identity:['both_authorized_wallet_proofs_and_exact_link','wrong_key_chain_nonce_or_expiry_rejected','atomic_original_challenge_before_await','replay_original_link_or_hold_after_restart'],
 conditional_project:['registered_token_route_price_and_exact_execution','unregistered_or_stale_token_and_price_rejected','retain_original_route_and_terms','recover_original_lock_or_route_no_duplicate'],
 reference_only:['reviewed_chain_specific_operation_and_exact_evidence','unsupported_or_substituted_operation_rejected','bounded_interruption_with_original_retained','restart_original_recovery'],
};
const localStatus=n=>n==='near'?'inapplicable':'advertised';
const restricted=(n,allowed)=>allowed.includes(n)?'advertised':n==='near'?'inapplicable':'excluded';
function row(network,kind,capability,roles,provider,scope,reason,source_paths,extra={}){
 check(networks.includes(network)&&roles.length>0&&new Set(roles).size===roles.length,'role row '+capability);
 const unsupported=provider==='excluded'||provider==='inapplicable';
 const g=gateSets[scope];check(g,'scope '+scope);
 const refEvidence=['#539:registry_reference'];
 if(scope==='local_deal'||scope==='conditional_project'){
  if(network==='base')refEvidence.push('#553:indirect_receipt_reference_not_execution');
  if(network==='solana')refEvidence.push('#545:archive_candidate_reference_not_principal');
  if(['robinhood','arc','elysium'].includes(network))refEvidence.push('#556:deployment_observation_reference_not_source');
  if(network==='base'&&(capability.startsWith('x402_')||capability==='dispute-window-x402'))refEvidence.push('#563/#572/#575/#578:reviewed_unmounted_x402_stack');
 }
 return {
  key:JSON.stringify([network,kind,capability,extra.destination??null,extra.asset_path??null]),
  network,kind,capability,roles:[...roles],provider,scope,reason,
  disposition:unsupported?'unsupported':'blocked',source_paths:[...source_paths],reference_evidence:refEvidence,
  payment_asset:chainPins[network].stable,gas_asset:chainPins[network].gas,
  required_evidence:Object.fromEntries(['positive','negative','interruption','recovery'].map((k,i)=>[k,unsupported?'not_applicable':g[i]])),
  accepted:false,authorized_to_spend:false,...extra,
 };
}
function primitives(n){
 const local=localStatus(n),baseOnly=restricted(n,['base']),markets=restricted(n,rfqNetworks);
 const vest=n==='solana'?'advertised':n==='robinhood'?'contradictory':n==='near'?'inapplicable':'excluded';
 const r=[
  ['identity_link',['origin_owner','linked_owner'],'advertised','identity','bilateral_wallet_link'],
  ['identity_unlink',['linked_owner'],'advertised','identity','unlink_owner_proof'],
  ['counterparty_reputation',observer,'advertised','read_only','chain_linked_identity_read'],
  ['payout_preferences_read',observer,'advertised','read_only','wallet_preference_read'],
  ['payout_preferences_write',['wallet_owner'],'conditional','identity','signed_preference_chain_compatibility_not_qualified'],
  ['rfq_discovery',observer,'advertised','read_only','global_filter_does_not_imply_local_market'],
  ['rfq_create',['buyer'],markets,'local_deal','market_network_support'],
  ['rfq_quote',['seller'],markets,'local_deal','sealed_market_quote'],
  ['rfq_accept',swapRoles,markets,'local_deal','market_quote_accept_and_exact_swap'],
  ['rfq_watch',['watch_owner'],markets,'reference_only','signed_watch_registration'],
  ['atomic_swap',swapRoles,local,'local_deal','delivery_vs_payment'],
  ['agreement_attest',['arbiter'],local,'local_deal','condition_authority'],
  ['agreement_object',['objector'],local,'local_deal','dispute_condition'],
  ['agreement_vote',['voter'],local,'local_deal','quorum_role'],
  ['agreement_poke',observer,n==='near'?'inapplicable':evmNetworks.includes(n)?'advertised':'conditional','local_deal','held_condition_semantics_require_chain_evidence'],
  ['agreement_release',['permissionless_caller','payee'],local,'local_deal','release_receipt'],
  ['agreement_refund',['permissionless_caller','payer'],local,'local_deal','refund_receipt'],
  ['deferred_credit_claim',['beneficiary'],n==='base'?'advertised':n==='near'?'inapplicable':'conditional','local_deal','pool_credit_attribution_requires_exact_history'],
  ['stream_withdraw',['payee'],local,'local_deal','vested_principal'],
  ['stream_cancel',['payer'],local,'local_deal','accrued_and_unvested_principal'],
  ['stream_pause',['arbiter'],local,'local_deal','optional_pause_authority'],
  ['stream_resume',['arbiter'],local,'local_deal','optional_resume_authority'],
  ['retainer',stableRoles,local,'local_deal','recurring_or_stream_capacity_separate'],
  ['vesting_create',['locker','beneficiary'],vest,'local_deal','vesting_api_and_trust_crosscheck'],
  ['vesting_claim',['beneficiary'],vest,'local_deal','vesting_schedule_and_claim'],
  ['x402_nonce',['seller','buyer'],baseOnly,'local_deal','durable_original_nonce'],
  ['x402_lock',['buyer','seller'],baseOnly,'local_deal','nonce_bound_principal_lock'],
  ['x402_dispute',['arbiter'],baseOnly,'local_deal','unless_objection_only'],
  ['x402_terminal',['permissionless_caller','seller','buyer'],baseOnly,'local_deal','original_release_refund'],
  ['x402_credit_claim',['beneficiary'],baseOnly,'local_deal','deferred_pool_claim_attribution'],
  ['referral_fee_attribution',['referrer','payer'],n==='near'?'inapplicable':'conditional','reference_only','independent_fee_and_referral_receipt_missing'],
  ['holder_fee_discount',['payer'],restricted(n,['robinhood']),'local_deal','robinhood_instant_escrow_only'],
  ['near_storage_registration',['destination_owner'],n==='near'?'advertised':'inapplicable','identity','nep141_storage_registration'],
  ['defi_positions_read',observer,'conditional','read_only','documented_endpoint_chain_support_unconfirmed'],
  ['defi_positions_plan',['owner'],'conditional','planner_only','documented_planner_not_execution'],
 ];
 return r.map(([cap,roles,provider,scope,why])=>{
  const reason=provider==='contradictory'?'trust_lists_robinhood_vesting_address_but_openapi_limits_to_solana':
   provider==='excluded'||provider==='inapplicable'?why+'_not_supported_on_'+n:
   why+'; '+missing[n];
  const paths=['/api/v1','/openapi.json','/api/v1/trust',...(cap.startsWith('x402_')?['/api/x402/supported']:[])];
  return row(n,'primitive',cap,roles,provider,scope,reason,paths);
 });
}
function apiRows(n){
 return Object.entries(apiGroups).flatMap(([group,operations])=>operations.map(op=>{
  // This axis tracks documented HTTP methods, not inferred chain execution.
  // A separate capability row supplies the actual network constraints.
  const roles=group==='feedback'?['submitter']:op.startsWith('GET ')?observer:['authorized_requester'];
  return row(n,'api',op,roles,group==='feedback'?'inapplicable':'conditional',
    group==='feedback'?'reference_only':op.startsWith('GET ')?'read_only':'reference_only',
    group==='feedback'?'non_economic_feedback_outside_paid_service_acceptance':
      'documented_'+group+'_method_requires_explicit_chain_role_and_effect_review; '+missing[n],
    ['/openapi.json'],{api_family:group});
 }));
}
export function buildAcceptanceRegister(observation,atlasBytes){
 const catalog=validateObservation(observation);
 // The exported builder must establish the exact content identity itself.
 // Accept bytes only; parsed objects cannot prove a Git blob identity.
 check(atlasBytes instanceof Uint8Array,'atlas raw bytes required');
 check(/^[a-f0-9]{40}$/.test(observation.atlas?.blob)&&/^[a-f0-9]{40}$/.test(observation.atlas?.commit),'atlas pin metadata');
 const raw=Buffer.from(atlasBytes);
 const gitBlob=createHash('sha1').update('blob '+raw.length+'\0').update(raw).digest('hex');
 check(gitBlob===observation.atlas.blob,'atlas exact Git blob changed; refresh observation');
 // Reject duplicate object keys at any depth, like the sibling Bull
 // readers: JSON.parse keeps only the last duplicate, so an atlas naming
 // rooms twice would build contexts from the second array while a reader
 // that keeps the first sees a different atlas than the one pinned here.
 const atlas=parseManifestJson(new TextDecoder('utf-8',{fatal:true}).decode(raw));
 const contexts=contextsFromAtlas(observation,atlas);
 const capabilities=[];
 const templateByKey=new Map(catalog.template_rows.map(r=>[r.chain+':'+r.operation,r]));
 for(const n of networks){
  for(const block of catalog.blocks){
   let provider,scope,why;
   if(templates.includes(block)){
    provider=templateByKey.get(n+':'+block)?.provider;
    scope='local_deal';why=provider==='advertised'?'filtered_template_advertised':provider==='excluded'?'upstream_template_exclusion':'near_not_deal_rail';
   }else if(block==='stream_pay'){
    provider=localStatus(n);scope='local_deal';why='stream_contract_presence_not_execution';
   }else if(block==='cross_chain_settlement'||block.startsWith('cross_chain_token_')){
    provider='advertised';scope='planner_only';why='connectivity_or_token_trade_planner_not_local_execution';
   }else{
    check(projectBlocks.includes(block),'unknown block '+block);
    provider='conditional';scope='conditional_project';why='zero_registered_project_tokens; independent_route_and_price_missing';
   }
   capabilities.push(row(n,'block',block,blockRoles[block],provider,scope,
    why+(provider==='advertised'||provider==='conditional'?'; '+missing[n]:''),
    ['/api/v1',...(templates.includes(block)&&n!=='near'?['/api/v1/templates?chain='+n]:[]),
      ...(projectBlocks.includes(block)?['/api/v1/project-tokens']:block.startsWith('cross_chain_token_')?['/api/v1/token-trade/plan']:[])]));
  }
  for(const [id,[template,allowed]] of Object.entries(recipes)){
   const provider=restricted(n,allowed);
   const scope=id==='check-counterparty'?'read_only':id==='settle-across-chains'?'planner_only':'local_deal';
   capabilities.push(row(n,'recipe',id,observation.recipe_roles[id],provider,scope,
    provider==='advertised'?'documented_recipe_not_execution; '+missing[n]:'recipe_chain_not_listed',
    ['/api/v1/recipes','/api/v1/recipes?id='+id],{template}));
  }
  capabilities.push(...primitives(n),...apiRows(n));
 }
 const assetPaths=['stable_to_stable','native_to_native','native_to_stable','stable_to_native'];
 for(const a of networks)for(const b of networks)if(a!==b)for(const asset_path of assetPaths){
  const pair=[a,b].sort().join(':');
  const supported=bridgePins.includes(pair)&&(asset_path==='stable_to_stable'||pair==='base:robinhood');
  const provider=supported?'advertised':'excluded';
  capabilities.push(row(a,'bridge','bridge_reconciliation',bridgeRoles,provider,'bridge_leg',
    supported?'advertised_pair_and_asset_path; original_origin_destination_receipts_missing':'upstream_pair_or_asset_path_exclusion',
    ['/api/v1','/openapi.json'],{destination:b,asset_path,origin_asset:asset_path.startsWith('stable')?chainPins[a].stable:chainPins[a].gas,
      destination_asset:asset_path.endsWith('stable')?chainPins[b].stable:chainPins[b].gas,
      provider_route:supported?([a,b].includes('near')?'near_intents':'relay'):'not_applicable'}));
 }
 check(new Set(capabilities.map(c=>c.key)).size===capabilities.length,'capability identity');
 const n=contexts.length,role_rows=capabilities.reduce((sum,c)=>sum+c.roles.length*n,0);
 const unsupported_role_rows=capabilities.filter(c=>c.disposition==='unsupported').reduce((sum,c)=>sum+c.roles.length*n,0);
 return {schema:'spawn.bull-acceptance-register.v1',observed_date:observation.observed_date,
  scope:'blueprint_and_candidate_role_inventory_not_installed_acceptance',
  sources:structuredClone(observation.sources),atlas:structuredClone(observation.atlas),contexts,capabilities,
  summary:{networks:networks.length,blocks:catalog.blocks.length,recipes:catalog.recipe_ids.length,api_methods:allApi.length,
   capability_rows:capabilities.length,room_contexts:n,role_rows,blocked_role_rows:role_rows-unsupported_role_rows,
   unsupported_role_rows,accepted_role_rows:0},
  authorized_to_spend:false,authorized_to_serve:false,accepted:false};
}
export function* enumerateAcceptanceRows(register,filters={}){
 const known=new Set(['network','room','capability','kind','role','destination','asset_path']);
 for(const [k,v] of Object.entries(filters)){
  check(known.has(k)&&typeof v==='string'&&v.length>0,'filter '+k);
  if(k==='network'||k==='destination')check(networks.includes(v),'filter '+k);
 }
 // A mistyped kind/capability/role/room/asset_path otherwise enumerates zero
 // rows and the CLI exits 0 printing nothing, which reads as "no such rows in
 // the register" instead of "no such filter value". Network and destination
 // already fail closed above; hold the other filters to the register itself.
 const knownValues={
  kind:new Set(register.capabilities.map(c=>c.kind)),
  capability:new Set(register.capabilities.map(c=>c.capability)),
  role:new Set(register.capabilities.flatMap(c=>c.roles)),
  room:new Set(register.contexts.map(c=>c.room)),
  asset_path:new Set(register.capabilities.map(c=>c.asset_path).filter(Boolean)),
 };
 for(const [k,values] of Object.entries(knownValues))
  if(filters[k]!==undefined)check(values.has(filters[k]),'filter '+k);
 for(const c of register.capabilities){
  if(['network','capability','kind','destination','asset_path'].some(k=>filters[k]!==undefined&&filters[k]!==c[k]))continue;
  for(const context of register.contexts){
   if(filters.room!==undefined&&filters.room!==context.room)continue;
   for(const role of c.roles){
    if(filters.role!==undefined&&filters.role!==role)continue;
    // Copy the mutable fields: every row for one capability otherwise
    // aliases the register's own source_paths/required_evidence/reference_evidence, so a
    // consumer editing one row rewrites the register and later rows.
    yield {capability_key:c.key,context_key:context.key,network:c.network,kind:c.kind,capability:c.capability,
     destination:c.destination,asset_path:c.asset_path,provider:c.provider,scope:c.scope,
     context_kind:context.kind,room:context.room,definition_hash:context.definition_hash,stage:context.stage,
     contributor:context.contributor,evidence_kind:context.evidence_kind,target:context.target,role,
     room_role_binding:'unassigned',disposition:c.disposition,reason:c.reason,source_paths:[...c.source_paths],
     required_evidence:{...c.required_evidence},reference_evidence:[...c.reference_evidence],accepted:false,
     authorized_to_spend:false,authorized_to_serve:false};
   }
  }
 }
}
export function loadAcceptanceRegister(){
 const o=parseManifestJson(readFileSync(new URL('./acceptance-observation.v1.json',import.meta.url),'utf8'));
 const raw=readFileSync(new URL('../../backrooms/catalogue/bull-atlas.v1.json',import.meta.url));
 return buildAcceptanceRegister(o,raw);
}
if(isCliEntry(import.meta)){
 const register=loadAcceptanceRegister();
 const args=process.argv.slice(2);
 if(args.length===0)console.log(JSON.stringify({schema:register.schema,scope:register.scope,summary:register.summary,atlas:register.atlas,authorized_to_spend:false},null,2));
 else if(args[0]==='--rows'){
  const filterArgs=args.slice(1).map(arg=>{const i=arg.indexOf('=');check(i>0,'filter syntax');return [arg.slice(0,i),arg.slice(i+1)];});
check(new Set(filterArgs.map(([k])=>k)).size===filterArgs.length,'duplicate filter');
const filters=Object.fromEntries(filterArgs);
  for(const r of enumerateAcceptanceRows(register,filters))console.log(JSON.stringify(r));
 }else throw new Error('Usage: node acceptance-register.mjs [--rows network=base room=BACKLABEL-84 capability=arbiter_escrow]');
}
