import type { OfficeAgent, OfficeStatus } from '@/lib/officeMap';
import type { Desk, Floor, Room } from './geometry';
import { project } from './geometry';

type Pen = CanvasRenderingContext2D;
type Paint = string | CanvasGradient;
const slope=68/128;
export const amber='#ff923f';
export const aqua='#68e3dd';
export const ink='#13161c';
export const statusColor:Record<OfficeStatus,string> = {
  running:'#56edd2',completed:'#72eda6',waiting:'#f8bf59',blocked:'#ffb136',
  failed:'#ff697d',queued:'#83bcff',cancelled:'#98a9bf',idle:'#9097a4',unknown:'#9097a4',
};
export const accent = (s:string)=>/^#[0-9a-f]{6}$/i.test(s)?s:'#74cede';
export const font = (size:number,weight=600)=>weight+' '+size+'px "Open Sans",system-ui,sans-serif';

export function shape(c:Pen,points:number[],fill:Paint|null,stroke?:Paint,width=1,close=true){
  c.beginPath();
  c.moveTo(points[0],points[1]);
  for(let i=2;i<points.length;i+=2)c.lineTo(points[i],points[i+1]);
  if(close)c.closePath();
  if(fill){c.fillStyle=fill;c.fill();}
  if(stroke){c.strokeStyle=stroke;c.lineWidth=width;c.stroke();}
}
export const line=(c:Pen,pts:number[],color:Paint,w=1)=>shape(c,pts,null,color,w,false);

export function box(c:Pen,x:number,y:number,w:number,h:number,r:number,fill:Paint|null,stroke?:Paint,width=1) {
  c.beginPath();
  r=Math.min(r,w/2,h/2);
  c.moveTo(x+r,y); c.arcTo(x+w,y,x+w,y+h,r); c.arcTo(x+w,y+h,x,y+h,r);
  c.arcTo(x,y+h,x,y,r);c.arcTo(x,y,x+w,y,r);c.closePath();
  if(fill){c.fillStyle=fill;c.fill();}
  if(stroke){c.strokeStyle=stroke;c.lineWidth=width;c.stroke();}
}
export function oval(c:Pen,x:number,y:number,rx:number,ry:number,fill:Paint|null,stroke?:Paint,width=1) {
  c.beginPath(); c.ellipse(x,y,rx,ry,0,0,Math.PI*2);
  if(fill){c.fillStyle=fill;c.fill();}
  if(stroke){c.strokeStyle=stroke;c.lineWidth=width;c.stroke();}
}
export function gradient(c:Pen,y:number,dy:number,from:string,to:string) {
  const g=c.createLinearGradient(0,y,0,y+dy);g.addColorStop(0,from);g.addColorStop(1,to);return g;
}
export function glow(c:Pen,x:number,y:number,r:number,color:string) {
  const g=c.createRadialGradient(x,y,0,x,y,r);
  g.addColorStop(0,color);g.addColorStop(1,color.slice(0,7)+'00');
  c.fillStyle=g; c.fillRect(x-r,y-r,r*2,r*2);
}

export function diamond(c:Pen,x:number,y:number,r:number,fill:Paint|null,stroke?:Paint,width=1) {
  const h=r*slope;
  shape(c,[x-r,y,x,y-h,x+r,y,x,y+h],fill,stroke,width);
}

// A box is centred on its bottom face. The two floor axes share the plan's projection.
function block(c:Pen,x:number,y:number,a:number,b:number,h:number,top:Paint,left:Paint,right:Paint,border?:string) {
  const u=(a+b)/2,v=(a-b)/2;
  const l=x-u,r=x+u,f=x+v,back=x-v;
  const ly=y-v*slope,ry=y+v*slope,fy=y+u*slope,by=y-u*slope;
  if(h>0){
    shape(c,[l,ly,l,ly-h,f,fy-h,f,fy],left);
    shape(c,[f,fy,f,fy-h,r,ry-h,r,ry],right);
  }
  shape(c,[l,ly-h,back,by-h,r,ry-h,f,fy-h],top,border,.7);
}

