import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { OfficeAction, OfficeCamera, OfficeMapProps } from '../../../lib/officeMap';
import { clamp, isCoordinator, type Floor, type Point, type Rect, W, D } from './floor';
import type { Staff } from './staff';

type Lens = THREE.PerspectiveCamera | THREE.OrthographicCamera;
const rad = THREE.MathUtils.degToRad;
const wide = new Set<OfficeCamera>(['overview','isometric','top']);
type Goal = {target:THREE.Vector3; axis:THREE.Vector3; range:number; span:number};
const vertical = new THREE.Vector3(0,1,0);

export function frameBounds(b:Rect, aspect:number, heading:number, elevation:number, fov=0):Goal {
  // Fit the projected corners, not the world-space diagonal. The same calculation
  // handles a tall mobile viewport, an oblique view, and an expanded floor.
  const height=3.2;
  const target=new THREE.Vector3(b.x,.94,b.z);
  const axis = new THREE.Vector3(Math.sin(heading)*Math.cos(elevation),Math.sin(elevation),Math.cos(heading)*Math.cos(elevation));
  const side = new THREE.Vector3().crossVectors(vertical,axis).normalize();
  const up = new THREE.Vector3().crossVectors(axis,side);
  const delta = new THREE.Vector3();
  let half=0, range=0;
  for (const x of [-1,1]) for(const z of [-1,1]) for(const y of [-.8,height]) {
    delta.set(x*(b.w/2+.35), y-target.y, z*(b.d/2+.35));
    const size = Math.max(Math.abs(side.dot(delta))/Math.max(.05,aspect),Math.abs(up.dot(delta)))*1.052;
    half=Math.max(half,size);
    if(fov)range=Math.max(range,size/Math.tan(rad(fov)/2)+axis.dot(delta));
  }
  return {target,axis,range:fov?range:Math.max(70,Math.hypot(b.w,b.d)+12),span:2*half};
}

function roomBounds(p:OfficeMapProps,floor:Floor,mode:OfficeCamera):Rect {
  const ids=new Set<string>();
  const selected=p.agents.find(a=>a.id===p.selectedAgent);
  if (mode==='task') {
    for(const a of p.agents) if(p.selectedTask?a.taskId===p.selectedTask:!a.dim) ids.add(a.teamId);
    for(const t of p.teams) if(!t.dim && t.id!=='command' && t.tasks) ids.add(t.id);
  } else {
    ids.add(p.selectedTeam || selected?.teamId || p.teams.find(t=>t.active && !t.dim)?.id || 'command');
  }
  let x0=Infinity,x1=-Infinity,z0=Infinity,z1=-Infinity;
  for(const id of ids) {
    const room=floor.rooms.get(id);
    if(!room)continue;
    const w=id==='command'?W*1.8:W, d=id==='command'?D*1.8:D;
    x0=Math.min(x0,room.x-w/2); x1=Math.max(x1,room.x+w/2);
    z0=Math.min(z0,room.z-d/2); z1=Math.max(z1,room.z+d/2);
  }
  return x1<x0?floor.bounds:{x:(x1+x0)/2,z:(z1+z0)/2,w:x1-x0,d:z1-z0};
}

export function walk(floor:Floor,staff:Staff,p:Point,dx:number,dz:number) {
  // Split moves into short steps so slow frames cannot jump over partitions.
  // Slide along a clear axis when a diagonal hits a desk or a wall.
  function free(x:number,z:number){
    if(!floor.grid.clear(x,z))return false;
    for(const w of staff.workers.values()){
      const m=w.rig.mesh.position;
      if((m.x-x)**2+(m.z-z)**2<.48)return false;
    }
    return true;
  }
  const steps=Math.ceil(Math.hypot(dx,dz)/.10);
  for(let i=0;i<steps;i++){
    if(free(p.x+dx/steps,p.z))p.x+=dx/steps;
    if(free(p.x,p.z+dz/steps))p.z+=dz/steps;
  }
}

