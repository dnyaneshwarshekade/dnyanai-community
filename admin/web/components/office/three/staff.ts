import * as THREE from 'three';
import type { OfficeMapProps, OfficeAgent } from '../../../lib/officeMap';
import type { Relation } from '../../../lib/office';
import { Employee } from './employee';
import { type Point, type Seat, type Floor, clamp, distance, mix, seating } from './floor';

type Trip = {
  path:Point[];
  length:number;
  elapsed:number;
  from:Seat;
  to:Seat;
  waitingFor:Set<string>;
};
export type Worker = {
  rig:Employee;
  seat:Seat;
  agent:OfficeAgent;
  trip:Trip|null;
  lastPose:number;
  doneAt:number;
  refresh:boolean;
};
const transition = .38;

// Reserve intersecting paths for one walker at a time. This avoids head-on
// deadlocks even on a narrow aisle. Independent lanes can move in parallel.
export function pathsConflict(a:Point[], b:Point[]) {
  const clearance = .77;
  for (let i=1;i<a.length;i++) {
    const x0 = Math.min(a[i-1].x,a[i].x)-clearance, x1 = Math.max(a[i-1].x,a[i].x)+clearance;
    const z0 = Math.min(a[i-1].z,a[i].z)-clearance, z1 = Math.max(a[i-1].z,a[i].z)+clearance;
    for (let j=1;j<b.length;j++) {
      if (x0<=Math.max(b[j-1].x,b[j].x) && x1>=Math.min(b[j-1].x,b[j].x) &&
          z0<=Math.max(b[j-1].z,b[j].z) && z1>=Math.min(b[j-1].z,b[j].z)) return true;
    }
  }
  return false;
}
function planTrip(floor:Floor, from:Seat, to:Seat, workers:Map<string,Worker>) {
  const route = floor.grid.route(from.exit,to.exit);
  if (!route.length) return null;
  const path = [from,...route,to];
  const waitingFor = new Set<string>();
  for (const [id,w] of workers) if (w.trip && pathsConflict(path,w.trip.path)) waitingFor.add(id);
  const length = path.slice(1).reduce((v,p,i)=>v+distance(path[i],p),0);
  return {path,length,elapsed:0,from,to,waitingFor};
}

function step(trip:Trip, worker:Worker, delta:number, replay:boolean) {
  const {mesh} = worker.rig;
  const speed = replay?5.5:2.5;
  trip.elapsed += delta;
  const t = trip.elapsed;
  const end = 2*transition + trip.length/speed;
  let phase = clamp(Math.min(t,end-t)/transition,0,1);
  phase = phase*phase*(3-2*phase);
  const travelled = clamp((t-transition)*speed,0,trip.length);
  let left = travelled;
  for (let i=1;i<trip.path.length;i++) {
    const a = trip.path[i-1], b = trip.path[i], leg = distance(a,b);
    if (left>leg && i!==trip.path.length-1) { left -= leg; continue; }
    const f = clamp(left/(leg || 1),0,1);
    mesh.position.set(mix(a.x,b.x,f),.01,mix(a.z,b.z,f));
    const yaw = end-t<transition ? trip.to.yaw : Math.atan2(b.x-a.x,b.z-a.z);
    const gap = yaw-mesh.rotation.y;
    mesh.rotation.y += Math.atan2(Math.sin(gap),Math.cos(gap))*(1-Math.exp(-delta*18));
    break;
  }
  if (t>=end) {
    worker.trip = null;
    sit(worker);
  }
  return {standing:phase,stride:travelled*4.9};
}
function sit(w:Worker) {
  const {seat,rig} = w;
  rig.mesh.position.set(seat.x,.01,seat.z);
  rig.mesh.rotation.y = seat.yaw;
}

export class Staff {
  readonly group = new THREE.Group();
  readonly workers = new Map<string,Worker>();
  seats = new Map<string,Seat>();
  private replay = false;
  private clock = 0;
  private selection = '';

