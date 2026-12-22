import * as THREE from 'three';
import type { OfficeAgent } from '../../../lib/officeMap';
import { clamp, mix } from './floor';

export function hash(text:string) {
  let result = 2166136261;
  for (let i=0;i<text.length;i++) result = Math.imul(result ^ text.charCodeAt(i),16777619);
  return result >>> 0;
}

const skin = ['#f4c2a2','#df9b74','#995a42','#b97958','#f7d4ba','#80473e'];
const hair = ['#262a31','#432829','#773f28','#2e3239','#282533','#767b84'];
type Shape = 'ball'|'box'|'limb';
type Shapes = Record<Shape, THREE.BufferGeometry>;

function shapes(detail:boolean): Shapes {
  return {
    ball:new THREE.SphereGeometry(1,detail?12:7,detail?8:5),
    box:new THREE.BoxGeometry(2,2,2),
    limb:new THREE.CapsuleGeometry(1,1,detail?3:2,detail?9:6),
  };
}
const low = shapes(false), high = shapes(true);
// At overview scale a face is only a handful of pixels across. Retain the same
// joint weights, uniform and silhouette without tessellating subpixel accessories.
const overview:Shapes={
  ball:new THREE.SphereGeometry(1,5,3),
  limb:new THREE.SphereGeometry(1,4,3).scale(1,1.5,1),
  box:low.box,
};

// Every employee is one coloured, indexed skin, including hair, clothing, shoes,
// headset and badge. Each articulated section follows its own joint. This keeps
// a full figure to one draw call, and the tiny source primitives are shared.
class Skin {
  private readonly positions:number[] = [];
  private readonly normals:number[] = [];
  private readonly colors:number[] = [];
  private readonly joints:number[] = [];
  private readonly weights:number[] = [];
  private readonly indices:number[] = [];
  readonly bones:THREE.Bone[] = [];
  readonly simplified?:Skin;
  constructor(distant=false) {
    if(!distant)this.simplified=new Skin(true);
  }

  joint(name:string, parent:THREE.Bone|null, x:number, y:number, z=0) {
    const joint = new THREE.Bone();
    this.bones.push(joint);
    this.simplified?.bones.push(joint);
    joint.name = name;
    joint.position.set(x,y,z);
    parent?.add(joint);
    return joint;
  }
  piece(joint:THREE.Bone, color:THREE.ColorRepresentation, shape:Shape,
    x:number, y:number, z:number, rx:number, ry:number, rz:number, fine = false) {
    const bone = this.bones.indexOf(joint);
    if(this.simplified){
      if(Math.max(rx,ry,rz)>.076 && Math.min(rx,ry,rz)>.046)
        this.simplified.piece(joint,color,shape,x,y,z,rx,ry,rz,fine);
    }
    const g = (this.simplified ? (fine ? high : low) : overview)[shape];
    const c = new THREE.Color(color);
    const {position,normal} = g.attributes;
    const base = this.positions.length/3;
    const origin = joint.getWorldPosition(new THREE.Vector3());
    const sy = shape==='limb' ? ry/1.5 : ry;
    const n = new THREE.Vector3();
    for (let i=0;i<position.count;i++) {
      this.positions.push(origin.x+x+position.getX(i)*rx, origin.y+y+position.getY(i)*sy, origin.z+z+position.getZ(i)*rz);
      n.set(normal.getX(i)/rx,normal.getY(i)/sy,normal.getZ(i)/rz).normalize();
      this.normals.push(n.x,n.y,n.z);
      this.colors.push(c.r,c.g,c.b);
      this.joints.push(bone,0,0,0);
      this.weights.push(1,0,0,0);
    }
    for (const index of g.index!.array) this.indices.push(base+index);
  }

  geometry() {
    const g = new THREE.BufferGeometry();
    g.setIndex(this.indices);
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.positions,3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals,3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.colors,3));
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(this.joints,4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(this.weights,4));
    return g;
  }
  build() {
    const mesh = new THREE.SkinnedMesh(this.geometry(), new THREE.MeshLambertMaterial({vertexColors:true}));
    mesh.add(this.bones[0]);
    mesh.bind(new THREE.Skeleton(this.bones));
    // Covers the whole gait and seated hand poses. No CPU per-vertex bounds pass.
    mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(0,.97,0),1.25);
    return mesh;
  }
}

