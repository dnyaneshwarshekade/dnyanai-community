import { criticalColor, linkColors, stepText, type OfficeMapProps } from '@/lib/officeMap';
import { accent, amber, aqua, backdrop, box, diamond, employee, font, foundation, glow, gradient, incident, ink, line, oval, roomArt, shape, statusColor, symbol } from './art';
import { clamp, miniMap, routePoints, type Badge, type Camera, type Floor, type Hit, type Room, type Route } from './geometry';
import type {Walker} from './travel';

type Pen = CanvasRenderingContext2D;
export type Frame = {
  floor:Floor; cam:Camera; cards:Badge[];
  selectedTeam:string; selectedAgent:string; selectedEdge:string;
  hover:Hit|null; expanded:string; connections:boolean; labels:boolean;
  walker?:Walker|null;
};
function sceneTransform(c:Pen,cam:Camera){
  c.translate(cam.x,cam.y);
  c.scale(cam.scale,cam.scale);
  c.lineJoin='round';c.lineCap='round';
}
function contrast(room:Room,frame:Frame) {
  return room.team.dim && frame.selectedTeam!==room.team.id && !room.seats.some(a=>a.id===frame.selectedAgent);
}
function text(c:Pen,s:string,x:number,y:number,maxWidth:number,color:string,size:number,weight=600,align:CanvasTextAlign='left'){
  c.font=font(size,weight);
  c.textAlign=align;
  c.textBaseline='middle';
  c.fillStyle=color;
  let label=s;
  if(c.measureText(label).width>maxWidth) {
    const letters=Array.from(s);
    let lo=0,hi=letters.length;
    while(lo<hi){
      const mid=Math.ceil((lo+hi)/2);
      if(c.measureText(letters.slice(0,mid).join('')+'…').width<=maxWidth) lo=mid;
      else hi=mid-1;
    }
    label=letters.slice(0,lo).join('')+'…';
  }
  c.fillText(label,x,y);
}

// Cache the office at the current device resolution. Live animation only composites this layer.
export function drawStatic(c:Pen,frame:Frame,avatar:CanvasImageSource|null) {
  const {cam,floor}=frame;
  c.save();
  backdrop(c,cam.w,cam.h);
  sceneTransform(c,cam);
  foundation(c,floor,cam.view.turn);
  c.save();c.translate(floor.incident.x,floor.incident.y);
  incident(c);
  if(frame.labels) {
    box(c,-45,23,90,17,5,'#1a1e26f0','#6a717e',.8);
    text(c,'Incident room',0,32,85,'#bfd0df',10,600,'center');
  }
  c.restore();
  for(const room of floor.rooms){
    c.save();
    c.translate(room.x,room.y);
    if(contrast(room,frame))c.globalAlpha=.45;
    roomArt(c,room,frame.selectedTeam===room.team.id);
    if(room.team.id==='command'){
      if(avatar) c.drawImage(avatar,-39,-74,78,78);
      else {
        oval(c,0,-34,30,30,'#ff9c40','#ffd9a4',2);
        text(c,'AI',0,-33,50,'#582d13',22,800,'center');
      }
    }
    c.restore();
  }
  c.restore();
}

