import * as THREE from 'three';
import { criticalColor, linkColors, type OfficeEdge, type OfficeMapProps, type OfficeTeam, stepText } from '../../../lib/officeMap';
import type { Staff, Worker } from './staff';
import { clamp, distance, isCoordinator, type Floor, type Point, INCIDENT, type Room } from './floor';
import { BRAND, statusColors } from './furniture';

type XY={x:number;y:number};
type Rect=XY&{w:number;h:number};
export type Hit={kind:'team'|'agent'|'edge'; id:string; label:string};
type Area=Rect&{hit:Hit};
type Wire={points:XY[];hit:Hit};
type Route={edge:OfficeEdge; points:THREE.Vector3[]; refresh:()=>void};
const TAU=Math.PI*2;
const V=THREE.Vector3;
const compactNames:Record<string,string>={network:'Net',cloud:'Cloud',security:'Sec',development:'Dev',devops:'Ops',database:'DB',
  research:'R&D',management:'Mgmt',analyst:'BA',documentation:'Docs',qa:'QA'};
const font='system-ui, -apple-system, sans-serif';

export function lineDistance(point:XY,a:XY,b:XY) {
  const dx=b.x-a.x,dy=b.y-a.y;
  const u=clamp(((point.x-a.x)*dx+(point.y-a.y)*dy)/(dx*dx+dy*dy||1),0,1);
  return Math.hypot(point.x-a.x-u*dx,point.y-a.y-u*dy);
}

const headHeight=(worker:Worker)=>worker.trip?2.04:1.72;
export function officeRoutes(links:OfficeEdge[],floor:Floor,staff:Staff):Route[] {
  const used=new Map<string,number>();
  const routes:Route[]=[];
  function anchor(team:string,id?:string){
    const room=floor.rooms.get(team);
    if(!room)return;
    if(team==='command')return (v:THREE.Vector3)=>v.set(room.x,4.18,room.z);
    const worker=id && staff.workers.get(id);
    if(!worker || worker.agent.teamId!==team)return;
    return (v:THREE.Vector3)=>v.copy(worker.rig.mesh.position).setY(headHeight(worker));
  }
  for(const edge of links){
    if(edge.dim || edge.from===edge.to)continue;
    const a=anchor(edge.from,edge.fromAgent),b=anchor(edge.to,edge.toAgent);
    if(!a || !b)continue;
    const id=JSON.stringify([edge.fromAgent||'',edge.toAgent||''].sort());
    const n=used.get(id)||0;
    used.set(id,n+1);
    const lane=(n%2?-1:1)*(edge.from<edge.to?1:-1)*(.46+Math.floor(n/2)*.94);
    const curve=new THREE.QuadraticBezierCurve3();
    const points=Array.from({length:23},()=>new V());
    // Workers can walk, change rigs or meet in the incident room between syncs.
    // Cache stationary curves and resample only when a physical endpoint moves.
    const left=new V(),right=new V();
    const refresh=()=>{
      a(left); b(right);
      if(curve.v0.equals(left) && curve.v2.equals(right))return;
      curve.v0.copy(left); curve.v2.copy(right);
      const len=distance(left,right)||1;
      const control=curve.v1.addVectors(left,right).multiplyScalar(.5);
      control.x+=(right.z-left.z)*lane/len;
      control.z-=(right.x-left.x)*lane/len;
      control.y=Math.max(left.y,right.y)+1.2+Math.min(len*.065,1.8)+n*.22;
      points.forEach((point,i)=>curve.getPoint(i/22,point));
    };
    refresh();
    routes.push({edge,points,refresh});
  }
  return routes;
}

function roundBox(c:CanvasRenderingContext2D,r:Rect,radius:number){
  c.beginPath();
  c.roundRect(r.x,r.y,r.w,r.h,radius);
}
function dot(c:CanvasRenderingContext2D,x:number,y:number,r:number,color:string) {
  c.beginPath(); c.arc(x,y,r,0,TAU); c.fillStyle=color; c.fill();
}
const center=(p:XY,w:number,h:number):Rect=>({x:p.x-w/2,y:p.y-h/2,w,h});
const inside=(p:XY,r:Rect)=>p.x>=r.x && p.y>=r.y && p.x<=r.x+r.w && p.y<=r.y+r.h;
const overlap=(r:Rect,b:Rect,padding=4)=>r.x<b.x+b.w+padding && r.x+r.w+padding>b.x && r.y<b.y+b.h+padding && r.y+r.h+padding>b.y;