function character(seed:number, uniform:string) {
  const body = new Skin();
  const hip = body.joint('Pelvis',null,0,.9);
  const chest = body.joint('Chest',hip,0,.04);
  const head = body.joint('Head',chest,0,.57);
  const face = skin[seed%skin.length], cut = hair[(seed>>>8)%hair.length];
  const navy = '#2d333e', shoe = '#d8e3f0';
  const coat = new THREE.Color(uniform).lerp(new THREE.Color('#495162'),.48);
  const piece = body.piece.bind(body);
  piece(hip,navy,'ball',0,.005,0,.215,.14,.163);
  piece(chest,coat,'limb',0,.217,0,.235,.273,.174,true);
  piece(chest,navy,'ball',0,.436,0,.181,.062,.161);
  piece(chest,face,'limb',0,.482,0,.106,.109,.103);
  piece(chest,'#dceefa','box',.091,.306,.157,.056,.037,.014);
  piece(chest,uniform,'box',.091,.319,.173,.043,.008,.006);
  piece(head,face,'ball',0,.137,.014,.263,.287,.267,true);
  piece(head,cut,'ball',0,.264,-.036,.288,.226,.283,true);
  piece(head,cut,'ball',0,.143,-.116,.267,.216,.177);
  if (seed%3===0) piece(head,cut,'ball',-.075,.286,.134,.183,.127,.137,true);
  if (seed%3===1) piece(head,cut,'ball',0,.32,-.229,.165,.16,.162,true);
  if (seed%3===2) piece(head,cut,'ball',.06,.352,.076,.208,.141,.186,true);
  piece(head,face,'ball',0,.095,.265,.036,.032,.037);
  piece(head,'#693839','ball',0,.034,.259,.044,.009,.009);
  if ((seed&4)===0) piece(head,navy,'box',0,.158,.269,.16,.012,.011);
  const limbs = [-1,1].map(side=>{
    piece(head,'#20242b','ball',.102*side,.136,.259,.022,.033,.015);
    piece(head,cut,'ball',.104*side,.207,.244,.047,.012,.016);
    piece(head,face,'ball',.253*side,.131,-.013,.053,.067,.05);
    piece(head,navy,'ball',.26*side,.157,-.033,.042,.1,.099);
    piece(head,uniform,'ball',.288*side,.157,-.033,.024,.07,.072);
    const arm = body.joint('Shoulder '+side,chest,.21*side,.368);
    const elbow = body.joint('Elbow '+side,arm,0,-.277);
    const hand = body.joint('Wrist '+side,elbow,0,-.246);
    const leg = body.joint('Hip '+side,hip,.111*side,-.015);
    const knee = body.joint('Knee '+side,leg,0,-.389);
    const foot = body.joint('Ankle '+side,knee,0,-.383);
    piece(arm,coat,'limb',0,-.108,0,.092,.205,.095);
    piece(arm,uniform,'limb',0,-.177,0,.096,.055,.098);
    piece(elbow,coat,'limb',0,-.101,0,.077,.169,.075);
    piece(elbow,navy,'limb',0,-.21,0,.072,.048,.072);
    piece(hand,face,'ball',0,-.046,0,.067,.09,.071);
    piece(leg,navy,'limb',0,-.178,0,.109,.285,.117);
    piece(knee,navy,'limb',0,-.175,0,.092,.264,.099);
    piece(foot,shoe,'ball',0,-.033,.067,.098,.078,.171);
    piece(foot,'#535966','ball',0,-.087,.077,.098,.026,.166);
    return {side,arm,elbow,hand,leg,knee,foot};
  });
  const mesh=body.build();
  return {mesh,close:mesh.geometry,overview:body.simplified!.geometry(),hip,chest,head,limbs};
}

