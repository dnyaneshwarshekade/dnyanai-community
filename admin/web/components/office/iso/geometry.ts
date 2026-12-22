import { incidentRoom, type OfficeAgent, type OfficeEdge, type OfficeTeam } from '@/lib/officeMap';

export type Point = { x: number; y: number };
export type Rect = Point & { w:number; h:number };
export type View = Point & { zoom:number; turn:number };
export const overview:View = { x:0, y:0, zoom:1, turn:0 };
export const clamp = (n:number, lo:number, hi:number) => Math.max(lo, Math.min(hi,n));
export const step = { x:128, y:68 };
export const polar = (a:number, r:number):Point => ({x:Math.cos(a)*r,y:Math.sin(a)*r});
export const inside = (p:Point, box:Rect) => p.x>=box.x && p.x<=box.x+box.w && p.y>=box.y && p.y<=box.y+box.h;

export function project(x:number,z:number,turn:number):Point {
  x-=1.5;
  z-=1.5;
  for(let i=0; i<turn; i++) [x,z] = [-z,x];
  return {x:(x-z)*step.x, y:(x+z)*step.y};
}

export type Desk = Point & { direction:1|-1 };
const desks:Desk[] = [
  {x:-33, y:13, direction:-1},
  {x:33, y:13, direction:1},
];
const commandDesks:Desk[] = [
  {x:-109,y:13,direction:-1},
  {x:109,y:13,direction:1},
  {x:-68,y:-20,direction:-1},
  {x:68,y:-20,direction:1},
];
export type Room = Point & {
  team:OfficeTeam;
  desks:Desk[];
  seats:OfficeAgent[];
  coordinator?:OfficeAgent;
  people:OfficeAgent[];
};
export type Route = {edge:OfficeEdge; points:Point[]; lane:number};
export type Floor = {
  rooms: Room[];
  byId: Map<string,Room>;
  incident:Point;
  bounds:Rect;
  routes:Route[];
};

function priority(a:OfficeAgent,selected:string) {
  if (a.id===selected) return -2;
  if (a.endpoint) return -1;
  return Number(a.dim)*10 + ['failed','blocked','running','waiting','queued','completed','idle','unknown','cancelled'].indexOf(a.status);
}

// A single record places an employee. Connections always come from the supplied event list.
export function floorPlan(teams:OfficeTeam[],agents:OfficeAgent[],edges:OfficeEdge[],selected:string,turn:number):Floor {
  const grouped = new Map<string,OfficeAgent[]>();
  const unique = new Set<string>();
  for(const agent of agents) {
    if(unique.has(agent.id)) continue;
    unique.add(agent.id);
    const people = grouped.get(agent.teamId) || [];
    people.push(agent);
    grouped.set(agent.teamId, people);
  }
  const rooms = teams.map(team=>{
    const people = grouped.get(team.id) || [];
    const available = team.id==='command'? commandDesks:desks;
    people.sort((a,b)=>priority(a,selected)-priority(b,selected)||a.id.localeCompare(b.id));
    const coordinator=team.id==='command'?people.find(a=>a.name==='DnyanAI'):undefined;
    const seats = people.filter(a=>a!==coordinator).slice(0,available.length).sort((a,b)=>a.id.localeCompare(b.id));
    return {team,...project(team.x,team.z,turn),desks:available,people,seats,coordinator};
  }).sort((a,b)=>a.y-b.y || a.x-b.x);
  const byId = new Map(rooms.map(room=>[room.team.id,room]));
  // Preserve the footprint of the original floor during filtering and add rows for configured teams.
  const xs=rooms.map(r=>r.x),ys=rooms.map(r=>r.y);
  const x=Math.min(-3*step.x,...xs)-149;
  const y=Math.min(-3*step.y,...ys)-105;
  const bounds={x,y,w:Math.max(3*step.x,...xs)+149-x,h:Math.max(3*step.y,...ys)+105-y};
  const endpoints=new Map<string,Point>();
  for(const room of rooms){
    if(room.team.id==='command')endpoints.set('command',{x:room.x,y:room.y-30});
    room.seats.forEach((a,i)=>{
      const desk=room.desks[i];
      endpoints.set(JSON.stringify([room.team.id,a.id]),{x:room.x+desk.x-9*desk.direction,y:room.y+desk.y-35});
    });
  }
  const keyOf=(team:string,id?:string)=>team==='command'?team:JSON.stringify([team,id]);
  const pairs = new Map<string,OfficeEdge[]>();
  for(const edge of edges) {
    const a=keyOf(edge.from,edge.fromAgent),b=keyOf(edge.to,edge.toAgent);
    if(edge.dim || a===b || !endpoints.has(a) || !endpoints.has(b))continue;
    const key = JSON.stringify([a,b].sort());
    const links = pairs.get(key)||[];
    links.push(edge);
    pairs.set(key, links);
  }
  const routes:Route[]=[];
  for(const group of pairs.values()) {
    group.sort((a,b)=>a.id.localeCompare(b.id)).forEach((edge,i)=>{
      const from=endpoints.get(keyOf(edge.from,edge.fromAgent))!,to=endpoints.get(keyOf(edge.to,edge.toAgent))!;
      const lane = (i-(group.length-1)/2)*(edge.from<edge.to?1:-1);
      routes.push({edge,lane,points:edgePath(from,to,lane,edge)});
    });
  }
  return {rooms,byId,incident:project(incidentRoom.x,incidentRoom.z,turn),bounds,routes};
}

