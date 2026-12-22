import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { OfficeMapProps, OfficeStatus, OfficeTeam } from '../../../lib/officeMap';
import { D, W, type Floor, type Room, type Seat, INCIDENT } from './floor';
import type { Staff } from './staff';

export const BRAND = '#ff8533';
export const statusColors:Record<OfficeStatus,string> = {
  queued:'#b6bde4', running:'#60e3ba', waiting:'#f1ce79', blocked:'#ffb13c',
  failed:'#ff566f', completed:'#45d99c', cancelled:'#9cabbc', idle:'#9cabbc', unknown:'#9cabbc',
};
const dark = '#1c2028', steel = '#737a88', trim = '#8aa8be', ivory = '#becdda';
const TAU = Math.PI*2;
type Volume = 'box'|'round'|'ball'|'cylinder'|'drum'|'led'|'lamp'|'glass'|'shadow'|'glow'|'detail';
type Color = THREE.ColorRepresentation;
type Tile = { matrix:THREE.Matrix4; color:THREE.Color; room:string; seat?:string; distant:boolean };
type Drawing = { mesh:THREE.InstancedMesh; tiles:Tile[]; led:boolean; overviewCount:number };
const levels=new WeakMap<THREE.Mesh,{far:THREE.BufferGeometry;near:THREE.BufferGeometry}>();
type Board = {
  mesh:THREE.Mesh;
  key:string;
  id:string;
  tex:THREE.CanvasTexture;
  context:CanvasRenderingContext2D;
};

export function texture(w:number,h:number) {
  const canvas = document.createElement('canvas');
  canvas.width=w; canvas.height=h;
  const context=canvas.getContext('2d');
  if (!context) throw Error('A canvas context is required for office labels');
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return {context,tex};
}
function contact() {
  const {context:c,tex} = texture(64,64);
  const grad = c.createRadialGradient(32,32,0,32,32,32);
  grad.addColorStop(0,'#ffffff');
  grad.addColorStop(.41,'#ffffffa0');
  grad.addColorStop(.77,'#ffffff30');
  grad.addColorStop(1,'#ffffff00');
  c.fillStyle=grad;
  c.fillRect(0,0,64,64);
  return tex;
}

function geometry(type:Volume) {
  if (type==='ball') return new THREE.SphereGeometry(.5,7,5);
  if (type==='round') return new RoundedBoxGeometry(1,1,1,1,.10);
  if (type==='drum'||type==='cylinder'||type==='lamp') return new THREE.CylinderGeometry(.5,.5,1,type==='cylinder'?8:48);
  if (type==='shadow'||type==='glow') return new THREE.PlaneGeometry().rotateX(-Math.PI/2);
  return new THREE.BoxGeometry();
}
function farGeometry(type:Volume):THREE.BufferGeometry|null {
  if(type==='round')return new THREE.BoxGeometry();
  if(type==='ball')return new THREE.SphereGeometry(.5,4,3);
  if(type==='cylinder')return new THREE.CylinderGeometry(.5,.5,1,5);
  if(type==='lamp'||type==='drum')return new THREE.CylinderGeometry(.5,.5,1,24);
  return null;
}
function material(type:Volume,soft:THREE.Texture) {
  if (type==='led'||type==='lamp'||type==='detail') return new THREE.MeshBasicMaterial();
  if (type==='glass') return new THREE.MeshBasicMaterial({transparent:true,opacity:.155,depthWrite:false});
  if (type==='shadow'||type==='glow') return new THREE.MeshBasicMaterial({
    map:soft,transparent:true,depthWrite:false,opacity:type==='shadow'?.86:.38,
    blending:type==='shadow'?THREE.NormalBlending:THREE.AdditiveBlending,
  });
  return new THREE.MeshLambertMaterial();
}

/** Static shapes are batched by geometry and surface finish, across the whole
 * building. Selection and live events update colours and displays in place. */
export class Furniture {
  readonly group = new THREE.Group();
  private room = '';
  private pending = new Map<Volume,Tile[]>();
  private batches:Drawing[] = [];
  private boards:Board[] = [];
  private key = '';
  private close = true;
  version=0;
  private light = contact();
  private temp = new THREE.Object3D();