export function teamHit(t:OfficeTeam):Hit{
  const count=t.total+' '+(t.total===1?'contributor':'contributors');
  const extra=t.blocked?' · '+t.blocked+' blocked':t.progress==null?'':' · '+Math.round(t.progress)+'%';
  return {kind:'team',id:t.id,label:t.name+' · '+t.active+' active · '+count+extra};
}
export function edgeHit(edge:OfficeEdge,teams:OfficeTeam[]):Hit {
  const name=(id:string)=>teams.find(t=>t.id===id)?.short || id;
  return {kind:'edge',id:edge.id,label:name(edge.from)+(edge.kind==='shared'?' ↔ ':' → ')+name(edge.to)+' · '+(edge.participants?edge.participants+' · ':'')+edge.label};
}
function roomHit(room:Room,teams:OfficeTeam[]) {
  const team=teams.find(t=>t.id===room.id);
  return team?teamHit(team):null;
}

const ground = new THREE.Plane(new V(0,1,0),-.06);

export class Overlay {
  private readonly context:CanvasRenderingContext2D;
  private readonly scratch=new V();
  private readonly ray=new THREE.Raycaster();
  private readonly pointer=new THREE.Vector2();
  private readonly vp=new THREE.Matrix4();
  private w=1;
  private h=1;
  private areas:Area[]=[];
  private wires:Wire[]=[];
  private labels:Rect[]=[];
  private routes:Route[]=[];
  private props:OfficeMapProps;
  private floor:Floor;
  private scale=1;
  private hovering:Hit|null=null;
  private tip:XY|null=null;
  private people=new Map<string,string[]>();
  private focus='';
  private showNames=false;

  constructor(readonly canvas:HTMLCanvasElement) {
    const ctx=canvas.getContext('2d');
    if(!ctx)throw Error('A canvas context is required for office labels');
    this.context=ctx;
  }

  resize(width:number,height:number,pixelRatio:number){
    this.w=width; this.h=height;
    this.canvas.width=Math.max(1,Math.round(width*pixelRatio));
    this.canvas.height=Math.max(1,Math.round(height*pixelRatio));
    this.context.setTransform(pixelRatio,0,0,pixelRatio,0,0);
  }

  sync(p:OfficeMapProps,floor:Floor,staff:Staff){
    this.props=p;
    this.floor=floor;
    this.people.clear();
    for(const a of p.agents){
      if(isCoordinator(a))continue;
      if(!this.people.has(a.teamId))this.people.set(a.teamId,[]);
      this.people.get(a.teamId)!.push(a.id);
    }
    this.routes=p.connections?officeRoutes(p.edges,floor,staff):[];
    this.routes.sort(({edge:a},{edge:b})=>(Number(a.id===p.selectedEdge)-Number(b.id===p.selectedEdge)) ||
      (Number(b.dim)-Number(a.dim)) || (Number(a.active)-Number(b.active)));
    // Never keep a hover card from another live revision or replay instant.
    this.hovering=null;
    this.tip=null;
  }

  hover(p:XY|null,hit:Hit|null){
    this.tip=p;
    this.hovering=hit;
  }

  private project(x:number,y:number,z:number){
    const pt=this.scratch.set(x,y,z).applyMatrix4(this.vp);
    if(pt.z< -1 || pt.z>1 || !Number.isFinite(pt.x+pt.y))return null;
    return {x:(pt.x+1)*.5*this.w, y:(1-pt.y)*.5*this.h};
  }

  private projected(p:Point,y:number){return this.project(p.x,y,p.z)}

  pick(point:XY,camera:THREE.Camera){
    for(let i=this.areas.length-1;i>=0;i--) if(inside(point,this.areas[i]))return this.areas[i].hit;
    let near:Hit|null=null,closest=6;
    for(let i=this.wires.length-1;i>=0;i--){
      const w=this.wires[i];
      for(let j=1;j<w.points.length;j++){
        const d=lineDistance(point,w.points[j-1],w.points[j]);
        if(d<closest){near=w.hit;closest=d;}
      }
    }
    if(near)return near;
    this.pointer.set(point.x/this.w*2-1,1-point.y/this.h*2);
    this.ray.setFromCamera(this.pointer,camera);
    const p=this.ray.ray.intersectPlane(ground,this.scratch);
    if(!p)return null;
    for(const room of this.floor.rooms.values()){
      if(Math.abs(p.x-room.x)<(room.id==='command'?8.35:4.29) && Math.abs(p.z-room.z)<(room.id==='command'?6.14:3.24)){
        return roomHit(room,this.props.teams);
      }
    }
    return null;
  }