export class Employee {
  private readonly rig: ReturnType<typeof character>;
  readonly mesh: ReturnType<typeof character>['mesh'];
  private readonly phase:number;
  private posture = {lean:0,turn:0,nod:0,left:0,right:0,reach:0,typing:0};
  constructor(readonly id:string, readonly color:string) {
    const seed = hash(id);
    this.phase = seed/0x100000000*Math.PI*2;
    this.rig = character(seed,color);
    this.mesh = this.rig.mesh;
    this.mesh.name = 'Employee';
  }
  detail(show:boolean) {
    this.mesh.geometry=show?this.rig.close:this.rig.overview;
  }
  update(agent:OfficeAgent,time:number,delta:number,standing:number,stride:number,completedAgo:number,reset=false) {
    const t = time+this.phase, breathe = Math.sin(t*2.3);
    const {hip,chest,head,limbs} = this.rig;
    const status = agent.status, activity = agent.activity;
    // Quiet, failed, and blocked agents keep a neutral idle, even if their last
    // operation was coding. A salute only plays on a new completion transition.
    const running = status==='running';
    const alert = status==='blocked'||status==='failed';
    const done = status==='completed' && completedAgo<1.4 ? Math.sin(completedAgo*Math.PI/1.4) : 0;
    let lean = -.06, turn = .23*Math.sin(t*.8), nod = .02*breathe;
    let left = .06, right = .06, reach = 0, typing = 0;
    if (running) {
      lean = .11;
      turn = .045*Math.sin(t);
      nod = .133;
      reach = 1;
      switch (activity) {
        case 'coding': turn = .29*Math.sin(t*1.7); typing=1; break;
        case 'working': typing = .8; break;
        case 'documenting': nod=.26; typing=.65; break;
        case 'investigating': lean=.23; turn=.28*Math.sin(t*1.2); typing=.33; break;
        case 'researching': nod=.19+.13*Math.sin(t*2.6); left=.43; break;
        case 'testing': right=.3+.27*Math.sin(t*2); turn=-.25; break;
        case 'deploying': turn=.33*Math.sin(t*.8); lean = -.08; break;
        case 'thinking': lean=.03; turn=-.26; nod=-.13; left=1; break;
        case 'collaborating': turn=.48*Math.sin(t*1.6); right=.58+.4*Math.sin(t*3); nod=.1*Math.sin(5*t); break;
        case 'delegating': turn=.39; right=.85; nod=-.04; break;
        case 'waiting': case 'idle': reach=0; lean=-.14; turn=.36*Math.sin(t*.7); break;
      }
    }
    if (alert) {lean=.16; nod=.24; left=.88;}
    if (done) {turn = 0; nod = -.17*done; right=done;}
    const p = this.posture;
    const blend = reset ? 1 : 1-Math.exp(-delta*9);
    p.lean = mix(p.lean,lean,blend);
    p.turn = mix(p.turn,turn,blend);
    p.nod = mix(p.nod,nod,blend);
    p.left = mix(p.left,left,blend);
    p.right = mix(p.right,right,blend);
    p.reach = mix(p.reach,reach,blend);
    p.typing = mix(p.typing,typing,blend);
    const walk = clamp(standing,0,1);
    const gait = Math.sin(stride), bounce = Math.abs(gait)*.046;
    hip.position.y = mix(.615,.894 + bounce,walk) + .006*breathe;
    hip.rotation.y = gait*.065*walk;
    chest.rotation.set(mix(p.lean,.076,walk)+.009*breathe,-gait*.138*walk,Math.sin(t*1.2)*.012);
    head.rotation.set(mix(p.nod,.025,walk),mix(p.turn,0,walk),.032*Math.sin(t*.82));
    for (const limb of limbs) {
      const {side,arm,elbow,hand,leg,knee,foot} = limb;
      const gesture = side<0?p.left:p.right;
      const wave = done && side===1 ? done : 0;
      const key = p.typing*Math.sin(t*15+side*1.4);
      const swing = side*gait;
      leg.rotation.x = mix(-1.41,swing*.52-.125,walk);
      knee.rotation.x = mix(1.38,.16+.54*Math.max(0,-side*Math.cos(stride)),walk);
      foot.rotation.x = -leg.rotation.x - knee.rotation.x;
      arm.rotation.x = mix(-.29-.37*p.reach-.24*gesture+.043*key,-swing*.45,walk) - wave;
      arm.rotation.z = side*mix(.17+.12*gesture,.085,walk);
      elbow.rotation.x = mix(-.85-1.34*gesture+.059*key,-.34,walk);
      elbow.rotation.z = side*mix(-.31+.16*gesture,0,walk);
      hand.rotation.x = mix(-.11-.1*key,-.046,walk);
    }
    this.mesh.material.color.setScalar(agent.dim?.25:1);
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.skeleton.dispose();
    this.mesh.dispose();
    this.rig.close.dispose();
    this.rig.overview.dispose();
    this.mesh.material.dispose();
  }
}