  constructor(readonly floor:Floor, teams:OfficeTeam[]) {
    const {bounds:b} = floor;
    const add = this.add;
    add('round','#13161d',b.x,-.73,b.z,b.w+.85,.86,b.d+.85);
    add('box','#424854',b.x,-.33,b.z,b.w+.38,.075,b.d+.38);
    add('box','#292e39',b.x,-.19,b.z,b.w+.24,.26,b.d+.24);
    add('box','#3c424d',b.x,-.053,b.z,b.w,.086,b.d);
    for (const side of [-1,1]) {
      add('led','#828a9a',b.x+side*(b.w/2-.1),.003,b.z,.052,.02,b.d-.32);
      add('led','#828a9a',b.x,.003,b.z+side*(b.d/2-.1),b.w-.32,.02,.052);
    }
    // Recessed guide lights mark corridors. They have no operational meaning.
    for (let x=-b.w/2+.56;x<b.w/2;x+=W/2)
      for (let z=-D;z<=b.z+b.d/2-D/2;z+=D)
        if (Math.abs(x)>8.5 || Math.abs(z)>4) add('detail','#878e9c',x,.006,z,.49,.014,.06);
    for (const zone of floor.rooms.values()) {
      this.room=zone.id;
      const team=teams.find(t=>t.id===zone.id);
      const tint=team?.color || '#80b7dd';
      if (zone.id==='command') this.command(zone);
      else this.pod(zone,tint);
      for (const f of zone.glass) {
        const long = f.w>f.d;
        const height = long?1.94:1.23;
        add('box',steel,f.x,.11,f.z,f.w+.045,.21,f.d+.045);
        add('glass','#9bd7f9',f.x,height/2+.1,f.z,f.w,height-.15,f.d);
        add('box',trim,f.x,height,f.z,f.w+.019,.054,f.d+.019);
        add('led',tint,f.x,height-.098,f.z,f.w+.02,.026,f.d+.02);
        for (const side of [-.49,.49])
          add('box',steel,f.x+side*(long?f.w:0),height/2,f.z+side*(long?0:f.d),.106,height,.106);
      }
      for (const cab of zone.cabinets) this.server(cab.x,cab.z);
      for (const pos of zone.plants) this.plant(pos.x,pos.z);
      for (const s of zone.seats) this.station(s,tint);
    }
    for (const [type,tiles] of this.pending) {
      // Keep overview instances in a prefix so a quality switch changes draw
      // ranges only. No geometry allocation or instance-buffer rebuild on zoom.
      tiles.sort((a,b)=>Number(b.distant)-Number(a.distant));
      const mesh = new THREE.InstancedMesh(geometry(type),material(type,this.light),tiles.length);
      const far=farGeometry(type);
      if(far) levels.set(mesh,{near:mesh.geometry,far});
      mesh.name='Office '+type;
      for (let i=0;i<tiles.length;i++) {
        mesh.setMatrixAt(i,tiles[i].matrix);
        mesh.setColorAt(i,tiles[i].color);
      }
      mesh.computeBoundingSphere();
      if (type==='shadow') mesh.renderOrder=1;
      if (type==='glow') mesh.renderOrder=2;
      this.group.add(mesh);
      this.batches.push({mesh,tiles,led:type==='led',overviewCount:tiles.filter(t=>t.distant).length});
    }
    this.pending.clear();
  }

  private add = (type:Volume,color:Color,x:number,y:number,z:number,w:number,h:number,d:number,yaw=0,roll=0,seat?:string) => {
    const t = this.temp;
    t.position.set(x,y,z);
    t.rotation.set(0,yaw,roll,'YXZ');
    t.scale.set(w,h,d);
    t.updateMatrix();
    if (!this.pending.has(type)) this.pending.set(type,[]);
    const distant=type!=='detail' && (w*h+w*d+h*d>=.106 || type==='led' && !!seat || type==='shadow' || type==='glow');
    this.pending.get(type)!.push({matrix:t.matrix.clone(),color:new THREE.Color(color),room:this.room,seat,distant});
  };

  private board(room:string,x:number,y:number,z:number,w:number,h:number) {
    const {tex,context}=texture(640,160);
    tex.anisotropy=2;
    const board=new THREE.Mesh(new THREE.PlaneGeometry(w,h),new THREE.MeshBasicMaterial({map:tex}));
    board.position.set(x,y,z);
    this.group.add(board);
    this.boards.push({key:'',id:room,tex,context,mesh:board});
    this.add('round',dark,x,y,z-.087,w+.18,h+.18,.16);
    this.add('shadow','#07080b',x,.054,z+.22,w*1.25,.1,.9);
  }