  private wire(route:Route,time:number){
    const {edge}=route, c=this.context, p=this.props;
    const points:XY[]=[];
    route.refresh();
    for(const v of route.points){
      const point=this.project(v.x,v.y,v.z);
      if(!point)return;
      points.push(point);
    }
    if(points.every(v=>v.x<0)||points.every(v=>v.y<0)||points.every(v=>v.x>this.w)||points.every(v=>v.y>this.h))return;
    const selected=p.selectedEdge===edge.id || this.hovering?.id===edge.id;
    const recent=edge.kind==='handoff' && edge.at<=p.clock && p.clock-edge.at<30000;
    const animated=(edge.active||recent)&&!edge.dim && edge.kind!=='shared' && edge.kind!=='inactive';
    const color=linkColors[edge.kind] || linkColors.inactive;
    c.save();
    c.globalAlpha=selected||edge.critical&&!edge.dim?1:edge.dim?.17:animated?.93:.52;
    c.lineJoin='round';
    c.lineCap='round';
    c.beginPath(); c.moveTo(points[0].x,points[0].y);
    for(let i=1;i<points.length;i++)c.lineTo(points[i].x,points[i].y);
    if(edge.critical && !edge.dim){c.save();c.globalAlpha=.45;c.lineWidth=10;c.strokeStyle=criticalColor;c.stroke();c.restore()}
    c.lineWidth=selected?5.2:3.5;
    c.strokeStyle='#14171e98'; c.stroke();
    c.lineWidth=selected?2.8:animated?1.9:1.45;
    if(edge.kind==='dependency')c.setLineDash([6,5]);
    else if(edge.kind==='shared')c.setLineDash([1,4]);
    else if(edge.inferred)c.setLineDash([8,3]);
    if(animated)c.lineDashOffset=-time*8;
    c.strokeStyle=color;
    c.stroke();
    c.setLineDash([]);
    if(edge.kind!=='shared' && edge.kind!=='inactive'){
      const j=Math.floor(points.length*.87);
      const prev=points[j-1],v=points[j],yaw=Math.atan2(v.y-prev.y,v.x-prev.x);
      c.save();
      c.translate(v.x,v.y); c.rotate(yaw);
      c.fillStyle=color;
      c.beginPath(); c.moveTo(5,0); c.lineTo(-4,-4); c.lineTo(-2,0); c.lineTo(-4,4); c.closePath();c.fill();
      c.restore();
    }
    for(const anchor of [points[0],points[points.length-1]]){
      dot(c,anchor.x,anchor.y,3.6,'#171b23');
      dot(c,anchor.x,anchor.y,2.5,color);
    }
    if(animated){
      const pos=((time*(edge.kind==='dependency'?.21:.4)+(edge.at%1009)/1009)%1)*(points.length-1);
      const i=Math.floor(pos),a=points[i],b=points[Math.min(i+1,points.length-1)];
      const x=a.x+(b.x-a.x)*(pos-i), y=a.y+(b.y-a.y)*(pos-i);
      dot(c,x,y,5.5,color+'50'); dot(c,x,y,2.9,color); dot(c,x,y,1.4,'#ffffff');
    }
    c.restore();
    this.wires.push({points,hit:edgeHit(edge,p.teams)});
  }

  private zone(room:Room,team:OfficeTeam){
    const c=this.context, p=this.props;
    const active=team.id===p.selectedTeam || team.id===this.focus;
    const hover=this.hovering?.id===team.id;
    if(!active&&!hover)return;
    const w=room.id==='command'?8.3:4.24, d=room.id==='command'?6.1:3.23;
    c.save();
    c.beginPath();
    for(const [dx,dz] of [[-w,-d],[w,-d],[w,d],[-w,d]]){
      const pt=this.project(room.x+dx,.11,room.z+dz);
      if(!pt){c.restore();return}
      c.lineTo(pt.x,pt.y);
    }
    c.closePath();c.lineJoin='round';
    c.strokeStyle=hover?'#e2f2ff':team.color;
    c.lineWidth=active?2.35:1.4;
    c.stroke();
    c.fillStyle=team.color+'14';c.fill();
    c.restore();
  }

  private canPlace(rect:Rect){
    return rect.x>2 && rect.x+rect.w<this.w-2 && rect.y>2 && rect.y+rect.h<this.h-2 &&
      !this.labels.some(r=>overlap(rect,r,3));
  }

