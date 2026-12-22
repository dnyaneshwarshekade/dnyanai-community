import * as THREE from 'three';
import type { OfficeMapProps, OfficeAction } from '../../../lib/officeMap';
import { buildDnyanHead } from '../../DnyanBot3D';
import { OfficeView } from './camera';
import { clamp, makeFloor, type Floor } from './floor';
import { Furniture, disposeTree, texture } from './furniture';
import { Overlay } from './overlay';
import { Staff } from './staff';

const moveKeys=new Set(['w','a','s','d','shift','q','e','arrowup','arrowdown','arrowleft','arrowright']);
const dim = '#12151c';
function background(){
  const {tex,context:c}=texture(960,640);
  const grad=c.createRadialGradient(482,306,88,482,306,568);
  grad.addColorStop(0,'#444c5a');
  grad.addColorStop(.68,'#222732');
  grad.addColorStop(1,dim);
  c.fillStyle=grad; c.fillRect(0,0,960,640);
  c.fillStyle='#81aadb29';
  for(let y=0;y<=640;y+=22)for(let x=0;x<=960;x+=22)c.fillRect(x,y,1.5,1.5);
  return tex;
}

export function adaptRatio(quality:OfficeMapProps['quality'],previous:number,fps:number,device:number,pixels:number) {
  const limit=Math.max(.62,Math.min(2,device,Math.sqrt(3_500_000/Math.max(pixels,1))));
  if(quality==='High')return limit;
  if(quality==='Low')return Math.min(.9,limit);
  if(fps>0 && fps<32)return Math.max(.62,Math.min(limit,previous-.24));
  if(fps>0 && fps<48)return Math.max(.69,Math.min(limit,previous-.1));
  return Math.min(limit,fps>57?previous+.05:previous);
}

/** Reuse the existing DnyanAI face and authored parts. At overview scale the
 * entire mascot is ~50 px. Collapse the opaque parts into one low-density mesh
 * while keeping the same canvas face live, with the original for close-ups. */
export function coordinatorOverview(bot:ReturnType<typeof buildDnyanHead>){
  const group=new THREE.Group();
  const xyz:number[]=[],normals:number[]=[],colors:number[]=[],indices:number[]=[];
  bot.head.updateMatrixWorld();
  const local=new THREE.Matrix4().copy(bot.head.matrixWorld).invert();
  bot.head.traverse(node=>{
    if(!(node instanceof THREE.Mesh) || !node.geometry || Array.isArray(node.material))return;
    const source=node.geometry;
    const transform=new THREE.Matrix4().multiplyMatrices(local,node.matrixWorld);
    const ink=(node.material as THREE.MeshStandardMaterial).color;
    let shape:THREE.BufferGeometry;
    if(source instanceof THREE.SphereGeometry){
      const a=source.parameters;
      if(node.material.map===bot.faceTex){
        const cap=new THREE.Mesh(
          new THREE.SphereGeometry(1.02,16,12,a.phiStart,a.phiLength,a.thetaStart,a.thetaLength),
          new THREE.MeshBasicMaterial({map:bot.faceTex,transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2})
        );
        cap.applyMatrix4(transform);group.add(cap);
        return;
      }
      const n=a.radius>.7?18:a.radius>.2?10:6;
      shape=new THREE.SphereGeometry(a.radius,n,Math.ceil(n*.65),a.phiStart,a.phiLength,a.thetaStart,a.thetaLength);
    }else if(source instanceof THREE.CylinderGeometry){
      const a=source.parameters;
      shape=new THREE.CylinderGeometry(a.radiusTop,a.radiusBottom,a.height,7);
    }else if(source instanceof THREE.TorusGeometry){
      const a=source.parameters;
      shape=new THREE.TorusGeometry(a.radius,a.tube,3,12);
    }else if(source instanceof THREE.ExtrudeGeometry){
      if(node.position.z<0)return;
      const a=source.parameters;
      shape=new THREE.ExtrudeGeometry(a.shapes,{depth:a.options.depth,curveSegments:3,bevelEnabled:false});
    }else shape=source.clone();
    shape.applyMatrix4(transform);
    const offset=xyz.length/3;
    const {position,normal}=shape.attributes;
    for(let j=0;j<position.count;j++){
      xyz.push(position.getX(j),position.getY(j),position.getZ(j));
      normals.push(normal.getX(j),normal.getY(j),normal.getZ(j));
      colors.push(ink.r,ink.g,ink.b);
    }
    if(shape.index)for(const j of shape.index.array)indices.push(offset+j);
    else for(let j=0;j<position.count;j++)indices.push(offset+j);
    shape.dispose();
  });
  const mesh=new THREE.BufferGeometry();
  mesh.setAttribute('position',new THREE.Float32BufferAttribute(xyz,3));
  mesh.setAttribute('normal',new THREE.Float32BufferAttribute(normals,3));
  mesh.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
  mesh.setIndex(indices);
  group.add(new THREE.Mesh(mesh,new THREE.MeshLambertMaterial({vertexColors:true})));
  return group;
}

