import assert from 'node:assert/strict';
import {start,step,active,powered,maps,spikes,MOVE_SECONDS,PLAYING,DEAD,WON} from './game.mjs';
const dt=MOVE_SECONDS+.001,repeat=(a,n)=>Array(n).fill(a);
let actions=0;
const walk=(s,route)=>route.reduce((v,a)=>{actions++;return step(v,a,dt);},s);
const safe=s=>step(s,'wait',((2.4-s.time%4+4)%4)||4);
const first=[...repeat('up',4),...repeat('right',4),...repeat('down',8),...repeat('right',4),...repeat('up',8),...repeat('right',4),...repeat('down',8),...repeat('right',3),...repeat('up',4),'right'];
let wall=step(start(),'left',dt);assert.equal(wall.x,2,'walls block movement');
let throttled=step(start(),'up',0);assert.equal(step(throttled,'up',0).y,throttled.y,'zero-time key repeats cannot speed through hazards');
let s=walk(start(),first);assert.equal(s.room,1,'first winding room connects east');assert.equal(s.x,1);
s=walk(s,[...repeat('right',2),...repeat('up',4),...repeat('right',4)]);assert.deepEqual([s.x,s.y],[7,2]);
let doomed=step(s,'wait',(4.1-s.time%4+4)%4);doomed=step(doomed,'right',dt);assert.equal(doomed.phase,DEAD,'raised spikes kill on entry');
assert.deepEqual(step(doomed,'retry'),start(),'instant retry restores complete initial state');
let waited=step({...s,x:8,y:2,time:3.9,moveAt:0},'wait',2.6);
assert.equal(waited.phase,DEAD,'waiting on spikes through a raised interval kills even after they lower again');
let eons=step({...s,x:8,y:2,time:3,moveAt:0},'wait',2**35);
assert.equal(eons.phase,DEAD,'a wait long enough to wrap a 32-bit cycle count still crossed raised spikes');
let sheltered=step({...s,x:8,y:2,time:2.4,moveAt:0},'wait',.5);
assert.equal(sheltered.phase,PLAYING,'waiting on lowered spikes within the inactive window is safe');
let escaped=step({...s,x:8,y:2,time:2.4,moveAt:0},'left',4);
assert.equal(escaped.phase,DEAD,'stepping off spikes after they rose and lowered during the step still kills');
let fled=step({...s,x:8,y:2,time:3.9,moveAt:0},'left',.6);
assert.equal(fled.phase,DEAD,'stepping off spikes as they rise during the step still kills');
let clear=step({...s,x:8,y:2,time:2.4,moveAt:0},'left',.5);
assert.equal(clear.phase,PLAYING,'stepping off lowered spikes before they rise is safe');
assert.deepEqual([clear.x,clear.y],[7,2]);
let escapedLate=step({...s,x:8,y:2,time:2.4,moveAt:0},'left',4.2);
assert.equal(escapedLate.phase,DEAD,'leaving spikes after they rose and lowered again during the step still kills');
let escapedInTime=step({...s,x:8,y:2,time:2.4,moveAt:0},'left',.5);
assert.equal(escapedInTime.phase,PLAYING,'leaving lowered spikes before they rise is safe');
assert.equal(escapedInTime.x,7);
s=safe(s);assert.equal(active(s.time),false);s=walk(s,repeat('right',8));assert.equal(s.phase,PLAYING);
s=walk(s,repeat('down',3));s=safe(s);s=walk(s,[...repeat('down',5),...repeat('right',2),...repeat('up',4),'right']);assert.equal(s.room,2,'both timed crossings lead to puzzle chamber');
const puzzleEntry=structuredClone(s);
let locked=walk(s,repeat('right',14));assert.equal(locked.x,14,'unpowered door cannot be bypassed');assert.equal(locked.hasKey,false);
locked=walk(locked,[...repeat('up',3),'left']);assert.deepEqual([locked.x,locked.y],[13,3]);assert.equal(locked.hasKey,false,'key does not exist before plate is powered');
let blocked=walk(puzzleEntry,[...repeat('right',6),...repeat('down',2),'right',...repeat('up',2),'left','up']);
assert.deepEqual(blocked.block,{x:8,y:5});const before=structuredClone(blocked.block);blocked=step(blocked,'right',dt);assert.deepEqual(blocked.block,before,'block cannot be pushed into stone');
let border=walk(puzzleEntry,[...repeat('right',6),...repeat('down',2),'right',...repeat('up',4)]);
assert.deepEqual(border.block,{x:8,y:3});
border=step(border,'up',dt);
assert.deepEqual(border.block,{x:8,y:3},'the block cannot be pushed onto the room border, where it could never leave');
s=walk(puzzleEntry,[...repeat('right',6),...repeat('down',2),'right',...repeat('up',3),'left','up',...repeat('right',3)]);
assert.deepEqual(s.block,{x:11,y:4},'two-axis push places block on pressure plate');assert.equal(s.hasKey,false,'revealing key does not silently collect it');
s=walk(s,['up',...repeat('right',3)]);assert.equal(s.hasKey,true,'player must reach revealed key');
let retained=walk(s,['left','left','down']);
assert.equal(powered(retained),false,'the block can leave its plate after key collection');
assert.equal(retained.hasKey,true,'collecting the key persists after the plate is released');
retained=walk(retained,[...repeat('right',3),...repeat('down',2),...repeat('right',3)]);
assert.equal(retained.phase,WON,'a retained key still opens the exit after the plate is released');
assert.deepEqual(step(retained,'retry'),start(),'retry after victory resets key, block, clock, room and movement cadence');
s=walk(s,['right',...repeat('down',3),...repeat('right',3)]);assert.equal(s.phase,WON,'ordinary walking route unlocks exit');
assert.deepEqual(step(s,'left',dt),s,'victory is terminal until retry');
const reachable=(avoid)=>{const seen=new Set(['1,6']),queue=[[1,6]];for(let i=0;i<queue.length;i++){const [x,y]=queue[i];for(const [dx,dy]of [[0,1],[0,-1],[1,0],[-1,0]]){const nx=x+dx,ny=y+dy,key=nx+','+ny;if(nx<0||ny<0||!maps[1][ny]||maps[1][ny][nx]!=='.'||seen.has(key)||avoid&&spikes.some(p=>p[0]===nx&&p[1]===ny))continue;seen.add(key);queue.push([nx,ny]);}}return seen.has('17,6');};
assert.equal(reachable(false),true);assert.equal(reachable(true),false,'the spike corridor has no safe geometric bypass');
assert.throws(()=>step(start(),'unknown',dt),RangeError,'unknown actions fail cleanly instead of throwing TypeError');
assert.throws(()=>step(start(),'toString',dt),RangeError,'prototype keys are rejected as actions');
for(const badDt of [-0.1,Number.NaN,Number.POSITIVE_INFINITY,Number.NEGATIVE_INFINITY,'0.1',true,null,1n]){
  assert.throws(()=>step(start(),'wait',badDt),RangeError,`invalid seconds ${badDt} cannot corrupt clock or disable spikes`);
}
assert.equal(active(-0.5),false,'negative timestamps normalize modulo 4 instead of keeping spikes permanently raised');
assert.equal(active(Number.NaN),false,'non-finite timestamps are rejected cleanly');