  private plate(room:Room,team:OfficeTeam|undefined,staff:Staff,meeting:number) {
    const p=this.props,c=this.context;
    const hub=room.id==='command';
    const selected=room.id===p.selectedTeam || room.id===this.focus;
    const hover=room.id===this.hovering?.id;
    const important=selected||hover||hub;
    const tint=team?.color || '#aad4f8';
    const small=this.scale<13;
    const tiny=this.scale<10.35;
    const label=tiny&&!hub?(team?(compactNames[team.id]||team.short.slice(0,4)):'Incident'):team?.short || 'Incident room';
    const size=hub&&!small?14:small?10:12;
    const count=team?.active??meeting;
    const h=small?20:hub?29:25;
    const alert=!!team?.blocked||team?.status==='failed';
    const overflow=(this.people.get(room.id)||[]).filter(id=>!staff.workers.has(id)).length;
    const seated=(this.people.get(room.id)||[]).filter(id=>staff.seats.get(id)?.room===room.id).length;
    const tally=team?.step && !hub?stepText(team,small):!team || small || hub?String(count):count?count+' active':seated+' seated';
    const countText=(team?.step && !hub?(alert?'! ':'')+tally:alert?'!'+(tiny?'':' '+(team?.blocked || '')):tally)+(overflow && !tiny?'  +'+overflow:'');
    const badge=team && !hub || count>0;
    c.font='650 '+size+'px '+font;
    const tagWidth=badge?c.measureText(countText).width+17:0;
    const width=Math.ceil((tiny?18:25)+c.measureText(label).width+tagWidth);
    const anchors = hub?[[0,.3,3.99],[0,4.97,-.32]]:
      (this.scale>27?[[0,2.99,-3.07],[0,.18,2.99]]:[[0,2.27,-2.45],[0,.21,2.94],[0,2.11,.36]]);
    let pos:Rect|null=null;
    for(const [dx,y,dz] of anchors){
      const point=this.project(room.x+dx,y,room.z+dz);
      if(!point)continue;
      const rect=center(point,width,h);
      if(important || tiny){
        if(rect.x < -width*.52 || rect.y < -h || rect.x>this.w-width*.5 || rect.y>this.h)continue;
        rect.x=clamp(rect.x,5,this.w-width-5);
        rect.y=clamp(rect.y,5,this.h-h-5);
      }
      if(this.canPlace(rect)){pos=rect;break}
    }
    if(!pos)return;
    this.labels.push(pos);
    if(team)this.areas.push({...pos,hit:teamHit(team)});
    const {x,y,w}=pos,cy=y+h/2;
    c.save();
    c.globalAlpha=team?.dim&&!important?.67:1;
    roundBox(c,{...pos,y:y+2},7);
    c.fillStyle='#0a0c104d';c.fill();
    roundBox(c,pos,7);c.fillStyle=hub?'#2c211e':important?'#232934':'#14181ff5';c.fill();
    c.lineWidth=important?1.5:1;
    c.strokeStyle=important?tint:tint+'9e';c.stroke();
    dot(c,x+(tiny?7:10),cy,tiny?2.3:3,tint);
    c.textAlign='left';
    c.textBaseline='middle';
    c.fillStyle=hub?'#ffd4ad':'#f0f7ff';
    c.fillText(label,x+(tiny?12:17),cy+.5);
    if(badge){
      const ink=alert?statusColors[team?.status==='failed'?'failed':'blocked']:count?'#78efc6':'#9bb0c7';
      roundBox(c,{x:x+w-tagWidth,y:y+4,w:tagWidth-4,h:h-8},4);
      c.fillStyle=ink+'24';c.fill();
      c.textAlign='center';c.fillStyle=ink;
      c.font='700 '+(size-1)+'px '+font;
      c.fillText(countText,x+w-tagWidth/2-2,cy+.5);
    }
    if(team?.progress!=null){
      c.fillStyle=tint;
      c.fillRect(x+7,y+h-1.4,(w-14)*clamp(team.progress/100,0,1),1.65);
    }
    c.restore();
  }