export function backdrop(c:Pen,w:number,h:number) {
  c.fillStyle=gradient(c,0,h,'#12151a','#0d0f13');
  c.fillRect(0,0,w,h);
  glow(c,w*.5,h*.47,Math.max(w,h)*.57,'#353d4e80');
  c.fillStyle='#76a9c82b';
  for(let y=8;y<h;y+=20)for(let x=8;x<w;x+=20)c.fillRect(x,y,1,1);
  for(let x=28;x<w;x+=160)for(let y=28;y<h;y+=160){
    line(c,[x-3,y,x+3,y],'#82abc525',.8);
    line(c,[x,y-3,x,y+3],'#82abc525',.8);
  }
}

export function foundation(c:Pen,floor:Floor,turn:number) {
  // Additional rows are tiled independently. Filtering never reflows the original floor.
  const extension=floor.rooms.filter(r=>r.team.z>3);
  for(const room of extension) block(c,room.x,room.y+12,128,128,12,'#323843','#1c2028','#161920','#505662');
  const r=516, h=r*slope;
  c.save();
  c.shadowColor='#000c';c.shadowBlur=30;c.shadowOffsetY=14;
  diamond(c,0,14,r,'#0b0d10');
  c.restore();
  block(c,0,14,r,r,14,gradient(c,-h,2*h,'#292f3a','#313742'),'#1c2029','#181c24','#5b616e');
  line(c,[-r,5,0,h+5,r,5],'#535b6b',1.3);
  line(c,[-r,10,0,h+10,r,10],'#2b3241',1);
  for(let i=1;i<32;i++){
    const n=i*16;
    line(c,[-512+n,slope*n,n,-slope*(512-n)],'#656d7c52',.78);
    line(c,[512-n,slope*n,-n,-slope*(512-n)],'#656d7c52',.78);
  }
  diamond(c,0,0,252,null,'#71798975',1);
  diamond(c,0,0,261,null,'#1b1f28',1);
  for(const sign of [-1,1]){
    for(let i=0;i<8;i++){
      const x=28+i*64;
      line(c,[sign*x,h+6-x*slope,sign*(x+13),h+6-(x+13)*slope],'#78dadd',1.7);
    }
    for(let n=1;n<4;n++){
      const p=project(n-.5,-.5,turn),q=project(n-.5,3.5,turn);
      const a=sign>0?p.x:-p.x,b=sign>0?q.x:-q.x;
      c.save();c.setLineDash([1.5,9]);line(c,[a,p.y,b,q.y],'#84b2c9',1);c.restore();
    }
  }
}

function partitions(c:Pen,r:number,h:number,color:string) {
  for(const side of [-1,1]) {
    c.save();
    c.scale(side,1);
    c.transform(1,slope,0,1,0,-r*slope);
    const glass=gradient(c,-h,h,'#91e6ff4f','#73819e2c');
    box(c,0,-h,r,h,1,glass,'#8cc5e482',.7);
    box(c,0,-2.6,r,3,0,'#474e5b');
    line(c,[0,-h,r,-h],'#acdeeb',1.35);
    line(c,[3,-h+2,r-3,-h+2],color+'a3',1);
    for(let i=0;i<=3;i++){
      const x=r*i/3;
      line(c,[x,-h,x,0],'#acdded8a',1.3);
      if(i<3){
        shape(c,[x+5,-h+2,x+10,-h+2,x+20,-4,x+15,-4],'#c3efff18');
      }
    }
    box(c,r-2,-h,2.6,h,1,'#8ab8cf');
    c.restore();
  }
}

function plant(c:Pen,x:number,y:number,size:number) {
  c.save();c.translate(x,y);c.scale(size,size);
  oval(c,1,1,9,3.5,'#10121790');
  shape(c,[-6,-9,6,-9,4,0,-4,0], '#9caaae');
  shape(c,[-6,-9,0,-9,0,0,-4,0], '#e3ded3');
  oval(c,0,-9,6,2.9,'#f1e7d6');oval(c,0,-9,4.7,2,'#395449');
  for(const [angle,length,col] of [[-.92,12,'#278c74'],[.82,12,'#58ba88'],[-.37,17,'#5bc79e'],[.35,15,'#38a47c'],[.05,11,'#9cd593']] as const) {
    c.save();c.translate(0,-9); c.rotate(angle);
    c.beginPath();c.moveTo(0,0);c.quadraticCurveTo(-6,-length*.5,0,-length);c.quadraticCurveTo(5,-length*.42,0,0);c.fillStyle=col;c.fill();
    c.restore();
  }
  c.restore();
}