// The small status badge moves with the employee. Use it for both ink and picking.
export function routePoints(route:Route,walker?:{person:OfficeAgent;desk:Desk}|null){
  const {edge,points,lane}=route;
  if(!walker || walker.person.id!==edge.fromAgent && walker.person.id!==edge.toAgent)return points;
  const {desk,person}=walker;
  const badge={x:desk.x-9*desk.direction,y:desk.y-38};
  return edgePath(person.id===edge.fromAgent?badge:points[0],person.id===edge.toAgent?badge:points[32],lane,edge);
}
function edgePath(a:Point,b:Point,lane:number,edge:OfficeEdge):Point[] {
  const dx=b.x-a.x, dy=b.y-a.y;
  const length = Math.hypot(dx,dy)||1;
  const sign = edge.from<edge.to ? 1 : -1;
  const bias = Math.sign((a.x+b.x)*-dy+(a.y+b.y)*dx) || sign;
  const bow = Math.min(84,length*.17)*bias + lane*22;
  return Array.from({length:33},(_,i)=>{
    const t=i/32, drift=4*t*(1-t)*bow;
    return {x:a.x+dx*t-drift*dy/length,y:a.y+dy*t+drift*dx/length};
  });
}

export type Camera = { w:number; h:number; scale:number; fit:number; x:number; y:number; view:View };
export function fitView(floor:Floor,turn:number):View {
  const {x,y,w,h}=floor.bounds;
  return {x:x+w/2,y:y+h/2,zoom:1,turn};
}
export function turnView(view:View):View {
  return {x:-view.y*step.x/step.y,y:view.x*step.y/step.x,zoom:view.zoom,turn:(view.turn+1)%4};
}
export function camera(floor:Floor,view:View,w:number,h:number):Camera {
  const { bounds }=floor;
  const fit=Math.max(.02,Math.min((w-20)/bounds.w,(h-18)/bounds.h));
  const scale=fit*view.zoom;
  return {w,h,fit,scale,view,x:w/2-view.x*scale,y:h/2-view.y*scale};
}
export const screen = (cam:Camera,p:Point) => ({x:p.x*cam.scale+cam.x,y:p.y*cam.scale+cam.y});
export const world = (cam:Camera,p:Point) => ({x:(p.x-cam.x)/cam.scale,y:(p.y-cam.y)/cam.scale});
export function constrain(bounds:Rect,view:View):View {
  return {...view,x:clamp(view.x,bounds.x,bounds.x+bounds.w),y:clamp(view.y,bounds.y,bounds.y+bounds.h),zoom:clamp(view.zoom,.7,10)};
}
export function zoomAt(cam:Camera,anchor:Point,ratio:number):View {
  const next=clamp(cam.view.zoom*ratio,.7,10);
  const p=world(cam,anchor);
  return {...cam.view,zoom:next,x:p.x-(anchor.x-cam.w/2)/(cam.fit*next),y:p.y-(anchor.y-cam.h/2)/(cam.fit*next)};
}
export function focusRooms(cam:Camera,rooms:Room[]):View {
  if(!rooms.length) return {...overview,turn:cam.view.turn};
  const x0=Math.min(...rooms.map(r=>r.x-(r.team.id==='command'?242:152)));
  const x1=Math.max(...rooms.map(r=>r.x+(r.team.id==='command'?242:152)));
  const y0=Math.min(...rooms.map(r=>r.y-(r.team.id==='command'?164:118)));
  const y1=Math.max(...rooms.map(r=>r.y+(r.team.id==='command'?164:118)));
  const scale=Math.min(2.5,cam.w/(x1-x0),cam.h/(y1-y0));
  return {x:(x0+x1)/2,y:(y0+y1)/2,turn:cam.view.turn,zoom:clamp(scale/cam.fit,1,10)};
}

