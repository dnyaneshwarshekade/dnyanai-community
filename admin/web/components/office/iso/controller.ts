import type {OfficeAction,OfficeMapProps} from '@/lib/officeMap';
import {drawOverlay, drawStatic, needsMotion, type Frame} from './draw';
import {advance, journey, type Journey} from './travel';
import {
  badges,camera,clamp,constrain,fitView,floorPlan,focusRooms,hitAt,inside,
  miniMap,turnView,zoomAt,type Hit,type Point,type View,
} from './geometry';

type Elements={
  viewport:HTMLDivElement;
  canvas:HTMLCanvasElement;
  controls:Map<string,HTMLDivElement>;
  tooltip:HTMLDivElement;
};
type Options=OfficeMapProps & {demo?:boolean};
type Listener=(hit:Hit)=>void;
type Motion={from:View;to:View;start:number};
const midpoint=(a:Point,b:Point)=>({x:(a.x+b.x)/2,y:(a.y+b.y)/2});
const distance=(a:Point,b:Point)=>Math.hypot(a.x-b.x,a.y-b.y);

export function pixelRatio(w:number,h:number,quality:Options['quality'],device:number){
  const limit=quality==='High'?2:quality==='Low'?1:1.65;
  // Two layers share this limit. An ultrawide high-DPI display must not allocate unbounded bitmaps.
  return Math.min(device||1,limit,Math.sqrt(6000000/(w*h)),8192/Math.max(w,h));
}

/** All DOM listeners, cached pixels and moving objects stay in this per-mount instance.
 * The parent owns evidence and selection. A user gesture here can only inspect those observations.
 */
