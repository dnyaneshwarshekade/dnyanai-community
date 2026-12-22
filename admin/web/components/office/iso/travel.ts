import type {OfficeAgent,OfficeEdge,OfficeMapProps} from '@/lib/officeMap';
import type {Relation} from '@/lib/office';
import {step, type Desk, type Room, type Floor, type Point} from './geometry';

type Placement={room:Room;seat:number;person:OfficeAgent};
export type Journey={id:string;team:string;seat:number;path:Point[];length:number;elapsed:number;task:string;edge:string;replay:boolean;from:string;originSeat:number};
export type Walker={person:OfficeAgent;desk:Desk;stride:number;color:string};
const key=(point:Point)=>point.x+','+point.y;
const distance=(p:Point,q:Point)=>Math.hypot(p.x-q.x,p.y-q.y);
function seated(floor:Floor) {
  const result=new Map<string,Placement>();
  for(const room of floor.rooms)room.seats.forEach((person,seat)=>result.set(person.id,{room,person,seat}));
  return result;
}

// Every aisle runs along the outside of a department platform. Shared corners
// and midpoints are the only intersections, so a path cannot cut across a bay.
function aisleGraph(floor:Floor){
  const graph=new Map<string,Point[]>();
  const connect=(a:Point,b:Point)=>{
    const k=key(a);
    const neighbors=graph.get(k)||[];
    if(!neighbors.some(p=>key(p)===key(b)))neighbors.push(b);
    graph.set(k,neighbors);
  };
  const tile=(x:number,y:number,size:number)=>{
    const corners=[{x:x-step.x*size,y},{x,y:y-step.y*size},{x:x+step.x*size,y},{x,y:y+step.y*size}];
    const n=size*2;
    corners.forEach((corner,i)=>{
      const target=corners[(i+1)%4];
      let from=corner;
      for(let j=1;j<=n;j++){
        const to={x:corner.x+(target.x-corner.x)*j/n,y:corner.y+(target.y-corner.y)*j/n};
        connect(from,to);connect(to,from);
        from=to;
      }
    });
  };
  for(const room of floor.rooms)tile(room.x,room.y,room.team.id==='command'?2:1);
  tile(floor.incident.x,floor.incident.y,1);
  return graph;
}
function exit(room:Room,seat:number) {
  const desk=room.desks[seat];
  const world=(x:number,y:number)=>({x:room.x+x*desk.direction,y:room.y+y});
  // Leave from the open front of a workstation. The side cabinets, glass
  // partitions and monitor array occupy the other edges.
  return room.team.id==='command'
    ? [world(Math.abs(desk.x),desk.y),world(92,42),world(128,68)]
    : [world(Math.abs(desk.x),desk.y),world(17,29),world(35,36),world(64,34)];
}
export function aislePath(floor:Floor,from:Room,a:number,to:Room,b:number):Point[] {
  // Rear command stations have no guaranteed clearance beside the avatar.
  if(!from || !to || from.team.id===to.team.id || !from.desks[a] || !to.desks[b] || a>1 || b>1)return [];
  const graph=aisleGraph(floor);
  const start=exit(from,a),end=exit(to,b);
  const entry=start[start.length-1],goal=end[end.length-1];
  const parents=new Map<string,Point|null>([[key(entry),null]]);
  const queue=[entry];
  for(let i=0;i<queue.length;i++){
    const here=queue[i];
    if(key(here)===key(goal))break;
    for(const neighbor of graph.get(key(here))||[]){
      if(parents.has(key(neighbor)))continue;
      parents.set(key(neighbor),here);
      queue.push(neighbor);
    }
  }
  if(!parents.has(key(goal)))return [];
  const middle=[];
  for(let p=parents.get(key(goal));p && key(p)!==key(entry);p=parents.get(key(p)))middle.push(p);
  return [...start,...middle.reverse(),...end.reverse()];
}

