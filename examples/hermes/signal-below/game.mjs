/* Pure simulation shared by the delivered browser bundle and replay. */
import {maps,W,H} from './layout.mjs';
  const MOVE_SECONDS=.17;
  const PLAYING=0,DEAD=1,WON=2;
  const spikes=[[8,2],[9,2],[10,2],[15,6],[15,7]],plate=[11,4],keyAt=[13,3],exit=[17,6];
  const names=['The conduit','Clockwork crossing','The buried signal'];
  const hints=['Follow the conduit.','Cross dim spikes.','Block to plate. Collect key.'];
  const start=()=>({phase:PLAYING,room:0,x:2,y:6,block:{x:8,y:7},hasKey:false,time:0,moveAt:0,message:hints[0]});
  const active=t=>(t%4+4)%4<2.25;
  const powered=s=>s.block.x===plate[0]&&s.block.y===plate[1];
  const hazard=(r,x,y)=>r===1&&spikes.some(p=>p[0]===x&&p[1]===y);
  const dirs={up:[0,-1],down:[0,1],left:[-1,0],right:[1,0],wait:[0,0]};
  function step(s,action,t=MOVE_SECONDS) {
    if(action==='retry')return start();
    const d=dirs[action];
    if(!d?.pop||!Number.isFinite(t)||t<0)throw RangeError();
    if(s.phase!==PLAYING)return s;
    const n={...s,block:{...s.block},time:s.time+t};
    const die=()=>{n.phase=DEAD;n.message='Spikes! Retry.';return n;};
    // Resolve time on the origin before committing movement or its cooldown.
    // The dim interval lasts 1.75s; a longer wait necessarily crosses live spikes.
    if(hazard(s.room,s.x,s.y)&&(active(s.time)||active(n.time)||t>=1.75))return die();
    let [dx,dy]=d;
    if(n.time+1e-9<n.moveAt){dx=dy=0;}
    if(dx||dy)n.moveAt=n.time+MOVE_SECONDS;
    let x=n.x+dx,y=n.y+dy,r=n.room;
      const stay=()=>{x=n.x;y=n.y;r=n.room;};
    if(x===W-1&&y===6&&r<2){r++;x=1;}
    else if(x===0&&y===6&&r>0){r--;x=W-2;}
    if(x<1||x>=W-1||y<1||y>=H-1||maps[r][y][x]==='#'){stay();}
    if(r===2&&x===n.block.x&&y===n.block.y&&(dx||dy)){
      const bx=x+dx,by=y+dy;
      if(bx<4||bx>13||by<3||by>9||maps[2][by][bx]==='#'){stay();}
      else n.block={x:bx,y:by};
    }
    if(r===2&&x===15&&y===6&&!n.hasKey){stay();n.message='Key required.';}
    if(r!==n.room)n.message=hints[r];
    n.room=r;n.x=x;n.y=y;
    const chamberPowered=r===2&&powered(n);
    if(chamberPowered&&!n.hasKey)n.message='Key: upper right.';
    if(chamberPowered&&x===keyAt[0]&&y===keyAt[1]){n.hasKey=true;n.message='Key found. Go east.';}
    if(hazard(r,x,y)&&active(n.time))return die();
    if(r===2&&x===exit[0]&&y===exit[1]&&n.hasKey){n.phase=WON;n.message='Signal restored!';}
    return n;
  }
export {start,step,active,powered,hazard,maps,spikes,plate,keyAt,exit,names,W,H,MOVE_SECONDS,PLAYING,DEAD,WON};