function storage(c:Pen,type:string,color:string) {
  if(['network','database','devops','cloud'].includes(type)) {
    block(c,0,-21,14,14,30,'#8b92a0','#3d434f','#1e232e','#9bbacb');
    for(let n=0;n<5;n++){
      const y=-43+5*n;
      line(c,[-11,y,-2,y+5],'#181c24',2.4);
      line(c,[2,y+5,12,y],'#505662',1.6);
      oval(c,-9,y+1,1,1,n%2?color:'#94c5db');
    }
  } else if(['research','documentation','analyst','management'].includes(type)){
    block(c,0,-22,20,9,20,'#9baabb','#5f6570','#333944','#b3c2c9');
    c.save(); c.transform(1,slope,0,1,-14,-40);
    for(const y of [0,9]){
      box(c,1,y,17,8,0,'#31363f');
      for(let i=0;i<5;i++) box(c,2+i*3,y+1,2.6,6,0,[color,'#9abbc6','#7c8493','#f0cca0','#808692'][i]);
    }
    c.restore();
  } else {
    plant(c,0,-24,1.15);
  }
}

// Geometric markings on the rear display identify a room. They are decorative, without live values.
function emblem(c:Pen,id:string,color:string) {
  const stroke=(pts:number[])=>line(c,pts,color,1.6);
  switch(id) {
    case 'development': stroke([-4,-5,-9,0,-4,5]);stroke([4,-5,9,0,4,5]);stroke([1,-6,-1,6]);break;
    case 'security': shape(c,[-6,-4,0,-7,6,-4,5,3,0,7,-5,3],null,color,1.45); stroke([-2,0,0,2,3,-2]);break;
    case 'cloud':
      c.beginPath(); c.moveTo(-5,4); c.bezierCurveTo(-11,3,-9,-3,-5,-3); c.bezierCurveTo(-3,-10,4,-8,5,-3);c.bezierCurveTo(11,-3,10,4,5,4);c.closePath();c.strokeStyle=color;c.lineWidth=1.5;c.stroke(); break;
    case 'database':
      for(let i=-4;i<=4;i+=4) oval(c,0,i,6,2.6,'#242a35',color,1.2);
      break;
    case 'qa':box(c,-7,-6,13,12,2,null,color,1.4);stroke([-3,0,-1,3,3,-3]);break;
    case 'research':oval(c,-1,-1,5,5,null,color,1.6);stroke([3,3,7,7]);break;
    case 'documentation':box(c,-5,-7,10,14,1,null,color,1.4);for(let i=-3;i<=3;i+=3)stroke([-2.5,i,2.5,i]);break;
    case 'network': case 'management':
      stroke([0,-4,0,0,-6,0,-6,4]);stroke([0,0,6,0,6,4]);
      for(const [x,y] of [[0,-5],[-6,5],[6,5]])box(c,x-2,y-2,4,4,1,color);
      break;
    case 'devops':
      c.beginPath();c.moveTo(0,0);c.bezierCurveTo(-11,-15,-11,15,0,0);c.bezierCurveTo(11,15,11,-15,0,0);
      c.strokeStyle=color;c.lineWidth=1.7;c.stroke();break;
    default: stroke([-6,4,-6,1]);stroke([-1,4,-1,-6]);stroke([4,4,4,-2]);
  }
}

function sign(c:Pen,id:string,color:string,x:number,y:number) {
  c.save();
  c.transform(1,-slope,0,1,x,y);
  box(c,-16,-10,32,21,2.4,'#15181f','#848da0',1.1);
  box(c,-14,-8,28,17,1,'#1f242f');
  emblem(c,id,color);
  c.restore();
}

function platform(c:Pen,r:number,color:string,selected:boolean) {
  const h=r*slope;
  diamond(c,0,6,r+5,'#0f111655');
  block(c,0,5,r,r,5,gradient(c,-h,h*2,'#414753','#3c414b'),'#212630','#181c23',selected?amber:'#606673');
  diamond(c,0,0,r-4,color+'0c',color+'56',.7);
  const mark=selected?amber:color;
  for (const side of [1,-1]) {
    line(c,[side*13,h-3,side*36,h-3-23*slope],mark,2);
    line(c,[side*(r-7),3,side*(r-17),8.3],mark+'a7',1.5);
  }
}