// The scene currently preserves the source event on projected links. Treat it
// as optional, so a bare link, a co-used resource or an inferred department
// change can never be mistaken for an employee moving between teams.
function transition(edge:OfficeEdge & Partial<Pick<Relation,'event'|'taskId'>>,source:Placement,target:Placement,old:OfficeMapProps,next:OfficeMapProps){
  const e=edge.event;
  return !edge.inferred && !edge.dim && edge.active && (edge.kind==='handoff'||edge.kind==='collaboration') &&
    edge.from===source.room.team.id && edge.to===target.room.team.id && e?.event==='handoff' &&
    e.method==='recorded' && e.fromTeam===edge.from && e.teams.includes(edge.to) &&
    e.agentId===target.person.id && e.taskId===target.person.taskId && e.status==='running' &&
    e.at===edge.at && e.at>old.clock && e.at<=next.clock && (!next.replay||e.at===next.clock);
}

export function journey(before:Floor,after:Floor,old:OfficeMapProps,next:OfficeMapProps,existing:Journey|null):Journey|null {
  // A filter, inspection or seek can also change an employee's home room.
  // Require the same task, the same view and a nearby forward observation.
  if(old.replay!==next.replay || next.clock<old.clock || next.clock-old.clock>120000 ||
    next.paused || old.paused || old.selectedTask!==next.selectedTask || old.selectedTeam!==next.selectedTeam ||
    old.selectedAgent!==next.selectedAgent || old.selectedEdge!==next.selectedEdge)return null;
  if(!existing && old.clock===next.clock)return null;
  const now=seated(after);
  if(existing){
    const target=now.get(existing.id);
    const source=after.byId.get(existing.from);
    return target && target.person.taskId===existing.task && target.room.team.id===existing.team &&
      target.seat===existing.seat && !target.person.dim && target.person.status==='running' &&
      source && !source.seats[existing.originSeat] &&
      next.edges.some((e:OfficeEdge & {event?:Relation['event']})=>e.id===existing.edge&&!e.dim&&
        !e.inferred&&e.active&&e.event?.method==='recorded') ? existing : null;
  }
  const prior=seated(before);
  // Reserve the aisle for one short transition. Concurrent changes appear at
  // their destination immediately, never queued as fictional work.
  for(const [id,target] of now){
    const source=prior.get(id);
    if(!source || source.person.taskId!==target.person.taskId ||
      source.room.team.id===target.room.team.id || source.person.dim || target.person.dim ||
      target.person.status!=='running' || !after.byId.has(source.room.team.id) ||
      after.byId.get(source.room.team.id).seats[source.seat])continue;
    const edge=next.edges.find(e=>transition(e,source,target,old,next));
    if(!edge)continue;
    const path=aislePath(after,source.room,source.seat,target.room,target.seat);
    if(!path.length)continue;
    const length=path.slice(1).reduce((sum,p,i)=>sum+distance(path[i],p),0);
    return {id,team:target.room.team.id,seat:target.seat,path,length,task:target.person.taskId,elapsed:0,
      edge:edge.id,replay:next.replay,from:source.room.team.id,originSeat:source.seat};
  }
  return null;
}

export function advance(trip:Journey,floor:Floor,dt:number):Walker|null {
  const room=floor.byId.get(trip.team),person=room?.seats[trip.seat];
  if(!person||person.id!==trip.id)return null;
  trip.elapsed+=dt;
  const speed=Math.max(155,trip.length/(trip.replay?.9:3.2));
  const moved=trip.elapsed*speed;
  let left=moved;
  for(let i=1;i<trip.path.length;i++){
    const a=trip.path[i-1],b=trip.path[i],leg=distance(a,b);
    if(left>=leg){left-=leg;continue}
    const d=left/leg;
    const desk:Desk={x:a.x+(b.x-a.x)*d,y:a.y+(b.y-a.y)*d,direction:b.x>a.x?1:-1};
    return {person,desk,stride:moved*.18,color:room.team.color};
  }
  return null;
}