export type Badge = Rect & {room:Room; dense:boolean; anchor:Point; title:string; toggle:number};
export function overlap(a:Rect,b:Rect,gap=0) {
  return a.x < b.x+b.w+gap && a.x+a.w+gap>b.x && a.y < b.y+b.h+gap && a.y+a.h+gap>b.y;
}
const compactNames:Record<string,string> = {
  'Business analysis':'Analysis', Documentation:'Docs', Management:'Mgmt', Development:'Dev'
};

export function badges(floor:Floor,cam:Camera):Badge[] {
  const {w,h,scale}=cam;
  const dense=scale<.72;
  const small=scale<.47;
  const row=dense?26:39;
  const window:Rect={x:0,y:0,w,h};
  const occupied:Rect[]=[miniMap(floor,cam).box,{x:8,y:8,w:w<400?38:124,h:33}];
  const cards:Badge[]=[];
  const faces=floor.rooms.flatMap(room=>room.seats.map((_,i)=>{
    const desk=room.desks[i];
    const head=screen(cam,{x:room.x+desk.x-12,y:room.y+desk.y-40});
    return {...head,w:24*scale,h:32*scale};
  }));
  // Keep the coordinator first and make every visible label a distinct hit target.
  // Collapse to a shorter name on phones, while the tooltip and directory retain the full name.
  const order=[...floor.rooms].sort((a,b)=>Number(b.team.id==='command')-Number(a.team.id==='command') ||
    Number(a.team.dim)-Number(b.team.dim) || Math.abs(a.y)-Math.abs(b.y));
  for(const room of order) {
    const center=screen(cam,room), isCommand=room.team.id==='command';
    const side=room.y>0||isCommand?1:-1;
    const name=isCommand?'DnyanAI':(room.team.short||room.team.name).replace(/ Team$/i,'');
    const title=(small||dense&&name.length>12)?compactNames[name]||name:name;
    const width=dense?clamp(Math.ceil(46+title.length*7),small?74:88,small?104:136):clamp(Math.ceil(55+title.length*8),150,182);
    const toggle=dense?23:26;
    const lift=Math.max(0,Math.min((h/2-45)/4-step.y*scale,26));
    const extra=!isCommand && dense && cam.view.zoom<=1.25?(1+Math.abs(room.y)/step.y)*lift:0;
    const dy=isCommand?Math.max(36,61*scale):Math.max(row*.72,75*scale)+extra;
    const anchor={x:center.x,y:center.y+(isCommand?30:44)*scale*side};
    if (!inside(anchor,window) && cam.view.zoom>1.1) continue;
    const direction=Math.sign(room.x)||1;
    const clearMini = small && room.y > step.y && center.y+dy+row/2 > occupied[0].y-4;
    const cx=center.x+Math.sign(room.x)*Math.min(14,scale*18) - (clearMini ? Math.max(12,50-(w-320)*.4):0);
    const desired={x:cx-width/2,y:center.y+dy*side-row/2};
    const base={x:Math.round(clamp(desired.x,4,w-width-4)),y:Math.round(clamp(desired.y,4,h-row-4)),w:width,h:row};
    const offsets=[0,direction*8,-direction*8,direction*16,-direction*16,direction*28,-direction*28,direction*42,-direction*42,direction*60,-direction*60];
    let chosen:Rect|undefined,fallback:Rect|undefined;
    for(const y of [0,side*6,-side*6,side*14,-side*14,side*(row+4),-side*(row+4)]) {
      for(const x of offsets){
        const option={...base,x:base.x+x,y:base.y+y};
        if(option.x<3 || option.x+width>w-3 || option.y<3 || option.y+row>h-3) continue;
        if(occupied.some(item=>overlap(item,option,4)))continue;
        // Keep badges away from faces and line endpoints whenever space permits.
        if(faces.some(face=>overlap(face,option,2))){fallback??=option;continue}
        chosen=option;
        break;
      }
      if(chosen)break;
    }
    // When an extension has more rooms than can fit at this scale, keep the
    // floor interactive and expose the remaining departments via the directory.
    chosen??=fallback;
    if(!chosen)continue;
    occupied.push(chosen);
    cards.push({...chosen,room,dense,title,toggle,anchor});
  }
  return cards;
}