export function reducedDevice(gl:WebGL2RenderingContext){
  // A browser may withhold renderer details. Neither the renderer name nor
  // any device information leaves this process.
  try{
    const ext=gl.getExtension('WEBGL_debug_renderer_info');
    if(ext && /swiftshader|llvmpipe|softpipe|software rasterizer/i.test(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)))return true;
  }catch{}
  return typeof navigator!=='undefined' && navigator.hardwareConcurrency>0 && navigator.hardwareConcurrency<=2;
}

/**
 * At a stationary camera the building can be rendered once. Keep its depth as
 * well as its colour so desks, walls and monitors still occlude the animated
 * rigs. No worker, avatar, route or live status overlay is ever baked into it.
 */
export class FloorCache{
  private readonly view=new THREE.Matrix4();
  private readonly previous=new THREE.Matrix4();
  private target:THREE.WebGLRenderTarget|null=null;
  private stamp=-1;
  private available=true;
  private readonly origin=new THREE.Vector3();
  private readonly transform=new THREE.Matrix4();
  private readonly quad=new THREE.InstancedMesh(new THREE.PlaneGeometry(2,2),new THREE.ShaderMaterial({
    uniforms:{depthImage:{value:null}},
    depthWrite:true,depthTest:true,depthFunc:THREE.AlwaysDepth,colorWrite:false,
    vertexShader:`varying vec2 texCoord;
      void main(){
        gl_Position=instanceMatrix*vec4(position.xy,0.,1.);
        texCoord=gl_Position.xy*.5+.5;
      }`,
    fragmentShader:`varying vec2 texCoord;
      uniform sampler2D depthImage;
      void main(){
        gl_FragDepth=texture2D(depthImage,texCoord).r;
        gl_FragColor=vec4(0.);
      }`
  }),512);
  private image?:ImageData;
  state:'full'|'refresh'|'cached'='full';
  extraCalls=0;
  extraTriangles=0;
  constructor(private readonly layer:HTMLCanvasElement){
    this.quad.visible=false;
    this.quad.frustumCulled=false;
    this.quad.renderOrder=-1000;
  }
  // The opaque floor is retained at its own resolution. Reconstruct its depth
  // only under each moving model instead of shading an entire screen of pixels.
  private masks(cam:THREE.Camera,staff?:Staff){
    const m=cam.projectionMatrix.elements;
    const orthographic=!!(cam as THREE.OrthographicCamera).isOrthographicCamera;
    const mesh=this.quad;
    mesh.count=0;
    const place=(x:number,y:number,z:number,r:number)=>{
      const v=this.origin.set(x,y,z).applyMatrix4(cam.matrixWorldInverse);
      const d=-v.z;
      if(d< -r)return;
      if(!orthographic && d<=r){
        mesh.setMatrixAt(mesh.count++,this.transform.identity());
        return;
      }
      v.applyMatrix4(cam.projectionMatrix);
      const w=orthographic?r*m[0]:r*(Math.abs(v.x)+m[0])/(d-r);
      const h=orthographic?r*m[5]:r*(Math.abs(v.y)+m[5])/(d-r);
      if(Math.abs(v.x)>1+w||Math.abs(v.y)>1+h)return;
      this.transform.makeScale(w,h,1).setPosition(v.x,v.y,0);
      mesh.setMatrixAt(mesh.count++,this.transform);
    };
    place(0,2.67,0,3.1);
    if(staff)for(const {rig} of staff.workers.values()){
      if(mesh.count>=mesh.instanceMatrix.count){
        mesh.count=1;mesh.setMatrixAt(0,this.transform.identity());break;
      }
      const m=rig.mesh.position;
      place(m.x,m.y+.97,m.z,1.27);
    }
    mesh.instanceMatrix.needsUpdate=true;
  }
  render(renderer:THREE.WebGLRenderer,scene:THREE.Scene,cam:THREE.Camera,floor:Furniture,actors:THREE.Group,enabled:boolean,staff?:Staff){
    this.view.multiplyMatrices(cam.projectionMatrix,cam.matrixWorldInverse);
    const changed=!this.view.equals(this.previous);
    this.previous.copy(this.view);
    this.state='full';this.extraCalls=0;this.extraTriangles=0;
    if(!enabled || changed || !this.available){
      this.layer.style.visibility='hidden';
      this.stamp=-1;
      if(!enabled && this.target)this.release();
      renderer.render(scene,cam);
      return;
    }
    const surface=renderer.domElement;
    const cssW=surface.clientWidth||surface.width, cssH=surface.clientHeight||surface.height;
    const scale=Math.min(1.22,Math.sqrt(1_050_000/Math.max(1,cssW*cssH)));
    const width=Math.max(1,Math.round(cssW*scale)),height=Math.max(1,Math.round(cssH*scale));
    if(!this.target || width!==this.target.width || height!==this.target.height){
      this.release();
      this.target=new THREE.WebGLRenderTarget(width,height,{
        colorSpace:THREE.SRGBColorSpace,
        minFilter:THREE.NearestFilter, magFilter:THREE.NearestFilter,
        generateMipmaps:false,depthTexture:new THREE.DepthTexture(width,height,THREE.UnsignedIntType)
      });
      this.layer.width=width;this.layer.height=height;
      this.quad.material.uniforms.depthImage.value=this.target.depthTexture;
      scene.add(this.quad);
    }
    this.state='cached';
    if(this.stamp!==floor.version){
      renderer.setRenderTarget(this.target);
      const gl=renderer.getContext();
      if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE){
        renderer.setRenderTarget(null);
        this.release();
        this.available=false;
        this.state='full';
        renderer.render(scene,cam);
        return;
      }
      actors.visible=false;
      try{
        renderer.render(scene,cam);
        this.extraCalls=renderer.info.render.calls;
        this.extraTriangles=renderer.info.render.triangles;
        const c=this.layer.getContext('2d',{alpha:false});
        if(!c)throw Error('Unable to cache the office floor');
        const image=this.image??=c.createImageData(width,height);
        renderer.readRenderTargetPixels(this.target,0,0,width,height,new Uint8Array(image.data.buffer));
        c.putImageData(image,0,0);
        this.stamp=floor.version;
        this.state='refresh';
      }finally{
        renderer.setRenderTarget(null);
        actors.visible=true;
      }
    }
    this.layer.style.visibility='visible';
    this.masks(cam,staff);
    const background=scene.background;
    scene.background=null;
    this.quad.visible=true;
    floor.group.visible=false;
    try{renderer.render(scene,cam)}
    finally{
      scene.background=background;
      floor.group.visible=true;
      this.quad.visible=false;
    }
  }
  invalidate(){this.stamp=-1}
  private release(){
    this.target?.dispose();
    this.target=null;
    this.stamp=-1;
    this.image=undefined;
    this.layer.style.visibility='hidden';
    this.layer.width=this.layer.height=0;
    this.quad.removeFromParent();
    this.quad.material.uniforms.depthImage.value=null;
  }
  dispose(){
    this.release();
    this.quad.dispose();
    this.quad.geometry.dispose();
    this.quad.material.dispose();
  }
}