  private employee(staff:Staff) {
    const p=this.props,c=this.context;
    const ordered=[...staff.workers.values()].sort((a,b)=>Number(b.agent.id===p.selectedAgent)-Number(a.agent.id===p.selectedAgent));
    for(const worker of ordered){
      const {agent:a,seat,rig}=worker;
      const active=a.id===p.selectedAgent || a.id===this.hovering?.id;
      const info:Hit={kind:'agent',id:a.id,label:a.name+' · '+(a.status==='running'?a.activity:a.status)};
      const m=rig.mesh.position;
      const head=this.projected(m,headHeight(worker));
      const foot=this.projected(m,.26);
      if(!head || !foot)continue;
      const mid=this.projected(m,1.12)!;
      const scale=Math.max(6,Math.hypot(head.x-foot.x,head.y-foot.y)*.34);
      const radius=clamp(scale+this.scale*.12,9,58);
      this.areas.push({...center(mid,2*radius,2.85*radius),hit:info});
      if(!worker.trip){
        const desk=this.projected(seat.desk,1.03);
        if(desk)this.areas.push({...center(desk,radius*2.7,radius*1.7),hit:info});
      }
      const color=statusColors[a.status];
      if(active){
        c.save();c.strokeStyle='#ffe2b5';c.lineWidth=2;
        c.beginPath();c.ellipse(foot.x,foot.y,radius+4,radius*.56+3,0,0,TAU);c.stroke();c.restore();
      }
      if(!p.labels && !active)continue;
      const issue=['blocked','failed','waiting'].includes(a.status);
      if((this.showNames&&!a.dim) || active) {
        c.font='600 11px '+font;
        const w=Math.min(182,c.measureText(a.name).width+25);
        const r=center({x:head.x,y:head.y-17},w,22);
        if(this.canPlace(r)){
          this.labels.push(r);
          this.areas.push({...r,hit:info});
          roundBox(c,r,6); c.fillStyle=active?'#291e17':'#171b23f2'; c.fill();
          c.strokeStyle=active?BRAND:'#767e8d';c.lineWidth=1;c.stroke();
          dot(c,r.x+10,r.y+11,3.2,color);
          c.textAlign='left';c.textBaseline='middle';c.fillStyle='#eef7ff';
          c.fillText(a.name,r.x+17,r.y+11,w-23);
          continue;
        }
      }
      if(a.dim && !active)continue;
      const r=issue?6:active?5:3.6;
      dot(c,head.x,head.y-5,r+1.6,'#151920');
      dot(c,head.x,head.y-5,r,color);
      if(issue){
        c.fillStyle='#1e2025'; c.font='bold 10px '+font; c.textAlign='center';c.textBaseline='middle';c.fillText('!',head.x,head.y-4.75);
      }
    }
  }

  draw(camera:THREE.Camera,staff:Staff,time:number,tourRoom:string) {
    if(!this.floor)return;
    const c=this.context,p=this.props;
    c.clearRect(0,0,this.w,this.h);
    this.areas.length=0;this.wires.length=0;this.labels.length=0;
    this.vp.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
    this.focus=tourRoom;
    this.scale=(camera as THREE.OrthographicCamera).isOrthographicCamera?
      camera.projectionMatrix.elements[5]*this.h*.5:
      camera.projectionMatrix.elements[5]*this.h/(2*Math.max(1,camera.position.y/.7));
    this.showNames=this.scale>27;
    const rooms=this.floor.rooms;
    for(const t of p.teams)this.zone(rooms.get(t.id)!,t);
    const command=rooms.get('command');
    if(command){
      const head=this.projected(command,2.76);
      if(head){
        const size=clamp(this.scale*3.1,28,180);
        const coordinator=p.agents.find(isCoordinator);
        const hit:Hit|null=coordinator?{kind:'agent',id:coordinator.id,label:coordinator.name+' · '+coordinator.status}:roomHit(command,p.teams);
        if(hit)this.areas.push({...center(head,size,size),hit});
      }
    }
    for(const route of this.routes)this.wire(route,time);
    if(p.labels){
      const level=(t:OfficeTeam)=>t.id===this.focus||t.id===p.selectedTeam?9:t.id==='command'?8:t.blocked?7:t.dim?0:t.active?4:2;
      const order=[...p.teams].sort((a,b)=>level(b)-level(a));
      for(const t of order)this.plate(rooms.get(t.id)!,t,staff,0);
      this.plate(rooms.get(INCIDENT)!,undefined,staff,Array.from(staff.seats.values()).filter(seat=>seat.meeting).length);
    }
    this.employee(staff);
    if(this.hovering && this.tip){
      const text=this.hovering.label;
      c.font='600 12px '+font;
      const w=Math.min(this.w-12,c.measureText(text).width+22);
      const r={x:clamp(this.tip.x+15,6,this.w-w-6),y:clamp(this.tip.y+17,6,this.h-34),w,h:28};
      roundBox(c,r,6);
      c.fillStyle='#11141afa';c.fill();
      c.strokeStyle='#646c7b';c.lineWidth=1;c.stroke();
      c.textAlign='left';c.textBaseline='middle';c.fillStyle='#f1f6ff';
      c.fillText(text,r.x+11,r.y+14,w-22);
    }
  }
}

