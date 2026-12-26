import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
const observation=JSON.parse(readFileSync(new URL('./acceptance-observation.v1.json',import.meta.url),'utf8'));
const atlasBytes=readFileSync(new URL('../../backrooms/catalogue/bull-atlas.v1.json',import.meta.url));
const atlas=JSON.parse(atlasBytes.toString('utf8'));
const bytes=a=>Buffer.from(JSON.stringify(a),'utf8');
const location=new URL('./acceptance-register.mjs',import.meta.url);
test('exhaustive qualification register exists',()=>assert.ok(existsSync(location),'missing acceptance-register implementation'));
if(existsSync(location)){
 const {buildAcceptanceRegister,enumerateAcceptanceRows,loadAcceptanceRegister}=await import(location);
 const build=(o=observation,a=atlasBytes)=>buildAcceptanceRegister(o,a);
 test('pins the actual atlas, full catalog, all network and recipe dimensions',()=>{
  const r=build();
  assert.equal(r.contexts.filter(c=>c.kind==='room').length,100);
  assert.equal(r.contexts.filter(c=>c.kind==='stage').length,325);
  assert.equal(r.contexts.filter(c=>c.kind==='peer_direction').length,101);
  assert.equal(r.contexts.length,526);
  assert.deepEqual(loadAcceptanceRegister().summary,r.summary);
  console.log('BULL_ACCEPTANCE_SUMMARY '+JSON.stringify(r.summary));
  assert.equal(r.summary.api_methods,73);
  assert.equal(r.capabilities.filter(c=>c.kind==='api').length,438);
  assert.equal(r.capabilities.filter(c=>c.kind==='api'&&c.capability==='POST /defi-positions/plan').length,6);
  assert.equal(r.capabilities.filter(c=>c.kind==='block').length,144);
  assert.equal(r.capabilities.filter(c=>c.kind==='recipe').length,90);
  assert.equal(r.capabilities.filter(c=>c.kind==='block'&&c.capability==='arbiter_escrow'&&c.provider==='advertised').length,5);
  assert.equal(r.capabilities.filter(c=>c.kind==='bridge'&&c.provider==='advertised').length,32);
  assert.equal(r.capabilities.filter(c=>c.kind==='bridge').length,120);
  assert.equal(r.summary.accepted_role_rows,0);
  assert.equal(r.authorized_to_spend,false);
 });
 test('materializes every unique network/capability/context/commercial-role row without promotion',()=>{
  const r=build();const keys=new Set();let count=0;
  for(const row of enumerateAcceptanceRows(r)){
   const key=JSON.stringify([row.capability_key,row.context_key,row.role]);
   assert.ok(!keys.has(key),'duplicate '+key);keys.add(key);count++;
   assert.equal(row.authorized_to_spend,false);assert.equal(row.accepted,false);
   assert.equal(row.room_role_binding,'unassigned');
   assert.ok(row.disposition==='blocked'||row.disposition==='unsupported');
   assert.ok(row.reason);
   assert.deepEqual(Object.keys(row.required_evidence).sort(),['interruption','negative','positive','recovery']);
  }
  assert.equal(count,r.summary.role_rows);
  assert.equal(count,keys.size);
 });
 test('does not turn NEAR connectivity, RFQ discovery or zero project registry into deal authority',()=>{
  const r=build();
  const find=(network,capability,kind='primitive')=>r.capabilities.find(c=>c.network===network&&c.capability===capability&&c.kind===kind);
  assert.equal(find('near','arbiter_escrow','block').provider,'inapplicable');
  assert.equal(find('near','identity_link').provider,'advertised');
  assert.equal(find('near','cross_chain_token_purchase','block').scope,'planner_only');
  assert.equal(find('near','token_family_settlement','block').provider,'conditional');
  assert.equal(find('base','rfq_discovery').scope,'read_only');
  assert.notEqual(find('base','rfq_create').provider,'advertised');
  assert.equal(find('robinhood','vesting_create').provider,'contradictory');
  assert.equal(find('solana','vesting_create').provider,'advertised');
  assert.equal(find('arc','vesting_create').provider,'excluded');
  assert.equal(find('base','x402_terminal').provider,'advertised');
  assert.notEqual(find('solana','x402_terminal').provider,'advertised');
  assert.equal(find('arc','token_price_trigger','block').provider,'excluded');
  assert.equal(find('solana','after_deal','block').provider,'excluded');
  assert.equal(r.capabilities.filter(c=>c.kind==='block'&&c.capability==='locked_purchase_discount').every(c=>c.disposition==='blocked'),true);
 });
 test('bridge directions and assets are explicit, including absent NEAR routes',()=>{
  const r=build(),bridges=r.capabilities.filter(c=>c.kind==='bridge');
  const leg=(a,b,asset)=>bridges.find(c=>c.network===a&&c.destination===b&&c.asset_path===asset);
  assert.equal(leg('near','base','stable_to_stable').provider,'advertised');
  assert.equal(leg('base','near','stable_to_stable').provider,'advertised');
  assert.equal(leg('near','arc','stable_to_stable').provider,'excluded');
  assert.equal(leg('arc','near','stable_to_stable').provider,'excluded');
  assert.equal(leg('base','robinhood','native_to_native').provider,'advertised');
  assert.equal(leg('robinhood','base','stable_to_native').provider,'advertised');
  assert.equal(leg('solana','base','native_to_stable').provider,'excluded');
  // An excluded leg has no provider route: the absent arc/elysium NEAR pairs
  // and non-stable NEAR asset paths must not still name NEAR Intents.
  assert.equal(leg('near','arc','stable_to_stable').provider_route,'not_applicable');
  assert.equal(leg('arc','near','stable_to_stable').provider_route,'not_applicable');
  assert.equal(leg('base','near','native_to_native').provider_route,'not_applicable');
  assert.equal(leg('near','base','stable_to_stable').provider_route,'near_intents');
  assert.equal(leg('base','robinhood','native_to_native').provider_route,'relay');
  assert.ok(bridges.every(c=>c.disposition!=='accepted'&&c.reason));
 });
 test('filters retain exact stage contributor and peer target separately from commercial role',()=>{
  const r=build(),rows=[...enumerateAcceptanceRows(r,{network:'base',room:'BACKLABEL-84',capability:'arbiter_escrow'})];
  assert.ok(rows.length>0);
  assert.ok(rows.every(x=>x.network==='base'&&x.room==='BACKLABEL-84'&&x.capability==='arbiter_escrow'));
  assert.ok(rows.some(x=>x.context_kind==='stage'&&x.contributor==='agent'&&x.role==='arbiter'));
  assert.ok(rows.some(x=>x.context_kind==='peer_direction'&&x.target==='CLIPS-00'));
  assert.throws(()=>[...enumerateAcceptanceRows(r,{network:'imaginary'})]);
  for(const filter of [{kind:'imaginary'},{capability:'imaginary'},{role:'imaginary'},{room:'imaginary'},{asset_path:'imaginary'}])
   assert.throws(()=>[...enumerateAcceptanceRows(r,filter)],/filter/,JSON.stringify(filter));
});
test('enumerated rows do not alias the register source_paths or required_evidence',()=>{
  const r=build(),rows=[...enumerateAcceptanceRows(r,{network:'base',room:'BACKLABEL-84',capability:'arbiter_escrow'})];
  assert.ok(rows.length>1);
  const capability=r.capabilities.find(c=>c.network==='base'&&c.capability==='arbiter_escrow');
  const paths=[...capability.source_paths],evidence={...capability.required_evidence},refs=[...capability.reference_evidence];
  rows[0].source_paths.push('/injected');rows[0].required_evidence.positive='injected';rows[0].reference_evidence.push('injected');
  assert.deepEqual(capability.source_paths,paths);
  assert.deepEqual(capability.required_evidence,evidence);
  assert.deepEqual(rows[1].source_paths,paths);
  assert.deepEqual(rows[1].required_evidence,evidence);
  assert.deepEqual(capability.reference_evidence,refs);
  assert.deepEqual(rows[1].reference_evidence,refs);
 });
test('rows CLI rejects a repeated filter instead of silently keeping the last value',()=>{
const result=spawnSync(process.execPath,[fileURLToPath(location),'--rows','network=base','network=solana'],{encoding:'utf8'});
assert.notEqual(result.status,0);
assert.match(result.stderr,/duplicate filter/);
 });
 test('refuses duplicate JSON keys in the pinned atlas bytes',async ()=>{
  const {createHash}=await import('node:crypto');
  // Same atlas, but the rooms array is named twice: JSON.parse keeps only
  // the last value, so a first-keeping reader sees a different atlas than
  // the register built here. The blob pin is recomputed so only the
  // duplicate key can refuse it.
  const text=atlasBytes.toString('utf8');
  const dup=Buffer.from(text.replace('"rooms":','"rooms":[],"rooms":'),'utf8');
  const o=structuredClone(observation);
  o.atlas.blob=createHash('sha1').update('blob '+dup.length+'\0').update(dup).digest('hex');
  assert.throws(()=>build(o,dup),/duplicate key/);
 });
 test('refuses an atlas naming one peer direction or native room twice',async ()=>{
  const {createHash}=await import('node:crypto');
  // A refreshed atlas/observation pair is repinned here so only the repeated
  // identity can refuse it: the coverage schema requires exchange targets
  // unique per room and native-target room ids unique, but the register
  // counted a repeated direction twice and never read room_id at all.
  const repin=(o,a)=>{const b=bytes(a);
   o.atlas.blob=createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');return b;};
  const dupDirection=structuredClone(atlas);
  const room=dupDirection.rooms.find(r=>r.exchanges.length>0);
  room.exchanges.push({...room.exchanges[0]});
  const o1=structuredClone(observation);o1.atlas.directions+=1;
  assert.throws(()=>build(o1,repin(o1,dupDirection)),/peer direction/);
  const dupNativeRoom=structuredClone(atlas);
  dupNativeRoom.native_targets[1].room_id=dupNativeRoom.native_targets[0].room_id;
  const o2=structuredClone(observation);
  assert.throws(()=>build(o2,repin(o2,dupNativeRoom)),/native target room/);
  // A room exchanging with itself is not a peer direction: the coverage
  // schema refuses it, but the register counted it as a peer context.
  const selfDirection=structuredClone(atlas);
  const selfRoom=selfDirection.rooms.find(r=>r.exchanges.length>0);
  selfRoom.exchanges[0].target=selfRoom.id;
  const o3=structuredClone(observation);
  assert.throws(()=>build(o3,repin(o3,selfDirection)),/peer direction/);
 });
 test('refuses an atlas peer direction whose request renders blank',async ()=>{
  const {createHash}=await import('node:crypto');
  const repin=(o,a)=>{const b=bytes(a);
   o.atlas.blob=createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');return b;};
  for(const request of ['   ','\u200b\u2800','\u0301','\u{13430}']){
   const blank=structuredClone(atlas);
   blank.rooms.find(r=>r.exchanges.length>0).exchanges[0].request=request;
   const o=structuredClone(observation);
   assert.throws(()=>build(o,repin(o,blank)),/peer direction/,JSON.stringify(request));
  }
 });
 test('refuses an atlas room with no stages even when the stage total still matches',async ()=>{
  const {createHash}=await import('node:crypto');
  // The coverage schema requires stages.min(1) per room, and the atlas
  // projection refuses an empty workflow, but the register only compared
  // the stage total: moving one room's stages into another kept every
  // count and still built contexts for a room with no workflow at all.
  const repin=(o,a)=>{const b=bytes(a);
   o.atlas.blob=createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');return b;};
  const stageless=structuredClone(atlas);
  const donor=stageless.rooms[0],host=stageless.rooms[1];
  host.stages.push(...donor.stages.map((s,i)=>({...s,id:'moved-stage-'+i})));
  donor.stages=[];
  const o=structuredClone(observation);
  assert.throws(()=>build(o,repin(o,stageless)),/room definition/);
 });
test('refuses an atlas stage evidence kind outside the coverage schema',async ()=>{
  const {createHash}=await import('node:crypto');
  const drifted=structuredClone(atlas);
  drifted.rooms[0].stages[0].evidence='audio';
  const b=bytes(drifted);
  const o=structuredClone(observation);
  o.atlas.blob=createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
  assert.throws(()=>build(o,b),/stage /);
});
test('does not attribute same-count altered role or peer contexts to the pinned atlas',()=>{
  const changedRole=structuredClone(atlas);changedRole.rooms[0].stages[0].contributor='human';
  assert.throws(()=>build(observation,changedRole),/raw bytes required/);
  assert.throws(()=>build(observation,bytes(changedRole)),/exact Git blob changed/,'same-count contributor substitution');
  const changedPeer=structuredClone(atlas);changedPeer.rooms[0].exchanges[0].target='CATGPT-00';
  assert.throws(()=>build(observation,bytes(changedPeer)),/exact Git blob changed/,'same-count peer substitution');
 });
 test('fails closed on registry/catalog/recipe, source, role or atlas drift',()=>{
  const mutate=(fn)=>{const o=structuredClone(observation);fn(o);assert.throws(()=>build(o));};
  mutate(o=>o.registry_input.registry.supportedChains.find(c=>c.key==='near').deals=true);
  mutate(o=>o.registry_input.catalogs.solana.templates.find(t=>t.name==='after_deal').supported=true);
  mutate(o=>o.registry_input.recipeIndex.recipes.pop());
  mutate(o=>o.recipe_roles['dispute-window-x402']=['buyer']);
  mutate(o=>o.observed_date='2026-02-30');
  mutate(o=>o.observed_date='2999-01-01');
  mutate(o=>o.sources.pop());
  mutate(o=>o.sources[0].sha256='fake');
  mutate(o=>o.trust.base.source_recorded=false);
  mutate(o=>o.openapi_observations.vesting='all');
  mutate(o=>o.openapi_operations.pop());
  const a=structuredClone(atlas);a.rooms[0].stages.pop();assert.throws(()=>build(observation,bytes(a)));
  const b=structuredClone(atlas);b.rooms[0].exchanges[0].target='UNKNOWN';assert.throws(()=>build(observation,bytes(b)));
  const c=structuredClone(atlas);c.rooms[0].stages[0].contributor='payer';assert.throws(()=>build(observation,bytes(c)));
 });
 test('importing the module from an inline caller does not print the acceptance register',()=>{
  const result=spawnSync(process.execPath,['--input-type=module','-e',"import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); console.log(typeof m.loadAcceptanceRegister);",fileURLToPath(location)],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,'function\n');
 });
 test('the acceptance register still prints as a direct CLI',()=>{
  const result=spawnSync(process.execPath,[fileURLToPath(location)],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).schema,'spawn.bull-acceptance-register.v1');
 });
 test('preloading the module itself does not suppress the direct CLI run',()=>{
  const script=fileURLToPath(location);
  const direct=spawnSync(process.execPath,[script],{encoding:'utf8'});
  const preloaded=spawnSync(process.execPath,['--import',script,script],{encoding:'utf8'});
  assert.equal(direct.status,0,direct.stderr);
  assert.equal(preloaded.status,0,preloaded.stderr);
  assert.deepEqual(JSON.parse(preloaded.stdout),JSON.parse(direct.stdout));
  const entryUrl=spawnSync(process.execPath,['--import',script,'--entry-url',pathToFileURL(script).href],{encoding:'utf8'});
  assert.equal(entryUrl.status,0,entryUrl.stderr);
  assert.deepEqual(JSON.parse(entryUrl.stdout),JSON.parse(direct.stdout));
 });

 test('preloads with matching or differing URL suffixes print exactly one register',()=>{
  const script=fileURLToPath(location);
  const direct=spawnSync(process.execPath,[script],{encoding:'utf8'});
  assert.equal(direct.status,0,direct.stderr);
  assert.equal(JSON.parse(direct.stdout).schema,'spawn.bull-acceptance-register.v1');
  const url=location.href;
  for(const [preload,entry] of [
   [script,url+'?v=2'],[script,url+'#v2'],[url+'?v=1',url+'?v=2'],
   [url+'?v=2',url+'?v=2'],[url+'#v2',url+'#v2'],[url+'#v1',url+'#v2'],
   [url+'?v=2#old',url+'?v=2#new'],
   [url,url+'?'],[url,url+'#'],[url+'?',url+'?'],[url+'#',url+'#'],
   [url+'?',url+'#'],[url+'#',url+'?'],[url+'?',url+'?v=2'],[url+'#v2',url+'#'],
   [url+'?v=2',url+'?v=2#'],[url+'#v2',url+'?#v2'],
  ]){
   const result=spawnSync(process.execPath,['--import',preload,'--entry-url',entry],{encoding:'utf8'});
   assert.equal(result.status,0,result.stderr);
   assert.equal(result.stdout,direct.stdout,entry);
  }
  const plain=spawnSync(process.execPath,['--import',url+'?v=2',script],{encoding:'utf8'});
  assert.equal(plain.status,0,plain.stderr);
  assert.equal(plain.stdout,direct.stdout);
 });
}