function chair(c:Pen,x:number,y:number) {
  oval(c,x,y+1,12,5,'#1012177a');
  line(c,[x-6,y+1,x+6,y-2],'#1b1f28',2);
  line(c,[x+6,y+1,x-6,y-2],'#1b1f28',2);
  box(c,x-1.5,y-9,3,9,1,'#161920');
  oval(c,x,y-8,9,4.8,'#181c24','#5d6471',1.2);
  box(c,x-11,y-24,9,17,4,'#232831','#5d636f',1.1);
  box(c,x-9,y-22,5,10,2,'#404651');
}

function workstation(c:Pen,desk:Desk,color:string,lit:boolean,dual:boolean) {
  c.save(); c.translate(desk.x,desk.y);c.scale(desk.direction,1);
  const x=19,y=-3;
  oval(c,x,y+1,32,14,'#181c245e');
  block(c,x+9,y-5,11,15,13,'#6f747e','#525863','#353a45');
  block(c,x-12,y+6,14,3,13,'#93afbc','#5f6571','#3c424e');
  block(c,x,y-12,22,39,3,'#9bb7c5','#717782','#505764','#c2d7df');
  block(c,x+1,y-15,16,31,.4,'#6a707c','#424956','#404550');
  block(c,x-4,y-15.6,8,16,1.1,'#343944','#272d38','#1a1f28');
  line(c,[x-9,y-14,x+2,y-20],'#959aa4',.9);
  if(lit)glow(c,x+4,y-21,22,color+'3d');
  const monitor=(dx:number,dy:number,w:number)=>{
    const mx=x+dx,my=y-17+dy;
    block(c,mx,my,6,8,1.3,'#222833','#2c313b','#161a22');
    box(c,mx-1.25,my-9,2.5,8,.7,'#333843');
    c.save(); c.transform(1,-.36,0,1,mx,my-12);
    box(c,-w/2,-7.5,w,15,1.5,'#14171d','#8c929d',1);
    box(c,-w/2+1.4,-6,w-2.8,11.5,.8,lit?'#262c39':'#1f242e');
    if(lit){
      for(let i=0;i<3;i++)box(c,-w/2+3,-4.4+2.8*i,(w-6)*([.89,.56,.75][i]),1.3,.55,i===1?'#e7f6ff':color);
    }else line(c,[-w*.27,3,w*.27,-3],'#373e4b',1.2);
    c.restore();
  };
  if(dual){monitor(-1,3,14); monitor(13,-4,14);} else monitor(6,-1,21);
  if(!dual){
    oval(c,x+2,y-10.8,2.7,1.3,'#d3e3e5');
    box(c,x-.5,y-14,5,3.2,.6,'#cedce2');oval(c,x+2,y-14,2.5,1.3,'#fafdfd');
    oval(c,x+2,y-14,1.7,.7,'#694e41');
  }
  chair(c,0,0);
  c.restore();
}

export function incident(c:Pen){
  c.save();
  platform(c,108,'#828ca0',false);
  partitions(c,101,20,'#77b7ce');
  plant(c,62,-9,.82);
  sign(c,'network','#90c0d2',-42,-43);
  for(let i=0;i<6;i++){
    const a=i*Math.PI/3;
    const x=43*Math.cos(a),y=22*Math.sin(a);
    c.save(); c.translate(x,y); c.scale(-Math.sign(x),1); chair(c,0,0); c.restore();
  }
  oval(c,0,1,40,20,'#1d222c96');
  oval(c,0,-7,19,10,'#2a2f3b');
  oval(c,0,-10,38,19,'#535a67');
  oval(c,0,-13,38,19,'#91a8b7','#b1ccd5',1.2);
  oval(c,0,-13,30,14,'#8c929f');
  oval(c,0,-13,10,5,'#303744','#d2e2e9',1);
  oval(c,0,-13,5,2.5,'#848fa5');
  c.restore();
}