function connection(c:Pen,route:Route,frame:Frame,t:number){
  const edge=route.edge,points=routePoints(route,frame.walker);
  const selected=frame.selectedEdge===edge.id||frame.hover?.kind==='edge'&&frame.hover.id===edge.id;
  const color=linkColors[edge.kind]||linkColors.inactive;
  const width=clamp(1/frame.cam.scale,.7,2.2);
  c.save();
  c.globalAlpha=selected||edge.critical&&!edge.dim?1:edge.dim?.13:edge.active?.97:edge.kind==='failure'||edge.kind==='dependency'?.68:.44;
  const path=points.flatMap(p=>[p.x,p.y]);
  if(edge.critical && !edge.dim){c.save();c.globalAlpha=.42;line(c,path,criticalColor,9*width);c.restore()}
  line(c,path,'#101319b0',(selected?6.1:4.2)*width);
  if(edge.kind==='dependency'||edge.inferred||edge.kind==='shared') c.setLineDash(edge.inferred?[2*width,4*width]:[8*width,5*width]);
  line(c,path,color,(selected?3.4:1.85)*width);
  c.setLineDash([]);
  if(edge.active && !edge.dim && edge.kind!=='inactive' && edge.kind!=='shared') {
    const pos=(t*.39%1)*(points.length-1);
    const i=Math.floor(pos),a=points[i],b=points[i+1];
    const x=a.x+(b.x-a.x)*(pos-i),y=a.y+(b.y-a.y)*(pos-i);
    glow(c,x,y,8*width,color+'c0');oval(c,x,y,2.7*width,2.7*width,'#e5ffff',color,width);
  }
  const index=Math.floor(points.length*(edge.to==='command'?.61:.85)),p=points[index],q=points[index+1];
  if(edge.kind!=='shared'&&edge.kind!=='inactive'){
    c.save();
    c.translate(p.x,p.y); c.rotate(Math.atan2(q.y-p.y,q.x-p.x));
    c.scale(width,width);
    shape(c,[-5,-5,6,0,-5,5,-2,0],color,ink,.7);
    c.restore();
  }
  const middle=points[16];
  if((edge.inferred||edge.count>1) && (selected || !edge.dim && edge.active && frame.cam.scale>=.58)){
    c.save();c.translate(middle.x,middle.y);c.scale(width,width);
    const label=[edge.inferred?'~':'',edge.count>1?String(edge.count):''].join('');
    const r=Math.max(8,4+label.length*3.5);
    box(c,-r,-7,r*2,14,6,ink,color,.85);
    text(c,label,0,.5,r*2-2,color,edge.inferred?12:9.5,700,'center');
    c.restore();
  }
  c.restore();
}

function badge(c:Pen,card:Badge,frame:Frame,leaderOnly=false) {
  const {room,x,y,w,h,anchor,title,dense,toggle}=card;
  const {team}=room;
  const selected=team.id===frame.selectedTeam;
  const hover=(frame.hover?.kind==='team'||frame.hover?.kind==='toggle')&&frame.hover.id===team.id;
  const color=team.id==='command'?amber:accent(team.color);
  const cx=x+w/2,cy=y+h/2;
  const open=frame.expanded===team.id;
  const status=team.blocked?'blocked':team.status;
  c.save();
  c.globalAlpha=contrast(room,frame)&&!hover?.65:1;
  const highlight=selected||open?amber:hover?'#d6f7ff':team.id==='command'?amber:color+'90';
  if(leaderOnly&&Math.abs(cy-anchor.y)>h/2+3){
    line(c,[anchor.x,anchor.y,cx,cy],ink,2.4);
    line(c,[anchor.x,anchor.y,cx,cy],highlight,1.15);
    oval(c,anchor.x,anchor.y,2,2,highlight);
  }
  if(leaderOnly){c.restore();return;}
  box(c,x,y+2,w,h,8,'#0b0d1099');
  box(c,x,y,w,h,8,gradient(c,y,h,selected||open?'#3a2b26':hover?'#303642':'#1d212a','#14171d'),highlight,selected||hover||open?1.75:1.05);
  if(dense) {
    symbol(c,x+10,cy,status,4.4);
    text(c,title,x+18,cy+.6,w-toggle-17,'#eef8ff',10,700);
  } else {
    symbol(c,x+13,y+12,status,5.1);
    text(c,title,x+24,y+12.5,w-24-toggle,'#eef8ff',12,700);
    const tally=team.step?stepText(team):
      (team.active?team.active+' active':(room.seats.length+Number(!!room.coordinator))+' seated')+' · '+team.tasks+(team.tasks===1?' task':' tasks');
    text(c,tally,x+9,y+27.5,w-toggle-10,team.blocked?'#ffc371':team.active?'#91ebd9':'#a5b8cd',10.3,500);
  }
  if(team.progress!=null&&Number.isFinite(team.progress)){
    line(c,[x+8,y+h-1.5,x+w-8,y+h-1.5],'#404653',1.6);
    const end=(w-16)*clamp(team.progress/100,0,1);
    if(end>0)line(c,[x+8,y+h-1.5,x+8+end,y+h-1.5],color,2.1);
  }
  const tx=x+w-toggle/2;
  if(!dense)box(c,tx-8,cy-8,16,16,5,open?'#c75a1d':'#2f343e');
  if(dense&&team.active>0&&!open)text(c,String(team.active),tx,cy+.4,17,aqua,10.4,700,'center');
  else {
    line(c,[tx-3.5,cy,tx+3.5,cy],'#e0edf7',1.35);
    if(!open)line(c,[tx,cy-3.5,tx,cy+3.5],'#e0edf7',1.35);
  }
  c.restore();
}