export class OfficeView {
  readonly perspective=new THREE.PerspectiveCamera(33,1,.05,750);
  readonly ortho=new THREE.OrthographicCamera(-1,1,1,-1,.05,750);
  readonly controls:OrbitControls<Lens>;
  readonly keys=new Set<string>();
  private mode:OfficeCamera='overview';
  private goal:Goal|null=null;
  private direction=new THREE.Vector3();
  private aspect=1;
  private yaw=0;
  private pitch=-.07;
  private tourAt=0;
  private targetId='';
  private followId='';
  private signature='';
  private manualMode=false;
  private span=36;
  private userDistance=0;
  private initializing=true;
  private props:OfficeMapProps;

  constructor(readonly canvas:HTMLCanvasElement,notify:()=>void){
    this.ortho.position.set(0,50,50);
    const controls=this.controls=new OrbitControls<Lens>(this.ortho,canvas);
    controls.enableDamping=false;
    controls.minPolarAngle=.006;
    controls.maxPolarAngle=Math.PI*.484;
    controls.minDistance=2.4;
    controls.maxDistance=550;
    controls.minZoom=.07;
    controls.maxZoom=13;
    controls.enablePan=true;
    controls.screenSpacePanning=false;
    controls.rotateSpeed=.58;
    controls.zoomSpeed=1;
    controls.addEventListener('change',notify);
  }

  get camera(){return this.controls.object}
  get visitor(){return this.mode==='first'}
  get locked(){return this.mode==='locked'}
  get tourRoom(){return this.mode==='tour'?this.targetId:''}
  get animating(){return !!this.goal || this.keys.size>0}

  private lens(ortho:boolean){
    const next=ortho?this.ortho:this.perspective;
    if(this.camera===next)return;
    const distance=this.controls.target.distanceTo(this.camera.position);
    this.direction.copy(this.camera.position).sub(this.controls.target).normalize();
    const tan=Math.tan(rad(this.perspective.fov/2));
    if(ortho){
      this.span=2*distance*tan;
      this.ortho.zoom=1;
      this.resizeLens();
    }
    next.position.copy(this.controls.target).addScaledVector(this.direction,ortho?70:this.span/(this.ortho.zoom*2*tan));
    this.controls.object=next;
    next.lookAt(this.controls.target);
  }

  private resizeLens(){
    const half=this.span/2;
    this.ortho.left=-half*this.aspect;
    this.ortho.right=half*this.aspect;
    this.ortho.top=half;
    this.ortho.bottom=-half;
    this.ortho.updateProjectionMatrix();
    this.perspective.aspect=this.aspect;
    this.perspective.updateProjectionMatrix();
  }

  resize(width:number,height:number){
    const aspect=width/Math.max(1,height);
    if(Math.abs(aspect-this.aspect)>.001 && !this.locked && !this.visitor && this.mode!=='orbit')this.signature='';
    this.aspect=aspect;
    this.resizeLens();
  }