export function roomArt(c:Pen,room:Room,selected:boolean) {
  const {team}=room;
  const color=accent(team.color);
  if(team.id==='command'){
    platform(c,218,amber,selected);
    partitions(c,207,22,amber);
    for(const side of [-1,1]){
      plant(c,side*156,1,1.23);
      c.save(); c.translate(side*74,-81); c.transform(1,side*slope,0,1,0,0);
      box(c,-31,-12,62,24,3,'#1f242d','#7c8596',1.3);
      for(let i=0;i<3;i++) {
        box(c,-27+i*18,-8,16,16,1,'#2f3542');
        c.save();c.translate(-19+i*18,0);c.scale(.7,.7);emblem(c, ['network','development','cloud'][i], i===1?amber:'#94d1e3');c.restore();
      }
      c.restore();
    }
    for(let i=room.desks.length-1;i>=0;i--) workstation(c,room.desks[i],amber,!!room.seats[i],true);
    // Positioned below the live sprite layer to preserve a clear line of sight to the avatar.
    glow(c,0,-12,80,'#ff944341');
    oval(c,0,5,66,33,'#14181f');
    oval(c,0,1,66,33,'#333841',amber,1.8);
    oval(c,0,-4,60,30,'#21252d','#676c77',1.2);
    oval(c,0,-5,50,25,'#2e3239','#ffab674d',1.4);
    oval(c,0,-9,42,20,'#1d222c','#ffb374',1.2);
    oval(c,0,-9,30,14,'#f9853138');
    return;
  }
  platform(c,108,color,selected);
  partitions(c,100,23,color);
  storage(c,team.id,color);
  sign(c,team.id,color,-46,-43);
  if(!['qa','security','development'].includes(team.id))plant(c,68,-8,.78);
  else {
    block(c,63,-7,14,10,15,'#808693','#5a606c','#323743');
    for(let i=0;i<2;i++)line(c,[54,-19+i*6,62,-15+i*6],'#2e3441',1.4);
  }
  const dual=['development','network','devops','database','security','qa'].includes(team.id);
  room.desks.forEach((desk,i)=>workstation(c,desk,color,!!room.seats[i],dual));
}

export function symbol(c:Pen,x:number,y:number,status:OfficeStatus,r:number) {
  const color=statusColor[status]||statusColor.unknown;
  oval(c,x,y,r+1.25,r+1.25,ink);
  oval(c,x,y,r,r,color);
  const w=Math.max(.9,r*.34);
  c.save(); c.translate(x,y);
  if(status==='failed'){
    line(c,[-r*.4,-r*.4,r*.4,r*.4],ink,w);
    line(c,[r*.4,-r*.4,-r*.4,r*.4],ink,w);
  } else if(status==='completed')line(c,[-r*.5,0,-r*.12,r*.36,r*.5,-r*.31],ink,w);
  else if(status==='blocked'){
    line(c,[0,-r*.55,0,0],ink,w);
    oval(c,0,r*.45,w/2,w/2,ink);
  } else if(status==='waiting'||status==='queued'){
    line(c,[-r*.4,0,0,0,0,-r*.55],ink,w);
  } else if(status==='idle'||status==='unknown') oval(c,0,0,r*.45,r*.45,ink);
  else if(status==='cancelled')line(c,[-r*.4,0,r*.4,0],ink,w);
  c.restore();
}

function seed(id:string){
  let value=2166136261;
  for(let i=0;i<id.length;i++)value=Math.imul(value^id.charCodeAt(i),16777619);
  return value>>>0;
}