function minimap(c:Pen,frame:Frame) {
  const {floor,cam}=frame;
  const mini=miniMap(floor,cam);
  const {x,y,w,h}=mini.box;
  c.save();
  box(c,x,y,w,h,9,'#14171eed','#474e5c',1);
  c.clip();
  const origin=mini.map({x:0,y:0});
  c.translate(origin.x,origin.y);
  c.scale(mini.scale,mini.scale);
  diamond(c,0,0,516,'#2b313e');
  diamond(c,floor.incident.x,floor.incident.y,96,'#4a515f');
  for(const room of floor.rooms){
    const team=room.team;
    const isCommand=team.id==='command';
    const color=team.id===frame.selectedTeam||isCommand?amber:team.dim?'#313743':team.active||team.blocked?statusColor[team.blocked?'blocked':team.status]:'#58606f';
    diamond(c,room.x,room.y,isCommand?217:102,color);
  }
  c.restore();
  const v=mini.viewport;
  c.save();
  box(c,x+2,y+2,w-4,h-4,7,null);
  c.clip();
  box(c,v.x,v.y,v.w,v.h,1,'#e4f3ff11','#ceebf9',1);
  c.restore();
}

export function drawOverlay(c:Pen,frame:Frame,t:number) {
  const {cam,floor,selectedAgent}=frame;
  c.save();
  sceneTransform(c,cam);
  if(frame.connections) {
    c.save();
    // Keep the command avatar legible even when many arcs cross its desk.
    if(floor.byId.has('command')){
      c.beginPath(); c.rect(-10000,-10000,20000,20000);
      c.ellipse(0,-30,41,44,0,0,Math.PI*2);c.clip('evenodd');
    }
    let highlighted:Route|undefined;
    for(const route of floor.routes){
      if(route.edge.id===(frame.hover?.kind==='edge'?frame.hover.id:frame.selectedEdge))highlighted=route;
      else connection(c,route,frame,t);
    }
    if(highlighted)connection(c,highlighted,frame,t);
    c.restore();
  }
  for(const room of floor.rooms) {
    c.save();
    c.translate(room.x,room.y);
    const color=accent(room.team.color);
    const hover=frame.hover?.kind==='team'&&frame.hover.id===room.team.id;
    if(hover||frame.selectedTeam===room.team.id) diamond(c,0,0,room.team.id==='command'?219:109,null,hover?'#dcf8ff':amber,2.35);
    if(room.coordinator){
      const a=room.coordinator;
      if(selectedAgent===a.id || frame.hover?.kind==='agent' && frame.hover.id===a.id)oval(c,0,-33,42,43,null,amber,1.8);
      symbol(c,31,-13,a.status,6);
    }
    for(let i=room.seats.length-1;i>=0;i--){
      const person=room.seats[i],desk=room.desks[i];
      if(person.id===frame.walker?.person.id)continue;
      const picked=selectedAgent===person.id||frame.hover?.kind==='agent'&&frame.hover.id===person.id;
      c.globalAlpha=person.dim&&!picked?.42:1;
      employee(c,person,desk,color,picked,t);
      if(frame.labels && cam.scale>1.3 && !room.team.dim){
        const width=room.team.id==='command'?73:61;
        box(c,desk.x-width/2,desk.y+6,width,14,4,'#14171deb',picked?amber:'#5c6472',.6);
        text(c,person.name,desk.x,desk.y+13.3,width-8,'#ecf5fc',8,600,'center');
      }
    }
    c.restore();
  }
  if(frame.walker){
    const {person,desk,color,stride}=frame.walker;
    const picked=selectedAgent===person.id||frame.hover?.kind==='agent'&&frame.hover.id===person.id;
    employee(c,person,desk,accent(color),picked,t,stride);
  }
  c.restore();
  c.save();
  c.lineCap='round';c.lineJoin='round';
  for(const card of frame.cards)badge(c,card,frame,true);
  for(const card of frame.cards)badge(c,card,frame);
  minimap(c,frame);
  c.restore();
}

export function needsMotion(props:OfficeMapProps) {
  return !props.paused&&!props.replay&&(props.agents.some(a=>!a.dim&&a.status==='running') ||
    props.connections&&props.edges.some(e=>e.active&&!e.dim&&e.kind!=='inactive'&&e.kind!=='shared'));
}