function exportFrame(gl:HTMLCanvasElement,hud:HTMLCanvasElement,p:OfficeMapProps){
  const image=document.createElement('canvas');
  image.width=Math.max(hud.width,gl.width);
  image.height=Math.max(hud.height,gl.height);
  const c=image.getContext('2d');
  if(!c)return;
  c.drawImage(gl,0,0,image.width,image.height);
  c.drawImage(hud,0,0,image.width,image.height);
  const ratio=image.width/Math.max(1,gl.clientWidth);
  c.scale(ratio,ratio);
  c.font='600 12px system-ui, sans-serif';
  const text=(p.demo?'Simulated incident · ':'')+(p.replay?'Replay':'Team Office')+' · '+new Date(p.clock).toISOString().replace('T',' ').slice(0,19)+' UTC';
  const width=Math.min(gl.clientWidth-12,c.measureText(text).width+22);
  c.fillStyle='#171b23ed';c.fillRect(6,gl.clientHeight-32,width,26);
  c.fillStyle=p.demo?'#ffc179':'#d0e0f0';
  c.fillText(text,16,gl.clientHeight-15,width-20);
  image.toBlob(blob=>{
    if(!blob)return;
    const a=document.createElement('a');
    a.download='dnyanai-office-3d'+(p.demo?'-simulated':'')+(p.replay?'-replay':'')+'.png';
    a.href=URL.createObjectURL(blob);
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),1500);
  },'image/png');
}