  private pod(zone:Room,tint:string) {
    const {x,z,id}=zone, add=this.add;
    const meeting = id===INCIDENT;
    const hue = new THREE.Color(tint);
    add('box','#1e232d',x,.002,z,8.57,.055,6.46);
    add('box',hue.clone().lerp(new THREE.Color('#434a57'),.89),x,.027,z,8.37,.035,6.18);
    add('glow',tint,x,.052,z,8.55,.1,5.83);
    for (const side of [-1,1]) {
      add('led',tint,x+side*4.14,.05,z,.048,.027,6.2);
      add('led',tint,x,.05,z+side*3.05,8.27,.027,.054);
    }
    for (let i=-3;i<=3;i++) add('detail','#4b515d',x+i*1.24,.048,z,.019,.006,6.08);
    for (let i=-2;i<=2;i++) add('detail','#4b515d',x,.048,z+i*1.22,8.1,.006,.019);
    // Room rails and widescreen status boards double as landmarks at eye level.
    this.board(id,x,1.78,z-2.95,4.54,1.04);
    for (const side of [-1,1]) {
      add('box',dark,x+side*1.78,.7,z-3,.1,1.41,.1);
      add('led',tint,x+side*2.54,1.78,z-2.96,.077,1.17,.072);
    }
    if (meeting) {
      add('shadow','#0a0b0e',x,.062,z,4.7,.1,6);
      add('round',steel,x,.38,z,1.42,.69,3.5);
      add('round','#abc3d2',x,.762,z,2.27,.135,4.51);
      add('round','#343b48',x,.843,z,.56,.051,3.47);
      for (const side of [-1,1]) add('detail',tint,x+side*.24,.876,z,.04,.022,3.24);
      for (const row of [-1.3,1.3]) {
        add('cylinder',dark,x,.94,z+row,.28,.17,.28);
        add('led',tint,x,1.02,z+row,.21,.027,.21);
      }
    }
  }

  private command(zone:Room) {
    const add=this.add;
    add('round','#3c424f',0,.006,0,16.75,.05,12.24);
    add('round','#2e333e',0,.031,0,16.49,.024,11.95);
    for (const side of [-1,1]) {
      add('led','#c9672c',side*8.18,.052,0,.035,.022,11.79);
      add('led','#c9672c',0,.052,side*5.85,16.36,.022,.042);
      for (const end of [-1,1]) {
        add('box','#5f646f',side*5.35,.06,end*4.28,3.15,.01,.035);
        add('detail','#bd8253',side*3.81,.06,end*3.73,.036,.012,1.12);
      }
    }
    this.board(zone.id,0,1.92,-4.99,7.21,1.83);
    for (const x of [-3.2,3.2]) {
      add('box',dark,x,1.0,-5.15,.19,2,.28);
      add('led',BRAND,x,1.0,-4.99,.084,2,.043);
    }
    add('glow','#ff792d',0,.066,0,11.64,.1,11.64);
    add('shadow','#0e1015',0,.068,0,8.4,.1,8.4);
    add('drum','#232832',0,.163,0,6.55,.209,6.55);
    add('lamp',BRAND,0,.277,0,6.28,.056,6.28);
    add('drum','#555a65',0,.325,0,6.05,.073,6.05);
    add('drum','#2c323f',0,.392,0,5.78,.087,5.78);
    add('drum','#1e222a',0,.592,0,3.92,.45,3.92);
    add('lamp','#ffb468',0,.837,0,4.07,.074,4.07);
    add('drum','#353a45',0,.927,0,4.28,.134,4.28);
    add('lamp',BRAND,0,1,0,3.24,.038,3.24);
    add('drum',dark,0,1.031,0,3.04,.052,3.04);
    add('glow','#ff962c',0,1.075,0,4.3,.1,4.3);
    for (let i=0;i<24;i++) {
      const angle=i/24*TAU, x=Math.sin(angle), z=Math.cos(angle);
      add('detail',i%3===0?'#ffe0aa':'#d47732',x*2.74,.45,z*2.74,.092,.024,.214,angle);
      if (i%2===1) {
        add('round','#21252d',x*2.45,.72,z*2.45,1.11,.53,.43,angle);
        add('led','#ff9e49',x*2.45,.994,z*2.45,.97,.037,.33,angle);
        add('box','#414753',x*2.45,1.024,z*2.45,.916,.04,.30,angle);
      }
    }
  }