  sync(p:OfficeMapProps,floor:Floor,staff:Staff,time:number,rebuild:boolean) {
    this.props=p;
    const mode=p.camera;
    const changed=this.mode!==mode;
    const first=this.initializing;
    if(changed){
      this.keys.clear();
      this.goal=null;
      this.followId='';
      this.tourAt=time;
      this.targetId='';
      this.signature='';
    }
    this.mode=mode;
    this.controls.enabled=!this.visitor&&!this.locked;
    this.controls.enableRotate=mode!=='top';
    this.initializing=false;
    if(mode==='first'){
      if(changed || first || rebuild){
        this.controls.object=this.perspective;
        this.perspective.position.set(0,1.65,6.65);
        this.perspective.fov=67;
        this.perspective.updateProjectionMatrix();
        this.yaw=0;
        this.pitch=-.07;
        this.look(0,0);
      }
      return;
    }
    if(this.perspective.fov!==33){
      this.perspective.fov=33;
      this.perspective.updateProjectionMatrix();
      // Leave walk mode above the floor, never inside a piece of furniture.
      this.controls.target.set(0,1,0);
      this.camera.position.set(0,16,23);
      this.camera.lookAt(this.controls.target);
    }
    if(mode==='locked'&&!first)return;
    if(mode==='orbit'&&!first&&!rebuild){
      // An actual drag takes over the current pose, including an orthographic one.
      if(changed && !this.manualMode)this.lens(false);
      this.manualMode=false;
      return;
    }
    if(mode==='tour'){
      const rooms=p.teams.filter(t=>!t.dim);
      const id=rooms[Math.floor((time-this.tourAt)/5.2)%rooms.length]?.id || 'command';
      const key='tour:'+id;
      if(this.signature===key&&!rebuild)return;
      this.signature=key;
      this.targetId=id;
      this.lens(false);
      this.goal=frameBounds(roomBounds({...p,selectedTeam:id},floor,'department'),this.aspect,.34,.56,this.perspective.fov);
    } else if(mode==='employee') {
      const coordinator=p.agents.find(a=>a.id===p.selectedAgent && isCoordinator(a));
      const worker=staff.workers.get(p.selectedAgent) ||
        Array.from(staff.workers.values()).find(w=>!w.agent.dim && w.agent.status==='running') || staff.workers.values().next().value;
      const key='employee:'+(coordinator?.id || worker?.agent.id||'');
      if(this.signature===key&&!rebuild)return;
      this.signature=key;
      this.lens(false);
      if(coordinator){
        this.followId='';
        this.goal=frameBounds({x:0,z:0,w:6.2,d:5.4},this.aspect,.3,.36,this.perspective.fov);
        this.goal.target.y=2.3;
      }else if(worker){
        this.followId=worker.agent.id;
        const m=worker.rig.mesh.position;
        this.goal=frameBounds({x:m.x,z:m.z,w:3.9,d:3.2},this.aspect,worker.seat.yaw+.82,.36,this.perspective.fov);
        this.goal.target.y=1.03;
        this.goal.range=clamp(5.4/Math.min(1,this.aspect),5.4,8.4);
      }else this.goal=frameBounds(floor.bounds,this.aspect,.2,.87,this.perspective.fov);
    } else {
      const b=mode==='task'||mode==='department'?roomBounds(p,floor,mode):floor.bounds;
      const key=[mode,b.x,b.z,b.w,b.d].join('/');
      if(this.signature===key&&!rebuild)return;
      this.signature=key;
      const ortho=wide.has(mode) || mode==='locked';
      this.lens(ortho);
      const heading=mode==='isometric'?Math.PI/4:mode==='top'?0:mode==='department'?.31:this.aspect<1.05?0:.145;
      const elevation=mode==='isometric'?Math.asin(1/Math.sqrt(3)):mode==='top'?Math.PI/2-.007:mode==='department'?.71:this.aspect<1.05?1.01:.88;
      this.goal=frameBounds(b,this.aspect,heading,elevation,ortho?0:this.perspective.fov);
      if(mode==='department')this.goal.range*=.85;
    }
    if(first || rebuild || p.paused){
      this.advance(1);
      this.controls.update();
    }
  }

  private advance(k:number){
    const dest=this.goal;
    if(!dest)return;
    const cam=this.camera;
    const oldRange=cam.position.distanceTo(this.controls.target);
    this.direction.copy(cam.position).sub(this.controls.target).normalize();
    this.direction.lerp(dest.axis,k).normalize();
    this.controls.target.lerp(dest.target,k);
    cam.position.copy(this.controls.target).addScaledVector(this.direction,oldRange+(dest.range-oldRange)*k);
    if(cam===this.ortho){
      const visible=this.span/this.ortho.zoom;
      this.span=visible+(dest.span-visible)*k;
      this.ortho.zoom=1;
      this.resizeLens();
    }
    if(k===1 || (this.controls.target.distanceToSquared(dest.target)<.000005 && this.direction.distanceToSquared(dest.axis)<.0000001 &&
        Math.abs(oldRange-dest.range)<.007 && (cam!==this.ortho || Math.abs(this.span-dest.span)<.006))) this.goal=null;
  }