/** A single render context for the lifetime of the tab. Data changes only sync
 * staff, placards and connections. Rebuild the floor on a catalog change. */
export function mountOffice(container:HTMLDivElement,initial:OfficeMapProps) {
  const canvas=document.createElement('canvas');
  const antialias=initial.quality==='High' || initial.quality==='Adaptive' && navigator.hardwareConcurrency>2;
  const gl=canvas.getContext('webgl2',{alpha:true,antialias,powerPreference:'high-performance'});
  if(!gl)throw Error('WebGL2 unavailable');
  const constrained=reducedDevice(gl);
  const renderer=new THREE.WebGLRenderer({canvas,context:gl,alpha:true,antialias});
  const hud=document.createElement('canvas');
  const scene=new THREE.Scene();
  const actors=new THREE.Group();
  const underlay=document.createElement('canvas');
  const cache=new FloorCache(underlay);
  const reduced=()=>props.quality==='Low' || props.quality==='Adaptive' && (constrained||ratio<.85);
  canvas.dataset.constrained=String(constrained);
  let smallBot:THREE.Group;
  const abort=new AbortController();
  const {signal}=abort;
  let props=initial, overlay:Overlay, camera:OfficeView, floor:Floor, furniture:Furniture, staff:Staff, bot:ReturnType<typeof buildDnyanHead>;
  let backdrop:THREE.CanvasTexture;
  let raf=0,last=0,time=0,revision='',ratio=Math.min(constrained?.85:1.5,window.devicePixelRatio||1);
  let width=0,height=0,visible=true,dirty=true,failed=false,disposed=false,frames=0,since=0,totalFrames=0;
  let observer:ResizeObserver,intersection:IntersectionObserver;
  let gaze=0, tilt=0;
  const reduce=window.matchMedia('(prefers-reduced-motion: reduce)');
  const motionPaused=()=>props.paused||reduce.matches;
  let pointer:{id:number; x:number;y:number;startX:number;startY:number;moved:boolean}|null=null;

  function halt(){
    if(raf)cancelAnimationFrame(raf);
    raf=0;
    last=0;frames=0;since=0;
    camera?.keys.clear();
    pointer=null;
  }
  function dispose(){
    if(disposed)return;
    disposed=true;
    halt();
    abort.abort();
    observer?.disconnect();
    intersection?.disconnect();
    if(props.actionRef.current===command)props.actionRef.current=null;
    camera?.dispose();
    staff?.dispose();
    cache.dispose();
    backdrop?.dispose();
    disposeTree(scene);
    renderer.dispose();
    renderer.forceContextLoss();
    underlay.remove();canvas.remove();hud.remove();
  }
  function fallback(){
    if(failed || disposed)return;
    failed=true;
    halt();
    props.onFallback('3D graphics unavailable. Showing the 2D office.');
  }
  function wake(){
    if(!raf && !disposed && !failed && visible && width>0 && height>0 && !document.hidden)raf=requestAnimationFrame(frame);
  }
  function invalidate(){dirty=true;wake()}
  function visibility(){
    if(document.hidden || !visible)halt();
    else invalidate();
  }

  function resize(){
    if(disposed)return;
    width=container.clientWidth;
    height=container.clientHeight;
    if(!width || !height){halt();return}
    const device=window.devicePixelRatio || 1;
    ratio=adaptRatio(props.quality,ratio,0,device,width*height);
    renderer.setPixelRatio(ratio);
    renderer.setSize(width,height,false);
    overlay.resize(width,height,Math.min(device,reduced()?1.25:2));
    camera.resize(width,height);
    if(floor)camera.sync(props,floor,staff,time,false);
    invalidate();
  }

  function stats(now:number){
    frames++;
    totalFrames++;
    if(!since)since=now;
    const elapsed=now-since;
    const data=canvas.dataset;
    data.frame=String(totalFrames);
    data.rigs=String(staff.workers.size);
    data.floor=cache.state;
    data.floorSize=cache.state==='full'?'':underlay.width+'x'+underlay.height;
    data.detail=smallBot.visible?'overview':'full';
    data.calls=String(renderer.info.render.calls+cache.extraCalls);
    data.triangles=String(renderer.info.render.triangles+cache.extraTriangles);
    data.geometries=String(renderer.info.memory.geometries);
    data.textures=String(renderer.info.memory.textures);
    data.dpr=ratio.toFixed(2);
    if(!data.fps)data.fps='0';
    if(elapsed>=1200){
      const fps=(frames-1)*1000/elapsed;
      data.fps=fps.toFixed(1);
      const next=adaptRatio(props.quality,ratio,fps,window.devicePixelRatio||1,width*height);
      if(!motionPaused() && Math.abs(next-ratio)>.039){
        const previous=reduced();
        ratio=next;
        renderer.setPixelRatio(ratio);
        if(previous!==reduced())overlay.resize(width,height,Math.min(window.devicePixelRatio||1,reduced()?1.25:2));
      }
      since=now; frames=1;
    }
  }

  function draw(dt:number,printing=false){
    const still=motionPaused();
    if(!still)time+=dt;
    const low=reduced();
    staff.animate(time,still?0:dt,camera.camera,low);
    camera.tick(floor,staff,time,dt,still);
    const cam=camera.camera;
    const room=props.teams.find(t=>t.id==='command');
    const theta=Math.atan2(cam.position.x,cam.position.z);
    const pitch=Math.atan2(cam.position.y-2.7,Math.hypot(cam.position.x,cam.position.z));
    const k=still||totalFrames===0?1:1-Math.exp(-dt*5);
    gaze+=Math.atan2(Math.sin(theta-gaze),Math.cos(theta-gaze))*k;
    tilt+=(clamp(pitch*.82,-.24,1.41)-tilt)*k;
    bot.head.rotation.set(-tilt+.014*Math.sin(1.3*time),gaze+.047*Math.sin(.8*time),.02*Math.cos(time),'YXZ');
    bot.head.position.y=2.67+.065*Math.sin(1.65*time);
    const blink=!still && time%5.7>5.53;
    bot.setFace(room?.blocked?'worried':room?.active?'focused':'neutral',[0,0],blink?1:0);
    const orthographic=cam===camera.ortho;
    const scale=cam.projectionMatrix.elements[5]*height*.5;
    const pixels=(position:THREE.Vector3)=>orthographic?scale:scale/Math.max(1,cam.position.distanceTo(position));
    const large=printing||props.quality==='High';
    const close=large || camera.visitor || pixels(camera.controls.target)>(low?48:32);
    furniture.detail(close);
    for(const {rig} of staff.workers.values())rig.detail(large || pixels(rig.mesh.position)>(low?49:32));
    bot.head.visible=large||pixels(bot.head.position)>(low?60:46);
    smallBot.visible=!bot.head.visible;
    if(smallBot.visible){
      smallBot.position.copy(bot.head.position);
      smallBot.quaternion.copy(bot.head.quaternion);
      smallBot.scale.copy(bot.head.scale);
    }
    cache.render(renderer,scene,cam,furniture,actors,!printing&&low&&!camera.animating&&!motionPaused(),staff);
    overlay.draw(cam,staff,time,camera.tourRoom);
  }

  function frame(now:number){
    raf=0;
    if(disposed||failed||!visible||document.hidden||!width||!height)return;
    const elapsed=now-last;
    if(!dirty && last && elapsed<(props.quality==='Low'?31:14)){wake();return}
    const dt=last?clamp(elapsed/1000,0,.09):1/60;
    last=now;
    dirty=false;
    try {
      draw(dt);
      stats(now);
    } catch {fallback();return}
    if(!motionPaused()||camera.animating||dirty)wake();
    else {last=0;frames=0;since=0}
  }

  function sync(p:OfficeMapProps){
    if(disposed||failed)return;
    try {
      const prior=props;
      props=p;
      if(prior.actionRef!==p.actionRef && prior.actionRef.current===command)prior.actionRef.current=null;
      p.actionRef.current=command;
      const key=JSON.stringify(p.teams.map(t=>[t.id,t.color,t.x,t.z]));
      const rebuild=key!==revision;
      if(rebuild){
        const next=makeFloor(p.teams);
        const fixtures=new Furniture(next,p.teams);
        if(furniture)disposeTree(furniture.group);
        if(staff){staff.dispose();staff.group.removeFromParent()}
        floor=next;
        furniture=fixtures;
        staff=new Staff();
        cache.invalidate();
        scene.add(furniture.group);
        actors.add(staff.group);
        revision=key;
      }
      staff.sync(floor,p,time,motionPaused());
      furniture.sync(p,staff);
      overlay.sync(p,floor,staff);
      camera.sync(p,floor,staff,time,rebuild);
      if(prior.quality!==p.quality)resize();
      if(prior.camera!==p.camera && camera.visitor)canvas.focus({preventScroll:true});
      invalidate();
    } catch {fallback()}
  }

  function command(action:OfficeAction){
    if(disposed||failed)return;
    if(action==='png'){
      // A synchronous high-detail render captures the full scene and the HUD,
      // independent of the adaptive preview resolution or stationary cache.
      const scale=adaptRatio('High',ratio,0,2,width*height);
      try{
        renderer.setPixelRatio(scale);
        overlay.resize(width,height,scale);
        draw(0,true);
        exportFrame(canvas,hud,props);
      }finally{
        renderer.setPixelRatio(ratio);
        overlay.resize(width,height,Math.min(window.devicePixelRatio||1,reduced()?1.25:2));
        invalidate();
      }
    }else{
      camera.action(action,floor,staff,time);
      invalidate();
    }
  }

  function key(code:string,held:boolean){
    if(!camera?.visitor||!moveKeys.has(code))return;
    if(held)camera.keys.add(code);else camera.keys.delete(code);
    invalidate();
  }
  function onKey(e:KeyboardEvent){
    if(e.metaKey||e.altKey||e.ctrlKey)return;
    const code=e.key.toLowerCase();
    if(code==='escape'){props.onCamera('orbit');return}
    if(code==='f'){props.onCamera(camera.visitor?'orbit':'first');return}
    if(camera.visitor&&moveKeys.has(code)){
      e.preventDefault();
      key(code,true);
      return;
    }
    if(code==='+' || code==='=')command('in');
    else if(code==='-')command('out');
    else if(code==='0')command('fit');
    else if(!camera.locked&&code.startsWith('arrow')){
      e.preventDefault();
      camera.manual();
      const left=code==='arrowleft'?1:code==='arrowright'?-1:0;
      const up=code==='arrowup'?1:code==='arrowdown'?-1:0;
      if(left)camera.controls.rotateLeft(.12*left);
      if(up)camera.controls.rotateUp(.1*up);
      invalidate();
    }
  }
  function local(e:PointerEvent){
    const rect=canvas.getBoundingClientRect();
    return {x:(e.clientX-rect.left)*width/rect.width,y:(e.clientY-rect.top)*height/rect.height};
  }
  function onDown(e:PointerEvent){
    if(!e.isPrimary){pointer=null;return}
    if(document.activeElement!==canvas)canvas.focus({preventScroll:true});
    pointer={id:e.pointerId,x:e.clientX,y:e.clientY,startX:e.clientX,startY:e.clientY,moved:false};
    if(camera.visitor)canvas.setPointerCapture(e.pointerId);
    overlay.hover(null,null);
    invalidate();
  }
  function onMove(e:PointerEvent){
    if(!floor)return;
    if(pointer){
      if(e.pointerId!==pointer.id)return;
      const dx=e.clientX-pointer.x,dy=e.clientY-pointer.y;
      if(!pointer.moved && Math.hypot(e.clientX-pointer.startX,e.clientY-pointer.startY)>4){
        pointer.moved=true;
        if(!camera.visitor && !camera.locked)camera.manual();
      }
      if(camera.visitor && pointer.moved)camera.look(-dx*.005,-dy*.005);
      pointer.x=e.clientX;pointer.y=e.clientY;
      canvas.style.cursor=camera.locked?'auto':'grabbing';
    }else if(e.pointerType!=='touch'){
      const xy=local(e),hit=overlay.pick(xy,camera.camera);
      overlay.hover(xy,hit);
      canvas.style.cursor=hit?'pointer':camera.locked?'auto':camera.visitor?'crosshair':'grab';
    }
    invalidate();
  }
  function onUp(e:PointerEvent){
    const down=pointer;pointer=null;
    if(!down || down.id!==e.pointerId || down.moved || e.button!==0)return;
    const hit=overlay.pick(local(e),camera.camera);
    if(hit?.kind==='agent')props.onAgent(hit.id);
    else if(hit?.kind==='edge')props.onEdge(hit.id);
    else if(hit?.kind==='team')props.onTeam(hit.id);
    canvas.style.cursor=hit?'pointer':'grab';
    invalidate();
  }

  try {
    const style='position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none';
    // WebGL readback is bottom-up. Flip its static layer in the compositor.
    underlay.style.cssText=style+';pointer-events:none;visibility:hidden;transform:scaleY(-1)';
    underlay.setAttribute('aria-hidden','true');
    canvas.style.cssText=style;
    hud.style.cssText=style+';pointer-events:none';
    canvas.tabIndex=0;
    canvas.setAttribute('aria-label','3D Team Office. Drag to orbit, right-drag to pan, scroll to zoom. F for walkthrough, arrows to navigate, 0 to fit.');
    canvas.setAttribute('role','application');
    canvas.setAttribute('aria-keyshortcuts','F ArrowUp ArrowDown ArrowLeft ArrowRight 0 Escape');
    hud.setAttribute('aria-hidden','true');
    container.append(underlay,canvas,hud);
    overlay=new Overlay(hud);
    camera=new OfficeView(canvas,invalidate);
    backdrop=background();
    scene.background=backdrop;
    const sky=new THREE.HemisphereLight('#f2f7ff','#848c9c',1.68);
    const keyLight=new THREE.DirectionalLight('#fff3dc',1.63);
    keyLight.position.set(-11,19,9);
    const rim=new THREE.DirectionalLight('#91caff',1.06);
    rim.position.set(9,8,-13);
    const warmth=new THREE.PointLight('#ff9b53',8.3,8,1.7);
    warmth.position.set(0,4.6,2.1);
    bot=buildDnyanHead();
    smallBot=coordinatorOverview(bot);
    bot.head.position.set(0,2.67,0);
    bot.head.scale.setScalar(1.38);
    actors.add(bot.head,smallBot);
    scene.add(sky,keyLight,rim,warmth,actors);
    canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();fallback()},{signal});
    canvas.addEventListener('pointerdown',onDown,{signal});
    canvas.addEventListener('pointermove',onMove,{signal});
    canvas.addEventListener('pointerup',onUp,{signal});
    canvas.addEventListener('pointercancel',()=>{pointer=null},{signal});
    canvas.addEventListener('pointerleave',()=>{overlay.hover(null,null);invalidate()},{signal});
    canvas.addEventListener('wheel',()=>{if(!camera.visitor)camera.manual()},{passive:true,signal});
    canvas.addEventListener('keydown',onKey,{signal});
    canvas.addEventListener('keyup',e=>key(e.key.toLowerCase(),false),{signal});
    canvas.addEventListener('blur',()=>camera.keys.clear(),{signal});
    canvas.addEventListener('dblclick',()=>{if(!camera.locked)command('fit')},{signal});
    document.addEventListener('visibilitychange',visibility,{signal});
    reduce.addEventListener('change',invalidate,{signal});
    window.addEventListener('resize',resize,{signal});
    observer=new ResizeObserver(resize);
    observer.observe(container);
    if(typeof IntersectionObserver!=='undefined'){
      intersection=new IntersectionObserver(entries=>{
        visible=!!entries[0]?.isIntersecting;
        visibility();
      });
      intersection.observe(container);
    }
    resize();
    sync(initial);
  }catch(error){dispose();throw error}
  return {sync,dispose,key};
}