  private station(s:Seat,tint:string) {
    const add=this.add, cs=Math.cos(s.yaw), sn=Math.sin(s.yaw);
    const local=(type:Volume,color:Color,x:number,y:number,z:number,w:number,h:number,d:number,angle=0,led=false)=>{
      add(type,color,s.x+x*cs+z*sn,y,s.z+z*cs-x*sn,w,h,d,s.yaw+angle,0,led?s.key:undefined);
    };
    local('shadow','#08090b',0,.068,0,1.47,.01,1.28);
    local('cylinder','#30343d',0,.124,0,.54,.113,.54);
    local('cylinder',steel,0,.32,0,.13,.365,.13);
    local('round','#363d4a',0,.504,0,.679,.138,.644);
    local('round','#3e4552',0,.846,-.274,.631,.709,.122);
    local('box',tint,0,1.08,-.336,.53,.072,.028);
    if (s.meeting) {
      local('round','#21252d',0,.86,1.19,.62,.034,.46);
      local('led',tint,0,.882,1.19,.57,.02,.42,0,true);
      return;
    }
    local('shadow','#08090b',0,.061,1,3.36,.01,1.48);
    local('round',s.room==='command'?'#bf946f':'#91a5b8',0,.783,1,1.984,.115,.842);
    local('box',steel,0,.704,1.29,1.83,.115,.098);
    local('box',dark,-.08,.855,.732,.70,.036,.193);
    local('box',dark,.51,.858,.744,.109,.049,.126);
    for (const side of [-1,1]) {
      local('box','#565c69',side*.844,.41,1,.123,.688,.67);
      local('box',dark,side*.451,.955,1.14,.068,.237,.064);
      const yaw=-side*.167;
      local('round','#161a21',side*.451,1.275,1.134,.866,.529,.076,yaw);
      local('led','#202530',side*.459,1.28,1.09,.782,.437,.02,yaw,true);
      // Dark window header and dividers remain decorative. Screen power and
      // task lights come exclusively from the corresponding employee state.
      local('detail',dark,side*.459,1.406,1.073,.772,.036,.019,yaw);
      local('detail',dark,side*.594,1.235,1.096,.035,.33,.02,yaw);
      local('box','#454b56',side*.451,1.225,1.18,.39,.089,.023,yaw);
      local('led',tint,side*.451,1.226,1.20,.23,.028,.018,yaw,true);
    }
  }

  private server(x:number,z:number) {
    const add=this.add;
    add('shadow','#090b0e',x,.059,z,1.55,.1,2.4);
    for (const col of [-.44,.44]) {
      add('round','#1e2229',x,1.196,z+col,.677,2.31,.822);
      for (let n=0;n<8;n++) {
        add('box','#4c515b',x+.349,.313+n*.252,z+col,.038,.166,.703);
        add('detail','#69bddc',x+.379,.313+n*.252,z+col+.25,.034,.052,.079);
      }
      add('led','#808da6',x,2.36,z+col,.538,.022,.052);
    }
  }

  private plant(x:number,z:number) {
    const add=this.add;
    add('shadow','#090b0e',x,.061,z,1.25,.1,1.27);
    add('cylinder',ivory,x,.318,z,.602,.542,.602);
    add('cylinder','#364844',x,.6,z,.529,.036,.529);
    for (let n=0;n<7;n++) {
      const a=n*TAU/7, r=n%3===0?.085:.201;
      add('ball',['#439e85','#83c8a0','#327f78'][n%3],x+r*Math.sin(a),.861+r,z+r*Math.cos(a),
        .19,n%3===0?1.06:.796,.35,a+.5,(n%2?1:-1)*.61);
    }
  }