  manual(){
    if(this.visitor||this.locked)return;
    this.goal=null;
    this.followId='';
    this.manualMode=true;
    if(this.mode!=='orbit'){
      this.mode='orbit';
      this.props.onCamera('orbit');
    }
  }

  action(command:OfficeAction,floor:Floor,staff:Staff,time:number){
    if(command==='png')return;
    if(command==='fit' || command==='reset' || command==='team'){
      const mode=command==='team'?'department':'overview';
      this.manualMode=false;
      this.signature='';
      this.props.onCamera(mode);
      this.sync({...this.props,camera:mode},floor,staff,time,false);
      return;
    }
    if(this.locked)return;
    if(this.visitor){
      if(command==='rotate')this.look(-Math.PI/6,0);
      else{
        const dist=command==='in'?.55:-.55;
        walk(floor,staff,this.camera.position,-Math.sin(this.yaw)*dist,-Math.cos(this.yaw)*dist);
      }
      return;
    }
    this.manual();
    if(command==='rotate')this.controls.rotateLeft(-Math.PI/6);
    else {
      const factor=command==='in'?.8:1.25;
      if(this.camera===this.ortho){
        this.ortho.zoom=clamp(this.ortho.zoom/factor,this.controls.minZoom,this.controls.maxZoom);
        this.ortho.updateProjectionMatrix();
      }else this.camera.position.sub(this.controls.target).multiplyScalar(factor).add(this.controls.target);
    }
    this.controls.update();
  }

  look(yaw:number,pitch:number) {
    this.yaw+=yaw;
    this.pitch=clamp(this.pitch+pitch,-1.23,1.23);
    this.camera.rotation.set(this.pitch,this.yaw,0,'YXZ');
  }

  tick(floor:Floor,staff:Staff,time:number,dt:number,paused:boolean){
    if(this.visitor){
      const axis=(a:string,b:string)=>Number(this.keys.has(a))-Number(this.keys.has(b));
      if(this.keys.size) {
        this.look(axis('q','e')*dt*1.75,0);
        const x=clamp(axis('d','a')+axis('arrowright','arrowleft'),-1,1);
        const z=clamp(axis('s','w')+axis('arrowdown','arrowup'),-1,1);
        const speed=(this.keys.has('shift')?6:3.4)*dt/Math.max(1,Math.hypot(x,z));
        const pos=this.camera.position, ox=pos.x, oz=pos.z;
        walk(floor,staff,pos,(x*Math.cos(this.yaw)+z*Math.sin(this.yaw))*speed,
          (z*Math.cos(this.yaw)-x*Math.sin(this.yaw))*speed);
        this.userDistance+=Math.hypot(pos.x-ox,pos.z-oz);
      }
      this.camera.position.y=1.65+(paused?0:Math.sin(this.userDistance*6)*.026);
    } else if(!this.locked) {
      if(this.mode==='tour')this.sync(this.props,floor,staff,time,false);
      const k=paused?1:1-Math.exp(-dt*(this.mode==='tour'?3.7:8.5));
      const follow=staff.workers.get(this.followId);
      if(follow){
        const m=follow.rig.mesh.position;
        if(this.goal)this.goal.target.set(m.x,1.03,m.z);
        else{
          this.direction.set(m.x,1.03,m.z).sub(this.controls.target).multiplyScalar(k);
          this.controls.target.add(this.direction);
          this.camera.position.add(this.direction);
        }
      }
      this.advance(k);
      this.controls.update();
    }
    this.camera.updateMatrixWorld();
  }

  dispose(){
    this.keys.clear();
    this.controls.dispose();
  }
}