export function miniMap(floor:Floor,cam:Camera) {
  const width = cam.w<520 || cam.h<390?84:132;
  const scale = (width-12)/floor.bounds.w;
  const height = Math.round(floor.bounds.h*scale)+10;
  const box={x:cam.w-width-10,y:cam.h-height-10,w:width,h:height};
  const origin=fitView(floor,0);
  const map=(p:Point)=>({x:(p.x-origin.x)*scale+box.x+width/2,y:(p.y-origin.y)*scale+box.y+height/2});
  const inverse=(p:Point)=>({x:(p.x-box.x-width/2)/scale+origin.x,y:(p.y-box.y-height/2)/scale+origin.y});
  const viewport={...map(world(cam,{x:0,y:0})),w:cam.w*scale/cam.scale,h:cam.h*scale/cam.scale};
  return {box,scale,viewport,map,inverse};
}

export type Hit = {kind:'team'|'agent'|'edge'|'toggle';id:string;label:string;detail:string};
export function teamDetail(team:OfficeTeam) {
  return [team.active+' active',team.tasks+' task'+(team.tasks===1?'':'s'),team.blocked?team.blocked+' blocked':'',team.progress!=null?Math.round(team.progress)+'%':''].filter(Boolean).join(' · ');
}
export const teamHit=(team:OfficeTeam):Hit=>({kind:'team',id:team.id,label:team.name, detail:teamDetail(team)});
export const agentHit=(a:OfficeAgent):Hit=>({kind:'agent',id:a.id,label:a.name,detail:[a.status,a.activity==='idle'||a.activity===a.status?'':a.activity,a.taskId].filter(Boolean).join(' · ')});
export const edgeHit=(edge:OfficeEdge):Hit=>({kind:'edge',id:edge.id,label:edge.label,detail:[edge.participants,edge.kind,edge.inferred?'Inferred':'Recorded',edge.count>1?edge.count+' events':''].filter(Boolean).join(' · ')});

export function hitAt(floor:Floor,cam:Camera,labels:Badge[],connections:boolean,mouse:Point,walker?:{person:OfficeAgent;desk:Desk}|null):Hit|null {
  for(const card of labels) if(inside(mouse,card)) {
    return mouse.x>=card.x+card.w-card.toggle?{kind:'toggle',id:card.room.team.id,label:card.room.team.name,detail:'Toggle department roster'}:teamHit(card.room.team);
  }
  const p=world(cam,mouse);
  if(walker && Math.abs(p.x-walker.desk.x)<Math.max(15,10/cam.scale) &&
    Math.abs(p.y-walker.desk.y+19)<Math.max(23,10/cam.scale))return agentHit(walker.person);
  for(const room of floor.rooms) {
    if(room.coordinator&&Math.abs(p.x-room.x)<40&&Math.abs(p.y-room.y+36)<39)return agentHit(room.coordinator);
    for(let i=0;i<room.seats.length;i++) {
      if(room.seats[i].id===walker?.person.id)continue;
      const desk=room.desks[i];
      const x=p.x-room.x-desk.x,y=p.y-room.y-desk.y;
      if(Math.abs(x-desk.direction*8)<Math.max(28,10/cam.scale)&&Math.abs(y+14)<Math.max(25,10/cam.scale)) return agentHit(room.seats[i]);
    }
  }
  if(connections) {
    let closest = 8/cam.scale;
    let edge:OfficeEdge|null = null;
    for(const route of floor.routes) {
      const points=routePoints(route,walker);
      for(let i=1;i<points.length;i++){
        const a=points[i-1],b=points[i],dx=b.x-a.x,dy=b.y-a.y;
        const t=clamp(((p.x-a.x)*dx+(p.y-a.y)*dy)/(dx*dx+dy*dy||1),0,1);
        const d=Math.hypot(p.x-a.x-t*dx,p.y-a.y-t*dy);
        if(d<closest){closest=d;edge=route.edge;}
      }
    }
    if(edge)return edgeHit(edge);
  }
  for(const room of floor.rooms) {
    const x=Math.abs(p.x-room.x),y=Math.abs(p.y-room.y+8);
    if(x/step.x+y/step.y<(room.team.id==='command'?1.78:.93)) return teamHit(room.team);
  }
  return null;
}