// Advancing time before a movement must agree with the runtime tick order.
{
  const origin = {...start(), room:1, x:8, y:2, time:11.96, moveAt:12.005};
  const combined = step(origin, 'left', .05);
  const split = step(step(origin, 'wait', .05), 'left', 0);
  assert.deepEqual(combined, split);
  assert.equal(combined.phase, DEAD);
  assert.equal(combined.x, origin.x);
  assert.equal(combined.moveAt, origin.moveAt);
}

// Compare the compact interval predicate with cycle-boundary reasoning,
// including negative timestamps, exact transitions and many elapsed cycles.
for (const time of [-8.01,-4,-1.75,-.01,0,2.249,2.25,2.26,3.999,4,6.25,11.96]) {
  for (const elapsed of [0,.001,.05,.5,1.74,1.75,1.76,4,4.2,8,2**35]) {
    const origin={...start(),room:1,x:8,y:2,time,moveAt:time};
    const result=step(origin,'left',elapsed);
    const dies=active(time)||Math.floor((time+elapsed)/4)>Math.floor(time/4);
    assert.equal(result.phase===DEAD,dies,`origin time ${time}, elapsed ${elapsed}`);
    if(dies){assert.equal(result.x,origin.x);assert.equal(result.moveAt,origin.moveAt);}
  }
}

console.log(JSON.stringify({status:'pass',checks:['wall collision','movement cadence','unavoidable spikes','death/retry','locked exit','two-axis block puzzle','key collection','key persists after plate release','complete retry reset','complete walking route','action and clock bounds','origin spike interval and movement order'],optimal_replay_seconds:Number(s.time.toFixed(3)),notice:'Deterministic elapsed-time replay, not a rendered browser playthrough or first-time-player duration.'}));