  sync(floor:Floor, p:OfficeMapProps, time:number, noMotion:boolean) {
    const selection = JSON.stringify([p.selectedTask,p.selectedTeam,p.selectedAgent,p.selectedEdge]);
    const previous = this.clock;
    const seek = p.replay!==this.replay || p.clock<previous || p.clock-previous>120000 ||
      selection!==this.selection;
    this.selection = selection;
    this.replay = p.replay;
    this.clock = p.clock;
    const old = this.seats;
    const next = seating(floor,p.agents,p.selectedAgent,seek?new Map():old);
    this.seats = next;
    const destinations = new Map(Array.from(next,([id,seat])=>[seat.key,id]));
    const origins = new Map(Array.from(old,([id,seat])=>[seat.key,id]));
    const colors = new Map(p.teams.map(t=>[t.id,t.color]));
    for (const [id,w] of this.workers) {
      if (!next.has(id)) { w.rig.dispose(); this.workers.delete(id); continue; }
      if (seek || noMotion || (w.trip && destinations.has(w.trip.from.key))) w.trip = null;
    }
    for (const a of p.agents) {
      const seat = next.get(a.id);
      if (!seat) continue;
      let w = this.workers.get(a.id);
      const tint = colors.get(a.teamId) || '#9aabbd';
      if (!w) {
        const rig = new Employee(a.id,tint);
        w = {rig,seat,agent:a,trip:null,lastPose:-1,doneAt:-10,refresh:true};
        this.workers.set(a.id,w);
        this.group.add(rig.mesh);
      } else {
        const moved = w.seat.key!==seat.key;
        // No re-enactment on seek, filter displacement or newly visible history.
        // A transition requires the same employee and a change in assigned room.
        if (moved) {
          const prior=w.agent;
          const possible = !seek && !noMotion && !w.trip && w.seat.room!==seat.room &&
            prior.taskId===a.taskId && !prior.dim && !a.dim && a.status==='running' &&
            !destinations.has(w.seat.key) && !origins.has(seat.key) &&
            p.edges?.some((edge: Partial<Relation>)=>{
              const event=edge.event;
              return !edge.inferred && !edge.dim && edge.active &&
                (edge.kind==='handoff'||edge.kind==='collaboration') &&
                edge.from===prior.teamId && edge.to===a.teamId &&
                event?.method==='recorded' && event.event==='handoff' &&
                event.fromTeam===edge.from && event.teams.includes(edge.to) &&
                event.agentId===a.id && event.taskId===a.taskId && event.status==='running' &&
                event.at===edge.at && event.at>previous && event.at<=p.clock && (!p.replay||event.at===p.clock);
            });
          w.trip = possible ? planTrip(floor,w.seat,seat,this.workers) : null;
        }
        if (seek) { w.doneAt=-10; w.lastPose=-1; }
        else if (w.agent.status!=='completed' && a.status==='completed') w.doneAt=time;
        if (w.rig.color!==tint) {
          const prior = w.rig.mesh;
          const rig = new Employee(a.id,tint);
          rig.mesh.position.copy(prior.position);
          rig.mesh.rotation.copy(prior.rotation);
          w.rig.dispose();
          w.rig = rig;
          this.group.add(w.rig.mesh);
          w.lastPose=-1;
        }
        w.refresh ||= moved || seek || a.dim!==w.agent.dim || a.status!==w.agent.status || a.activity!==w.agent.activity;
        w.agent = a;
        w.seat = seat;
      }
      if (w.trip && (a.status!=='running' || a.dim)) { w.trip=null; w.refresh=true; }
      if (!w.trip) sit(w);
    }
  }

  animate(time:number, delta:number, camera:THREE.Camera, low:boolean) {
    for (const w of this.workers.values()) {
      let standing=0, stride=0;
      const trip = w.trip;
      if (trip && delta>0) {
        for (const id of trip.waitingFor) if (!this.workers.get(id)?.trip) trip.waitingFor.delete(id);
        if (!trip.waitingFor.size) ({standing,stride}=step(trip,w,delta,this.replay));
      }
      const since = time-w.lastPose;
      const far = camera.position.distanceToSquared(w.rig.mesh.position)>500;
      const interval = trip ? 0 : low ? .1 : far ? 1/18 : 1/50;
      if (!w.refresh && (since<interval || delta===0)) continue;
      w.rig.update(w.agent,time,since,standing,stride,time-w.doneAt,w.lastPose<0 || !delta);
      w.lastPose=time;
      w.refresh=false;
    }
  }

  dispose() {
    for (const w of this.workers.values()) w.rig.dispose();
    this.workers.clear();
    this.seats.clear();
  }
}