// Original articulated employee sprites. The source activity selects a pose, never the reverse.
export function employee(c:Pen,a:OfficeAgent,desk:Desk,color:string,selected:boolean,t:number,stride?:number){
  const n=seed(a.id),activity=a.activity;
  const walking=stride!=null;
  const swing=walking?Math.sin(stride):0;
  const skin=['#b77757','#f0b985','#d9956e','#85513e','#f9c89c'][n%5];
  const hair=['#331e1e','#322d39','#6c4330','#1d1f24','#31222d'][Math.floor(n/5)%5];
  const active=a.status==='running';
  const phase=t+n%16;
  const read=!walking&&(activity==='researching'||activity==='documenting'||activity==='testing');
  const signal=activity==='delegating'||activity==='collaborating';
  const review=['thinking','investigating','deploying','waiting'].includes(activity);
  const bob=walking?-Math.abs(swing)*1.35:active?Math.sin(phase*2.4)*.52:0;
  const wave=active?Math.sin(phase*(review?2:8)):0;
  c.save();
  c.translate(desk.x,desk.y);
  c.scale(desk.direction,1);
  if(selected)oval(c,0,-1,15,7,null,'#ffac5a',2);
  // Feet, torso, the far arm, then head and near arm.
  if(walking){
    oval(c,0,0,10,4,'#10121790');
    for(const side of [-1,1]){
      const foot=swing*side*6;
      const lift=Math.max(0,Math.cos(stride)*side)*3.2;
      line(c,[side,-12,2+foot*.36,-7-lift*.5,foot,-2-lift],side===1?'#303642':'#1d222c',4.2);
      line(c,[foot-1,-1-lift,foot+2.5,-1-lift],'#b6c9d6',2.4);
    }
    c.translate(0,-3+bob);
    line(c,[3,-19,4+swing*3,-13,5+swing*6,-9],color,4.1);
    oval(c,5+swing*6,-9,2.4,2.2,skin);
  }else{
    line(c,[0,-9,7,-7,8,-2],'#1d222c',5);line(c,[6,-2,11,-1],'#b6c9d6',2.4);
    line(c,[3,-19,9,-14,13,-16],color,4.1);
    oval(c,13,-16-wave,2.4,2.2,skin);
  }
  box(c,-7,-22,14,15,4,'#1c212b');
  box(c,-6.3,-22,13,14,4,color);
  shape(c,[-6,-19,0,-17,1,-9,-5,-9],'#181c254b');
  line(c,[0,-21,3,-18,5,-21],'#d5e8ec',1.3);
  const lean = walking?.75:active && (read||activity==='coding')?1.35:0;
  c.save(); c.translate(lean,-26+(walking?0:bob)); c.rotate(walking?.03*swing:active?(review?-.09:read?.12:.03)+wave*.035:0);
  if(n%3===0)box(c,-8.8,-4,13,15,4,hair);
  oval(c,-.8,-1,8.8,8.5,hair);
  box(c,-6.7,-6.8,14.9,14.7,5.8,skin);
  oval(c,-6.6,1.3,2.2,2.6,skin);
  box(c,-8,-8,14,5,2.4,hair);
  if(n%3===2)oval(c,-4.2,-6,5.9,4,hair);
  else if(n%3===0)oval(c,-5.8,-8,4.1,3.7,hair);
  shape(c,[-8,-6,-7,2,-4,0,-1,-4,4,-5,7,-3,5,-8],hair);
  for(const x of [1.4,6.3])oval(c,x,1.1,.94,1.16,'#22252c');
  if(n%4===0) {
    box(c,-.6,-.65,4.4,3.5,1,null,'#262c38',.85);
    box(c,4.5,-.65,3.5,3.5,1,null,'#262c38',.85);
    line(c,[3.7,.4,4.5,.4],'#262c38',.85);
  }
  line(c,[3.6,4.5,5.4,4.3],'#72433d',.75);
  if(signal||n%4===1){
    box(c,-8.7,-2.4,4.6,7,2,'#282e3a','#83afcc',.7);
    line(c,[-6,3,-2,6,1,6],'#383d48',1.15);
  }
  c.restore();
  if(read) {
    c.save();c.translate(11,-17+wave*.4);c.rotate(.25);
    box(c,-4,-6,8,11,.8,'#d6edf2','#525863',.7);
    line(c,[-2,-3,2,-3],'#54627f',1);line(c,[-2,0,1,0],'#8f98a9',1);
    c.restore();
  }
  const hx=walking?-3-swing*7:signal?3:review?5:read?9:10;
  const hy=walking?-8-Math.abs(swing):signal?-25+wave:review?-21+wave*.3:read?-13:-14+wave*1.5;
  const elbow=walking?-4-swing*4:-1;
  line(c,[-4,-17,elbow,-12,hx,hy],'#242a35',5);
  line(c,[-4,-17,elbow,-12,hx,hy],color,3.7);
  oval(c,hx,hy,2.55,2.5,skin);
  symbol(c,-9,-35,a.status,4.9);
  c.restore();
}