  detail(show:boolean) {
    if(show===this.close)return;
    this.close=show;
    this.version++;
    for (const {mesh,tiles,overviewCount} of this.batches){
      const lod=levels.get(mesh);
      if(lod)mesh.geometry=show?lod.near:lod.far;
      mesh.count=show?tiles.length:overviewCount;
      mesh.visible=mesh.count>0;
    }
    // At room overview scale the HUD already identifies every department.
    // Large board textures are used only when their text is actually readable.
    for(const board of this.boards)board.mesh.visible=show;
  }

  sync(p:OfficeMapProps,staff:Staff) {
    const teams = new Map(p.teams.map(t=>[t.id,t]));
    const power = new Map<string,string>();
    const seats=new Map<string,number>();
    let meeting = 0;
    for (const w of staff.workers.values()) {
      if (w.seat.meeting) meeting++;
      else seats.set(w.seat.room,(seats.get(w.seat.room)||0)+1);
      power.set(w.seat.key,statusColors[w.agent.status]);
    }
    const key = JSON.stringify([p.selectedTeam,p.teams.map(t=>[t.id,t.dim]),Array.from(power.entries())]);
    if (key!==this.key) {
      this.key = key;
      this.version++;
      const tmp = new THREE.Color();
      for (const {mesh,tiles,led} of this.batches) {
        for (let i=0;i<tiles.length;i++) {
          const item=tiles[i], team=teams.get(item.room);
          if (!team && !item.seat) continue;
          if (item.seat) {
            const status=power.get(item.seat);
            if (status) tmp.set(status).lerp(item.color,.28);
            else tmp.set('#2a2f3b');
          } else tmp.copy(item.color);
          if (team?.dim) tmp.multiplyScalar(.32);
          if (led && item.room===p.selectedTeam) tmp.lerp(new THREE.Color('#ffffff'),.33);
          mesh.setColorAt(i,tmp);
        }
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate=true;
      }
    }
    for (const board of this.boards) {
      const t = teams.get(board.id);
      const seated=seats.get(board.id)||0;
      const stamp = t ? JSON.stringify([t.name,t.dim,t.active,seated,t.tasks,t.blocked,t.progress,t.status]) : String(meeting);
      if (stamp===board.key) continue;
      board.key=stamp;
      if(this.close)this.version++;
      const c=board.context, tint=t?.color || '#87d2f7';
      c.fillStyle='#161920'; c.fillRect(0,0,640,160);
      c.globalAlpha=t?.dim?.48:1;
      c.fillStyle=tint; c.fillRect(0,0,10,160);
      c.font='bold 40px system-ui'; c.fillText(t?.short || 'Incident room',37,62,560);
      c.fillStyle='#c4d7ea';
      c.font='600 25px system-ui';
      c.fillText(t ? t.active+' active   /   '+seated+' seated   /   '+t.tasks+' tasks' :
        (meeting ? meeting+' in discussion':'No recorded discussion'),37,110,461);
      c.fillStyle=t?.blocked?'#ffc065':'#94acc4';
      c.textAlign='right';
      if (t && (t.blocked || t.progress!=null))
        c.fillText(t.blocked?t.blocked+' blocked':Math.round(t.progress!)+'%',612,110,110);
      c.textAlign='left';
      if (t?.progress!=null) {
        c.fillStyle='#2b303c'; c.fillRect(37,132,570,7);
        c.fillStyle=tint; c.fillRect(37,132,Math.min(570,Math.max(0,5.7*t.progress)),7);
      }
      c.globalAlpha=1;
      board.tex.needsUpdate=true;
    }
  }
}

// Geometry and textures are shared by fixtures, including the fixed mascot.
// Release each exactly once when a floor is replaced or the panel unmounts.
export function disposeTree(root:THREE.Object3D) {
  const resources = new Set<{dispose:()=>void}>();
  root.traverse(o=>{
    const node = o as THREE.Mesh;
    if (node.isMesh) resources.add(node);
    if (node.geometry) resources.add(node.geometry);
    const lod=levels.get(node);
    if(lod){resources.add(lod.near);resources.add(lod.far);levels.delete(node)}
    if (!node.material) return;
    const mats = Array.isArray(node.material)?node.material:[node.material];
    for (const mat of mats) {
      resources.add(mat);
      const map = (mat as THREE.MeshBasicMaterial).map;
      if (map) resources.add(map);
    }
  });
  for (const r of resources) r.dispose();
  root.removeFromParent();
  root.clear();
}