export function mountOffice(elements:Elements,initial:Options,choose:Listener,showError:(text:string)=>void) {
  const {viewport,canvas,controls,tooltip}=elements;
  const base=document.createElement('canvas');
  const c=canvas.getContext('2d',{alpha:false});
  const background=base.getContext('2d',{alpha:false});
  if(!c || !background) throw Error('Canvas 2D is unavailable. Use the office directory or table.');
  let p=initial;
  let floor=floorPlan(p.teams,p.agents,p.edges,p.selectedAgent,0);
  let view=fitView(floor,0);
  let w=1,h=1,dpr=1;
  let frame:Frame;
  let motion:Motion|null=null;
  let trip:Journey|null=null;
  let clock=0,previous=0,frameCount=0;
  let hover:Hit|null=null;
  let expanded='';
  let dirty=true,changed=true,visible=true,disposed=false,raf=0;
  const reduced=window.matchMedia('(prefers-reduced-motion: reduce)');
  const image=new Image();
  let avatar:HTMLImageElement|null=null;
  image.onload=()=>{avatar=image;invalidate(true)};
  image.src='/mark.svg';
  document.fonts?.ready.then(()=>{if(!disposed)invalidate(true)});
  const playing=()=>!p.paused&&!reduced.matches;
  const onScreen=()=>!disposed && visible && !document.hidden && viewport.clientWidth>0 && viewport.clientHeight>0;
  const pointers=new Map<number,Point>();
  let dragged=false,miniDrag=false;
  let firstPoint:Point|null=null;

  function invalidate(staticLayer=false) {
    dirty ||= staticLayer;
    changed=true;
    if(!raf && onScreen()) raf=requestAnimationFrame(draw);
  }
  function layout(){
    const cam=camera(floor,view,w,h);
    const cards=p.labels?badges(floor,cam):[];
    frame={cam,floor,cards,selectedAgent:p.selectedAgent,selectedEdge:p.selectedEdge,selectedTeam:p.selectedTeam,
      labels:p.labels,connections:p.connections,hover,expanded,walker:trip?advance(trip,floor,0):null};
    // Align native keyboard targets with the painted nameplates. Panning does not trigger a React render.
    const byTeam=new Map(cards.map(b=>[b.room.team.id,b]));
    for(const [id,el] of controls) {
      const badge=byTeam.get(id);
      el.hidden=!badge;
      if(!badge)continue;
      el.style.transform='translate('+badge.x+'px,'+badge.y+'px)';
      el.style.width=badge.w+'px';
      el.style.height=badge.h+'px';
      el.style.setProperty('--toggle-width',badge.toggle+'px');
    }
    invalidate(true);
  }

  function resize(){
    const width=viewport.clientWidth,height=viewport.clientHeight;
    if(!width||!height)return;
    const ratio=pixelRatio(width,height,p.quality,window.devicePixelRatio);
    if(w===width&&h===height&&dpr===ratio&&frame)return;
    w=width;h=height;dpr=ratio;
    base.width=canvas.width=Math.max(1,Math.round(w*dpr));
    base.height=canvas.height=Math.max(1,Math.round(h*dpr));
    for(const ctx of [c,background])ctx.setTransform(canvas.width/w,0,0,canvas.height/h,0,0);
    clearHover();
    layout();
  }

  function paint(){
    if(!frame)return;
    if(dirty){
      drawStatic(background,frame,avatar);
      dirty=false;
    }
    c.drawImage(base,0,0,w,h);
    frame.hover=hover;frame.expanded=expanded;
    drawOverlay(c,frame,clock);
    canvas.dataset.frame=String(++frameCount);
    canvas.dataset.zoom=view.zoom.toFixed(3);
    canvas.dataset.turn=String(view.turn);
    canvas.dataset.agents=String(floor.rooms.reduce((n,r)=>n+r.seats.length+Number(!!r.coordinator),0));
    canvas.dataset.moving=frame.walker?'1':'0';
    changed=false;
  }

  function draw(now:number){
    raf=0;
    if(!onScreen())return;
    if(motion){
      const {from,to,start}=motion;
      const u=playing()?clamp((now-start)/260,0,1):1;
      const v=1-(1-u)**3;
      view={x:from.x+(to.x-from.x)*v,y:from.y+(to.y-from.y)*v,zoom:from.zoom+(to.zoom-from.zoom)*v,turn:to.turn};
      if(u===1)motion=null;
      layout();
    }
    const animate=playing()&&(!!trip||needsMotion(p));
    const limit=p.quality==='Low'?23:30;
    if(changed || (animate && now-previous>=1000/limit-1)){
      const dt=animate&&previous?clamp(now-previous,0,100)/1000:0;
      if(playing()&&p.replay)clock=Math.max(0,p.clock/1000);
      else clock+=dt;
      if(frame){
        frame.walker=trip?advance(trip,floor,dt):null;
        if(!frame.walker)trip=null;
      }
      previous=now;
      paint();
    }
    if(!raf&&(animate||motion))raf=requestAnimationFrame(draw);
  }
  function visibility() {
    if(!onScreen()){
      cancelAnimationFrame(raf);raf=0;
      trip=null;
      previous=0;
    }else {
      resize();
      invalidate();
    }
  }
  function motionChange(){
    if(!playing())trip=null;
    previous=0;
    invalidate();
  }

  function inspect(hit:Hit|null,pointer?:Point) {
    const same=hover?.kind===hit?.kind&&hover?.id===hit?.id;
    hover=hit;
    if(!same)invalidate();
    tooltip.hidden=!hit||!pointer;
    if(!hit||!pointer)return;
    tooltip.firstElementChild.textContent=hit.label;
    tooltip.lastElementChild.textContent=hit.detail;
    const x=clamp(pointer.x+15,5,w-tooltip.offsetWidth-5);
    const y=pointer.y>tooltip.offsetHeight+20?pointer.y-tooltip.offsetHeight-12:pointer.y+16;
    tooltip.style.transform='translate('+x+'px,'+clamp(y,5,h-tooltip.offsetHeight-5)+'px)';
  }
  function clearHover() {
    inspect(null);
    viewport.style.cursor=p.camera==='locked'?'default':'grab';
  }
  function setView(next:View,smooth=false){
    clearHover();
    const dest=constrain(floor.bounds,next);
    if(smooth && playing() && view.turn===dest.turn) {
      motion={from:view,to:dest,start:performance.now()};
      invalidate();
    }else{
      motion=null;
      view=dest;
      layout();
    }
  }
  function focus(ids:string[]){
    if(!frame || !ids.length)return;
    const selected=floor.rooms.filter(room=>ids.includes(room.team.id));
    if(selected.length)setView(focusRooms(frame.cam,selected),true);
  }
  function focusSelected(mode?:Options['camera']){
    const employee=p.agents.find(a=>a.id===p.selectedAgent);
    const taskTeams=p.agents.filter(a=>a.taskId===p.selectedTask).map(a=>a.teamId);
    const taskRooms=taskTeams.length?taskTeams:p.teams.filter(team=>team.tasks&&!team.dim).map(team=>team.id);
    if(mode==='task'&&p.selectedTask)return focus(taskRooms);
    if(mode==='employee'&&employee)return focus([employee.teamId]);
    if(p.selectedTeam)return focus([p.selectedTeam]);
    if(employee)return focus([employee.teamId]);
    if(p.selectedTask)return focus(taskRooms);
    setView(fitView(floor,view.turn),true);
  }
  function saveImage(){
    if(!frame)return;
    const output=document.createElement('canvas');
    const inset=34;
    output.width=canvas.width;
    output.height=canvas.height+Math.ceil(inset*dpr);
    const ctx=output.getContext('2d');
    if(!ctx){showError('Image capture unavailable.');return}
    ctx.setTransform(canvas.width/w,0,0,canvas.height/h,0,0);
    ctx.fillStyle='#12151a';ctx.fillRect(0,0,w,h+inset+1);
    const demo=p.demo||p.agents.some(a=>a.taskId.startsWith('TASK-DEMO-'));
    ctx.fillStyle='#ff984c';ctx.font='bold 12px system-ui';
    ctx.fillText((demo?'SIMULATED · ':'')+'DnyanAI Team Office · '+(p.replay?'Replay':'2D'),12,22);
    if(w>=540&&p.clock){
      ctx.fillStyle='#c2d4e8';ctx.textAlign='right';ctx.font='12px system-ui';
      ctx.fillText(new Date(p.clock).toLocaleString(),w-12,22);
    }
    ctx.translate(0,inset);
    const still={...frame,hover:null,expanded:''};
    drawStatic(ctx,still,avatar);
    drawOverlay(ctx,still,clock);
    output.toBlob(blob=>{
      if(disposed)return;
      if(!blob){showError('Image capture unavailable.');return}
      const anchor=document.createElement('a');
      anchor.href=URL.createObjectURL(blob);
      anchor.download=demo?'dnyanai-office-simulation.png':'dnyanai-team-office.png';
      anchor.click();
      setTimeout(()=>URL.revokeObjectURL(anchor.href),5000);
    },'image/png');
  }
  function action(name:OfficeAction){
    if(!frame)return;
    if(name==='png'){ saveImage(); return }
    if(name==='team'){focusSelected();return}
    if(name==='fit'){setView(fitView(floor,view.turn),true);return}
    if(name==='in'||name==='out'){
      setView(zoomAt(frame.cam,{x:w/2,y:h/2},name==='in'?1.28:1/1.28),true);
      return;
    }
    const next=name==='reset'?0:(view.turn+1)%4;
    trip=null;
    floor=floorPlan(p.teams,p.agents,p.edges,p.selectedAgent,next);
    setView(name==='rotate' && view.zoom>1?turnView(view):fitView(floor,next));
  }

  function point(e:MouseEvent) {
    const b=viewport.getBoundingClientRect();
    return {x:(e.clientX-b.left)*w/(b.width||1),y:(e.clientY-b.top)*h/(b.height||1)};
  }
  function hit(pos:Point){
    return hitAt(floor,frame.cam,frame.cards,p.connections,pos,frame.walker);
  }
  function panMini(pos:Point) {
    const mini=miniMap(floor,frame.cam);
    const zoom=view.zoom<=1?2.15:view.zoom;
    setView({...view,...mini.inverse(pos),zoom});
  }
  function down(e:PointerEvent) {
    if(!frame || e.button!==0 || pointers.size>=2)return;
    const pos=point(e);
    viewport.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId,pos);
    motion=null;
    if(pointers.size===1){
      firstPoint=pos;
      dragged=false;
      miniDrag=inside(pos,miniMap(floor,frame.cam).box);
      if(miniDrag && p.camera!=='locked')panMini(pos);
    }else{
      dragged=true;
      miniDrag=false;
    }
    clearHover();
    if(p.camera!=='locked') viewport.style.cursor='grabbing';
  }
  function move(e:PointerEvent){
    if(!frame)return;
    const pos=point(e);
    const prev=pointers.get(e.pointerId);
    if(!prev){
      if(e.pointerType==='touch'||pointers.size)return;
      const onMini=inside(pos,miniMap(floor,frame.cam).box);
      const target=onMini?null:hit(pos);
      inspect(target,pos);
      viewport.style.cursor=target?'pointer':p.camera==='locked'?'default':onMini?'crosshair':'grab';
      return;
    }
    pointers.set(e.pointerId,pos);
    if(firstPoint && distance(firstPoint,pos)>4)dragged=true;
    if(!dragged || p.camera==='locked')return;
    if(miniDrag){panMini(pos);return}
    if(pointers.size===2){
      const other=Array.from(pointers).find(([id])=>id!==e.pointerId)[1];
      const old=midpoint(prev,other),next=midpoint(pos,other);
      const zoomed=zoomAt(frame.cam,old,distance(pos,other)/Math.max(1,distance(prev,other)));
      const scale=zoomed.zoom*frame.cam.fit;
      setView({...zoomed,x:zoomed.x+(old.x-next.x)/scale,y:zoomed.y+(old.y-next.y)/scale});
    } else {
      setView({...view,x:view.x+(prev.x-pos.x)/frame.cam.scale,y:view.y+(prev.y-pos.y)/frame.cam.scale});
    }
    viewport.style.cursor='grabbing';
  }
  function end(e:PointerEvent){
    if(!pointers.delete(e.pointerId))return;
    if(e.type!=='pointerup')dragged=true;
    if(!pointers.size){
      clearHover();
      if(!dragged && !miniDrag && frame){
        const target=hit(point(e));
        if(target)choose(target);
      }
      firstPoint=null;
    }
  }
  function leave(){
    if(!pointers.size)clearHover();
  }
  function doubleClick(e:MouseEvent){
    if(!frame || p.camera==='locked')return;
    const pos=point(e);
    if(inside(pos,miniMap(floor,frame.cam).box))return;
    const chosen=hit(pos);
    if(chosen?.kind==='team')focus([chosen.id]);
    else if(chosen?.kind==='agent')focus([p.agents.find(a=>a.id===chosen.id)?.teamId]);
    else if(!chosen)action('fit');
  }
  function wheel(e:WheelEvent){
    if(!frame || p.camera==='locked')return;
    e.preventDefault();
    const pixels=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?h:1);
    const ratio=Math.exp(-clamp(pixels,-145,145)*.0023);
    setView(zoomAt(frame.cam,point(e),ratio));
  }
  function key(e:KeyboardEvent){
    if(!frame || e.ctrlKey || e.metaKey || e.altKey || p.camera==='locked')return;
    const shortcut:Record<string,OfficeAction>={'+':'in','=':'in','-':'out','0':'fit','r':'rotate','R':'rotate'};
    const steps:Record<string,number[]>={ArrowUp:[0,-1],ArrowDown:[0,1],ArrowLeft:[-1,0],ArrowRight:[1,0]};
    if(shortcut[e.key])action(shortcut[e.key]);
    else if(steps[e.key]){
      const [x,y]=steps[e.key];
      setView({...view,x:view.x+x*48/frame.cam.scale,y:view.y+y*48/frame.cam.scale});
    } else return;
    e.preventDefault();e.stopPropagation();
  }
  function update(next:Options,room:string){
    const old=p,before=floor;
    p=next;
    const changedPlan=p.teams!==old.teams || p.agents!==old.agents || p.edges!==old.edges || p.selectedAgent!==old.selectedAgent;
    if(changedPlan){
      floor=floorPlan(p.teams,p.agents,p.edges,p.selectedAgent,view.turn);
      if(view.zoom===1&&!motion)view=fitView(floor,view.turn);
      clearHover();
    }
    // A move can only start at a new, recorded handoff. A paused scene,
    // rewind, filtered roster or off-screen change settles directly at its desk.
    const route=playing()&&onScreen()?journey(before,floor,old,p,trip):null;
    if(route!==trip)previous=0;
    trip=route;
    expanded=room;
    if(p.quality!==old.quality)resize();
    if(changedPlan || p.labels!==old.labels || p.connections!==old.connections ||
      p.selectedTeam!==old.selectedTeam || p.selectedEdge!==old.selectedEdge)layout();
    else invalidate();
    if((p.camera==='employee'||p.camera==='task'||p.camera==='department') &&
      (old.camera!==p.camera || old.selectedAgent!==p.selectedAgent || old.selectedTeam!==p.selectedTeam ||
        old.selectedTask!==p.selectedTask || (p.camera==='employee' && old.agents.find(a=>a.id===p.selectedAgent)?.teamId !== p.agents.find(a=>a.id===p.selectedAgent)?.teamId)))focusSelected(p.camera);
    if(p.camera==='locked'&&old.camera!=='locked')motion=null;
    if(p.camera==='overview'&&old.camera!==p.camera)action('fit');
  }
  const sizeObserver=typeof ResizeObserver!=='undefined'?new ResizeObserver(resize):null;
  const visibleObserver=typeof IntersectionObserver!=='undefined'?new IntersectionObserver(rows=>{
    visible=rows[0]?.isIntersecting??true;
    visibility();
  }):null;
  sizeObserver?.observe(viewport);
  visibleObserver?.observe(viewport);
  window.addEventListener('resize',resize);
  document.addEventListener('visibilitychange',visibility);
  reduced.addEventListener('change',motionChange);
  viewport.addEventListener('pointerdown',down);
  viewport.addEventListener('pointermove',move);
  viewport.addEventListener('pointerup',end);
  viewport.addEventListener('pointercancel',end);
  viewport.addEventListener('lostpointercapture',end);
  viewport.addEventListener('pointerleave',leave);
  viewport.addEventListener('dblclick',doubleClick);
  viewport.addEventListener('wheel',wheel,{passive:false});
  viewport.addEventListener('keydown',key);
  resize();
  if(['employee','department','task'].includes(p.camera))focusSelected(p.camera);
  return {action,update,focus,
    dispose(){
      disposed=true;cancelAnimationFrame(raf);
      sizeObserver?.disconnect();visibleObserver?.disconnect();
      window.removeEventListener('resize',resize);
      document.removeEventListener('visibilitychange',visibility);
      reduced.removeEventListener('change',motionChange);
      viewport.removeEventListener('pointerdown',down);
      viewport.removeEventListener('pointermove',move);
      viewport.removeEventListener('pointerup',end);
      viewport.removeEventListener('pointercancel',end);
      viewport.removeEventListener('lostpointercapture',end);
      viewport.removeEventListener('pointerleave',leave);
      viewport.removeEventListener('dblclick',doubleClick);
      viewport.removeEventListener('wheel',wheel);
      viewport.removeEventListener('keydown',key);
      image.onload=null;avatar=null;
      base.width=base.height=0;
      canvas.width=canvas.height=0;
    }
  };
}
