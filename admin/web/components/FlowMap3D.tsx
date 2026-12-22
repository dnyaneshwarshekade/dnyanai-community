'use client';
// Orbital Flow 3D connection map (Three.js): 3D Host/Agent Core → 3D Category Cards → Curved 3D Arc of Nodes + Live Photons → Frosted Inspector.
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { flowOverview, trailOpacity, direction, heat, placeLabels, sceneTools } from './mapScene';
import type { MapControls } from './MapTools';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { buildDnyanHead, type Emotion } from './DnyanBot3D';
import { FlowShell, useFlowState } from './FlowInspector';
import { clipLabel, isLiveStatus, type FlowCategory, type FlowItem } from '@/lib/flowMap';

type Props = {
  tracing?:boolean; historyMode?:boolean;
  tools:MapControls;
  agents: any[];
  targets: any[];
  links: any[];
  feed: any[];
  selected: string | null;
  focus: string | null;
  onSelect: (id: string | null) => void;
  onFocus: (id: string | null) => void;
  onOpenTimeline: (id: string) => void;
  hostLabel?: string;
  quota?: { pct: number; label: string; tone: string } | null;
};

const BRAND = '#f97316';

const KIND_COLOR: Record<string, string> = {
  aws: '#fbbf24', server: '#60a5fa', mcp: '#b19cf9', web: '#2dd4bf', files: '#94a3b8', git: '#f472b6', shell: '#a1a1aa',
  docker: '#38bdf8', db: '#a3e635', whatsapp: '#4ade80', human: '#fb7185', agent: '#c084fc', t3: '#fb923c', skill: '#facc15', service: '#818cf8',
};

const TAU = Math.PI * 2;
const reduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0) / 4294967295; };

let glowTex: THREE.Texture | null = null;
function getGlowTex() {
  if (glowTex) return glowTex;
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  r.addColorStop(0, 'rgba(255,255,255,1)');
  r.addColorStop(0.28, 'rgba(255,255,255,.55)');
  r.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = r; g.fillRect(0, 0, 128, 128);
  glowTex = new THREE.CanvasTexture(c);
  glowTex.colorSpace = THREE.SRGBColorSpace;
  return glowTex;
}

function makeGlowSprite(color: string, scale: number, opacity = 0.7) {
  const s = new THREE.Sprite(new THREE.SpriteMaterial({
    map: getGlowTex(), color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  s.scale.setScalar(scale);
  return s;
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

function makeCategoryTexture(cat: FlowCategory, selected: boolean) {
  const c = document.createElement('canvas');
  c.width = 420; c.height = 144;
  const g = c.getContext('2d')!;
  const accent = KIND_COLOR[cat.kind] || '#94a3b8';

  roundRect(g, 4, 4, 412, 136, 22);
  const grad = g.createLinearGradient(0, 0, 420, 144);
  grad.addColorStop(0, selected ? 'rgba(38, 50, 68, 0.96)' : 'rgba(20, 29, 42, 0.92)');
  grad.addColorStop(1, selected ? 'rgba(18, 26, 38, 0.98)' : 'rgba(10, 16, 24, 0.96)');
  g.fillStyle = grad;
  g.fill();

  g.lineWidth = selected ? 4 : 2;
  g.strokeStyle = selected ? 'rgba(254, 240, 138, 0.92)' : 'rgba(148, 163, 184, 0.34)';
  g.stroke();

  g.fillStyle = accent;
  g.beginPath();
  g.arc(34, 48, 9, 0, TAU);
  g.fill();

  g.fillStyle = '#f8fafc';
  g.font = '700 44px "Open Sans", system-ui, sans-serif';
  g.textBaseline = 'middle';
  g.fillText(String(cat.count), 56, 48);

  if (cat.liveCount > 0) {
    g.fillStyle = '#4ade80';
    g.beginPath();
    g.arc(386, 42, 8, 0, TAU);
    g.fill();
  }

  g.fillStyle = selected ? '#e2e8f0' : '#94a3b8';
  g.font = '600 25px "Open Sans", system-ui, sans-serif';
  g.fillText(clipLabel(cat.label, 22), 26, 102);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function makeItemSprite(it: FlowItem, selected: boolean) {
  const c = document.createElement('canvas');
  c.width = 480; c.height = 96;
  const g = c.getContext('2d')!;
  const statusColors:Record<string,string>={working:'#34d399',thinking:'#60a5fa',done:'#2dd4bf',asking:'#fbbf24',failed:'#ef4444',idle:'#94a3b8'};
  const accent = it.itemType==='agent' ? statusColors[it.status] || '#94a3b8' : it.risk ? '#fbbf24' : KIND_COLOR[it.kind] || '#94a3b8';

  roundRect(g, 3, 6, 474, 84, 42);
  g.fillStyle = selected ? 'rgba(28, 40, 56, 0.94)' : 'rgba(11, 16, 24, 0.78)';
  g.fill();
  g.lineWidth = selected ? 3 : 1.5;
  g.strokeStyle = selected ? 'rgba(253, 224, 71, 0.85)' : 'rgba(148, 163, 184, 0.25)';
  g.stroke();

  g.fillStyle = accent;
  g.beginPath();
  g.arc(32, 48, 8, 0, TAU);
  g.fill();

  g.fillStyle = selected ? '#ffffff' : '#e2e8f0';
  g.font = '600 25px "Open Sans", system-ui, sans-serif';
  g.textBaseline = 'middle';
  g.fillText(clipLabel(it.label, 24), 54, 34);

  g.fillStyle = selected ? '#cbd5e1' : '#64748b';
  g.font = '500 19px "Open Sans", system-ui, sans-serif';
  g.fillText(clipLabel(it.subtitle, 30), 54, 65);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
  sp.scale.set(4.1, 0.82, 1);
  return sp;
}

function makeTextSprite(text: string, color = '#e2e8f0') {
  const c = document.createElement('canvas');
  const g = c.getContext('2d')!;
  g.font = '700 26px "Open Sans", system-ui, sans-serif';
  const w = Math.ceil(g.measureText(text).width) + 24;
  const h = 44;
  c.width = w * 2; c.height = h * 2;
  g.scale(2, 2);
  g.font = '700 26px "Open Sans", system-ui, sans-serif';
  g.textBaseline = 'middle';
  g.fillStyle = color;
  g.fillText(text, 12, h / 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
  s.scale.set(w * 0.015, h * 0.015, 1);
  return s;
}

function disposeGroup(group: THREE.Group) {
  group.traverse((o: any) => {
    o.geometry?.dispose?.();
    const m = o.material;
    (Array.isArray(m) ? m : m ? [m] : []).forEach((x: any) => {
      if(!x.map?.userData.cached) x.map?.dispose?.();
      x.dispose?.();
    });
  });
  while (group.children.length) group.remove(group.children[0]);
}

const HERO_POS = new THREE.Vector3(1.1, 1.8, 15.8);
const HERO_TARGET = new THREE.Vector3(0.4, 0, 0);

export default function FlowMap3D({
  agents,
  targets,
  links,
  feed,
  selected,
  focus,
  onSelect,
  onFocus,
  onOpenTimeline,
  historyMode,tracing,
  hostLabel = 'localhost',
  quota = null, tools,
}: Props) {
  const mini=useRef<HTMLCanvasElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [fail, setFail] = useState('');
  const [camMoved, setCamMoved] = useState(false);

  const flow = useFlowState({ tracing,agents, targets, links, feed, selected, focus });
  const { categories, activeCategory, paged, itemId, setItemId, hoverId, setHoverId, selectCategory } = flow;
  const visibleItems = paged.items;
  const selectedAgent = selected ? agents.find(a => a.threadId === selected) : null;
  const anyLive = agents.some(a => isLiveStatus(a.status));

  const stateRef = useRef<any>(null);
  const propsRef = useRef({ agents, selected, anyLive, tools });
  propsRef.current = { agents, selected, anyLive, tools };
  const handlersRef = useRef({ onSelect, selectCategory, setItemId, setHoverId });
  handlersRef.current = { onSelect, selectCategory, setItemId, setHoverId };

  // Init WebGL scene once
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    } catch {
      setFail('WebGL is unavailable in this browser. Switch to Flow 2D.');
      return;
    }
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.className = 'q3d-canvas';
    el.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x06090e, 0.016);
    const camera = new THREE.PerspectiveCamera(46, 1, 0.1, 200);
    camera.position.copy(HERO_POS);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(HERO_TARGET);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 6.5;
    controls.maxDistance = 34;
    controls.maxPolarAngle = Math.PI * 0.85;
    controls.update();

    scene.add(new THREE.AmbientLight(0xffffff, 0.58));
    const dir = new THREE.DirectionalLight(0xffffff, 1.1);
    dir.position.set(6, 14, 14);
    scene.add(dir);
    const coreFill = new THREE.HemisphereLight(0xfff7ed, 0x1e293b, 0.65);
    scene.add(coreFill);
    const coreLight = new THREE.PointLight(BRAND, 26, 26, 1.5);
    coreLight.position.set(-5.2, 1.6, 2.2);
    scene.add(coreLight);

    // Subtle background stars
    const starGeo = new THREE.BufferGeometry();
    const starPos = new Float32Array(550 * 3);
    for (let i = 0; i < 550; i++) {
      starPos[i * 3] = (hash('x' + i) - 0.5) * 60;
      starPos[i * 3 + 1] = (hash('y' + i) - 0.5) * 40;
      starPos[i * 3 + 2] = -6 - hash('z' + i) * 32;
    }
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    const stars = new THREE.Points(starGeo, new THREE.PointsMaterial({ color: 0x94a3b8, size: 0.14, transparent: true, opacity: 0.55 }));
    scene.add(stars);

    // Left Orbital Core (DnyanBot3D avatar + rings matching QuantumMap3D)
    const coreGroup = new THREE.Group();
    coreGroup.position.set(-6.6, 0, 0);
    scene.add(coreGroup);
    coreGroup.add(makeGlowSprite(BRAND, 7.2, 0.28));
    const dnyan = buildDnyanHead();
    dnyan.setFace('neutral', [0.15, 0.05], 0, 0);
    const headWrap = new THREE.Group();
    headWrap.add(dnyan.head);
    headWrap.scale.setScalar(0.95);
    headWrap.rotation.y = 0.34;
    coreGroup.add(headWrap);
    const ringMat1 = new THREE.MeshBasicMaterial({ color: BRAND, transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false });
    const ring1 = new THREE.Mesh(new THREE.TorusGeometry(2.05, 0.032, 8, 80), ringMat1);
    ring1.rotation.x = Math.PI / 2.4;
    coreGroup.add(ring1);
    const ring2 = new THREE.Mesh(new THREE.TorusGeometry(2.38, 0.024, 8, 80), ringMat1);
    ring2.rotation.y = Math.PI / 3;
    coreGroup.add(ring2);
    const coreHit = new THREE.Mesh(new THREE.SphereGeometry(1.7, 16, 12), new THREE.MeshBasicMaterial({ visible: false }));
    coreHit.userData = { kind: 'core' };
    coreGroup.add(coreHit);

    const dynamicGroup = new THREE.Group();
    scene.add(dynamicGroup);
    const coreLabelGroup = new THREE.Group();
    coreGroup.add(coreLabelGroup);

    const state = {
      miniAt:0,moved:false,visible:true,fit:()=>{}, signature:'',
      items:new Map<string,any>(), textures:new Map<string,THREE.Texture>(),
      renderer, scene, camera, controls, coreGroup, coreLabelGroup, dynamicGroup, ring1, ring2, ringMat1,
      pick: [coreHit] as THREE.Object3D[],
      coreHit,
      photons: [] as { mesh: THREE.Mesh; curve: THREE.CubicBezierCurve3; speed: number; offset: number }[],
      anchorGlow: null as THREE.Sprite | null,
      hoverKey: null as string | null,
      blinkAt: 0,
      nextBlink: 0,
    };
    stateRef.current = state;

    const fit = () => {
      const bounds = new THREE.Box3().setFromObject(dynamicGroup);
      bounds.expandByPoint(new THREE.Vector3(-9.3,-3,-2.5));
      bounds.expandByPoint(new THREE.Vector3(1,3,2.5));
      for(const {sp} of state.items.values()) bounds.expandByPoint(sp.position.clone().add(new THREE.Vector3(2.1,0,0)));
      const half=bounds.getSize(new THREE.Vector3()).multiplyScalar(.5);
      const center=bounds.getCenter(new THREE.Vector3());
      const dist=half.z+1.12*Math.max(half.x/camera.aspect,half.y)/Math.tan(camera.fov*Math.PI/360);
      controls.maxDistance=Math.max(34,dist*1.8);
      camera.far=Math.max(200,dist*3);camera.updateProjectionMatrix();
      controls.target.copy(center);camera.position.copy(center).add(new THREE.Vector3(0,0,dist));
      controls.update();state.moved=false;setCamMoved(false);
    };
    state.fit=fit;
    const moved=()=>{state.moved=true;setCamMoved(true)};
    const quality=sceneTools('flow',tools,renderer,scene,camera,controls,fit,moved);
    const observer=new IntersectionObserver(([entry])=>{state.visible=entry.isIntersecting});
    observer.observe(el);
    const resize = () => {
      const w = el.clientWidth, h = el.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      if(!state.moved && !propsRef.current.tools.options.locked) fit();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();

    controls.addEventListener('start', moved);

    const ray = new THREE.Raycaster();
    const ptr = new THREE.Vector2();
    let downPt: { x: number; y: number } | null = null;

    const hitAt = (ev: PointerEvent) => {
      const r = renderer.domElement.getBoundingClientRect();
      ptr.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ptr, camera);
      const hits = ray.intersectObjects(state.pick, false);
      return hits.find(h=>h.object.visible)?.object?.userData || null;
    };

    const onDown = (ev: PointerEvent) => { downPt = { x: ev.clientX, y: ev.clientY }; };
    const onMove = (ev: PointerEvent) => {
      const h = hitAt(ev);
      renderer.domElement.style.cursor = h ? 'pointer' : 'grab';
      const nextHover = h?.kind === 'item' ? h.id : null;
      if (nextHover !== state.hoverKey) {
        state.hoverKey = nextHover;
        handlersRef.current.setHoverId(nextHover);
      }
    };
    const onUp = (ev: PointerEvent) => {
      if (!downPt) return;
      const dist = Math.hypot(ev.clientX - downPt.x, ev.clientY - downPt.y);
      downPt = null;
      if (dist > 6) return;
      const h = hitAt(ev);
      if (!h) return;
      if (h.kind === 'core') handlersRef.current.onSelect(null);
      else if (h.kind === 'cat') handlersRef.current.selectCategory(h.id);
      else if (h.kind === 'item') handlersRef.current.setItemId(h.id);
    };
    const onDbl = (ev:MouseEvent) => {
      if(!propsRef.current.tools.options.locked && !hitAt(ev as PointerEvent)) fit();
    };
    const leave=()=>{state.hoverKey=null;handlersRef.current.setHoverId(null);downPt=null};
    renderer.domElement.addEventListener('pointerleave',leave);
    renderer.domElement.addEventListener('pointercancel',leave);
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointermove', onMove);
    renderer.domElement.addEventListener('pointerup', onUp);
    renderer.domElement.addEventListener('dblclick', onDbl);

    let raf = 0;
    let prev = performance.now();

    const tick = (t: number) => {
      raf = requestAnimationFrame(tick);
      if(!state.visible || document.hidden){prev=t;return;}
      const opt=propsRef.current.tools.options;
      const still=reduced() || opt.paused || !opt.effects;
      quality(opt.quality);
      stars.visible=opt.effects;
      controls.enabled=!opt.locked;
      controls.enableDamping=!still;
      const dt = Math.min(0.05, (t - prev) / 1000);
      prev = t;
      const sec = t * 0.001;
      if (!still) {
        ring1.rotation.z = sec * 0.35;
        ring2.rotation.z = -sec * 0.25;
        // Turn Dnyan's head smoothly toward the camera / right flow tree + animate face & antennae (like QuantumMap3D)
        const targetYaw = Math.max(-0.55, Math.min(0.85, Math.atan2(camera.position.x - coreGroup.position.x, camera.position.z - coreGroup.position.z) * 0.65));
        const targetPitch = Math.max(-0.3, Math.min(0.3, (camera.position.y - coreGroup.position.y) * 0.03));
        let d = targetYaw - headWrap.rotation.y;
        d = Math.atan2(Math.sin(d), Math.cos(d));
        headWrap.rotation.y += d * Math.min(1, dt * 3.0);
        headWrap.rotation.x += (-targetPitch - headWrap.rotation.x) * Math.min(1, dt * 3.0);
        for (const p of state.photons) {
          const u = (sec * p.speed + p.offset) % 1;
          p.mesh.position.copy(p.curve.getPointAt(u));
        }
        if (state.anchorGlow) {
          const s = 1.65 + Math.sin(sec * 3.2) * 0.22;
          state.anchorGlow.scale.setScalar(s);
        }
      }
      const P = propsRef.current;
      const ag: any[] = P.agents || [];
      const emo: Emotion = ag.some(a => a.asking?.length)
        ? 'surprised'
        : ag.some(a => a.status === 'failed') && !P.anyLive
          ? 'worried'
          : P.selected
            ? 'happy'
            : P.anyLive
              ? (Math.floor(sec / 9) % 3 === 2 ? 'happy' : 'focused')
              : 'neutral';
      const now = performance.now();
      if (!still && now > state.nextBlink) {
        state.blinkAt = now;
        state.nextBlink = now + 2200 + Math.random() * 3600;
      }
      if(!still)dnyan.setFace(emo, [Math.max(-0.8, Math.min(0.8, (headWrap.rotation.y - 0.2) * 0.8)), 0.08], now - state.blinkAt < 130 ? 1 : 0, 0);
      dnyan.antennae.forEach((a, i) => {
        a.rotation.z = (i ? 1 : -1) * -0.32 + (still ? 0 : Math.sin(sec * 2.2 + i) * 0.06);
      });
      if(!opt.locked)controls.update();
      if(mini.current && state.moved && t-state.miniAt>150){
        state.miniAt=t;flowOverview(mini.current,state.items,state.pick,controls);
      }
      for(const item of state.items.values()){
        if(opt.trails && !item.active && !item.it.live)item.splineMat.opacity=trailOpacity(item.it.lastAt,propsRef.current.tools.clock);
      }
      for(const obj of state.pick)if(obj.userData.kind==='cat')obj.quaternion.copy(camera.quaternion);
      const labels:THREE.Sprite[]=[];
      for(const {sp,active,it} of state.items.values()){
        sp.visible=active || opt.labels==='Detailed' || it.live || (opt.labels==='Auto' && camera.position.distanceTo(sp.position)<36);
        if(sp.visible) active?labels.unshift(sp):labels.push(sp);
      }
      placeLabels(camera,labels);
      renderer.render(scene, camera);
    };
    tick(performance.now());

    return () => {
      cancelAnimationFrame(raf);
      tools.camera.current=null;
      observer.disconnect();ro.disconnect();
      renderer.domElement.removeEventListener('pointerleave',leave);
      renderer.domElement.removeEventListener('pointercancel',leave);
      state.textures.forEach(tex=>tex.dispose());
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointermove', onMove);
      renderer.domElement.removeEventListener('pointerup', onUp);
      renderer.domElement.removeEventListener('dblclick', onDbl);
      disposeGroup(dynamicGroup);
      disposeGroup(coreLabelGroup);
      controls.dispose();
      scene.traverse((o: any) => {
        o.geometry?.dispose?.();
        const m = o.material;
        (Array.isArray(m) ? m : m ? [m] : []).forEach((x: any) => { x.map?.dispose?.(); x.dispose?.(); });
      });
      renderer.dispose();
      renderer.domElement.remove();
      stateRef.current = null;
    };
  }, []);

  // Rebuild dynamic 3D nodes & Bezier curves when graph/selection updates
  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;

    const signature=JSON.stringify([categories.map(c=>[c.id,c.label,c.count,c.liveCount,c.totalCalls]),activeCategory?.id,visibleItems,selectedAgent?.title,hostLabel,anyLive,tools.options.heat,tools.options.trails]);
    if(st.signature===signature) return;
    st.signature=signature;
    st.items.clear();
    const keep=new Set<string>();
    const texture=(key:string,create:()=>THREE.Texture)=>{
      keep.add(key);
      if(!st.textures.has(key)){
        const tex=create();tex.userData.cached=true;st.textures.set(key,tex);
      }
      return st.textures.get(key);
    };
    disposeGroup(st.coreLabelGroup);
    const coreText = selectedAgent ? clipLabel(selectedAgent.title, 18) : hostLabel;
    const lbl = makeTextSprite(coreText, anyLive ? '#fdba74' : '#cbd5e1');
    lbl.position.set(0, -2.65, 0);
    st.coreLabelGroup.add(lbl);

    disposeGroup(st.dynamicGroup);
    st.pick = [st.coreHit];
    st.photons = [];
    st.anchorGlow = null;

    const nCat = categories.length;
    const catSpread = Math.max(2.2, (nCat - 1) * 1.18);
    const catOriginX = -2.15;
    const coreOut = new THREE.Vector3(-4.25, 0, 0);

    const catAnchors = new Map<string, THREE.Vector3>();
    categories.forEach((cat, i) => {
      const t = nCat <= 1 ? 0.5 : i / (nCat - 1);
      const y = (0.5 - t) * catSpread;
      const isSel = activeCategory?.id === cat.id;
      const z = (isSel ? 0.72 : 0.15) - Math.abs(t - 0.5) * 0.55;

      const cardGeo = new THREE.BoxGeometry(2.65, 0.92, 0.16);
      const tex = texture(JSON.stringify([cat.id,cat.label,cat.count,cat.liveCount,cat.totalCalls,isSel]),()=>makeCategoryTexture(cat,isSel));
      const sideMat = new THREE.MeshStandardMaterial({
        color: isSel ? '#334155' : '#111827',
        roughness: 0.45,
        metalness: 0.25,
      });
      const frontMat = new THREE.MeshBasicMaterial({ map: tex, transparent: true });
      const mesh = new THREE.Mesh(cardGeo, [sideMat, sideMat, sideMat, sideMat, frontMat, sideMat]);
      mesh.position.set(catOriginX, y, z);
      mesh.userData = { kind: 'cat', id: cat.id };
      st.dynamicGroup.add(mesh);
      st.pick.push(mesh);

      const catIn = new THREE.Vector3(catOriginX - 1.32, y, z);
      const coreCurve = new THREE.CubicBezierCurve3(
        coreOut,
        new THREE.Vector3(-3.9, 0, coreOut.z),
        new THREE.Vector3(-3.3, y, z),
        catIn,
      );
      const lineGeo = new THREE.BufferGeometry().setFromPoints(coreCurve.getPoints(28));
      const lineMat = new THREE.LineBasicMaterial({
        color: isSel ? '#f8fafc' : '#64748b',
        transparent: true,
        opacity: isSel ? 0.85 : cat.liveCount > 0 ? 0.42 : 0.24,
      });
      st.dynamicGroup.add(new THREE.Line(lineGeo, lineMat),direction(coreCurve,lineMat.color,.17));

      catAnchors.set(cat.id, new THREE.Vector3(catOriginX + 1.36, y, z));
    });

    if (activeCategory && visibleItems.length) {
      const anchor = catAnchors.get(activeCategory.id);
      if (anchor) {
        const anchorOrb = new THREE.Mesh(
          new THREE.SphereGeometry(0.11, 16, 12),
          new THREE.MeshBasicMaterial({ color: '#fef08a' }),
        );
        anchorOrb.position.copy(anchor);
        st.dynamicGroup.add(anchorOrb);
        const aGlow = makeGlowSprite('#fb923c', 1.65, 0.85);
        aGlow.position.copy(anchor);
        st.dynamicGroup.add(aGlow);
        st.anchorGlow = aGlow;

        const nIt = visibleItems.length;
        const ySpan = Math.max(3.2,(nIt-1)*1.1);
        const maxCount=Math.max(1,...visibleItems.map(it=>it.count));
        const baseX = 2.45;
        const bulgeX = nIt <= 2 ? 0.45 : 1.05;

        visibleItems.forEach((it, idx) => {
          const t = nIt <= 1 ? 0.5 : idx / (nIt - 1);
          const y = (0.5 - t) * ySpan;
          const arc = 1 - Math.pow((t - 0.5) * 2, 2);
          const x = baseX + bulgeX * arc;
          const z = 1.3 + arc * 0.9;

          const col = tools.options.heat ? '#'+heat(it.count,maxCount).getHexString() : it.status==='failed'?'#ef4444':it.risk ? '#fbbf24' : KIND_COLOR[it.kind] || '#94a3b8';

          const orb = new THREE.Mesh(
            new THREE.SphereGeometry(0.14, 18, 14),
            new THREE.MeshStandardMaterial({
              color: col,
              emissive: col,
              emissiveIntensity: it.live ? 0.95 : 0.35,
              roughness: 0.25,
            }),
          );
          orb.position.set(x, y, z);
          orb.userData = { kind: 'item', id: it.id };
          st.dynamicGroup.add(orb);
          st.pick.push(orb);

          if (it.live) {
            const halo = new THREE.Mesh(
              new THREE.TorusGeometry(0.24, 0.022, 8, 32),
              new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.8 }),
            );
            halo.position.set(x, y, z);
            st.dynamicGroup.add(halo);
          }

          const maps=[false,true].map(on=>texture(JSON.stringify([it.id,it.label,it.subtitle,it.kind,it.risk,on]),()=>{
            const sprite=makeItemSprite(it,on);
            const tex=sprite.material.map!;sprite.material.dispose();return tex;
          }));
          const sp=new THREE.Sprite(new THREE.SpriteMaterial({map:maps[0],transparent:true,depthWrite:false}));
          sp.scale.set(4.1,.82,1);
          sp.position.set(x + 2.35, y, z);
          sp.userData = { kind: 'item', id: it.id };
          st.dynamicGroup.add(sp);
          st.pick.push(sp);

          const dx = Math.abs(x - anchor.x) * 0.52;
          const itemCurve = new THREE.CubicBezierCurve3(
            anchor,
            new THREE.Vector3(anchor.x + dx, anchor.y, anchor.z + 0.25),
            new THREE.Vector3(x - dx, y, z + 0.15),
            new THREE.Vector3(x - 0.16, y, z),
          );
          const dashed=!it.live && !tools.options.trails && !tools.options.heat;
          const splineMat=dashed ? new THREE.LineDashedMaterial({color:col,dashSize:.12,gapSize:.09,transparent:true}) :
            new THREE.MeshBasicMaterial({color:col,transparent:true});
          const path=dashed ? new THREE.Line(new THREE.BufferGeometry().setFromPoints(itemCurve.getPoints(32)),splineMat).computeLineDistances() :
            new THREE.Mesh(new THREE.TubeGeometry(itemCurve,32,.012+.035*Math.sqrt(it.count/maxCount),6),splineMat);
          st.dynamicGroup.add(path,direction(itemCurve,col,.2));
          st.items.set(it.id,{sp,orb,maps,it,splineMat,col});
          if (it.live) {
            const pm = new THREE.Mesh(
              new THREE.SphereGeometry(0.065, 10, 8),
              new THREE.MeshBasicMaterial({ color: '#fef08a' }),
            );
            pm.position.copy(itemCurve.getPointAt(.45));st.dynamicGroup.add(pm);
            st.photons.push({ mesh: pm, curve: itemCurve, speed: 0.42, offset: (idx * 0.23) % 1 });
          }
        });
      }
    }
    for(const [key,tex] of st.textures) if(!keep.has(key)){tex.dispose();st.textures.delete(key)}
    if(!st.moved && !tools.options.locked) st.fit();
  }, [categories, activeCategory, visibleItems, selectedAgent, hostLabel, anyLive,tools.options.heat,tools.options.trails]);

  useEffect(()=>{
    const st=stateRef.current;if(!st)return;
    for(const item of st.items.values()){
      const active=(hoverId || itemId)===item.it.id;
      if(active===item.active)continue;
      item.active=active;
      item.orb.scale.setScalar(active?1.45:1);
      item.sp.material.map=item.maps[+active];
      item.splineMat.color.set(active?'#fef08a':item.col);
      item.splineMat.opacity=active?1:item.it.live?.7:tools.options.trails?.55:.35;
    }
  },[hoverId,itemId,categories,activeCategory,visibleItems,selectedAgent,hostLabel,anyLive,tools.options.heat,tools.options.trails]);

  useEffect(() => {
    const st = stateRef.current;
    if (!st) return;
    st.ringMat1.color.set(!quota ? BRAND : quota.tone === 'bad' ? '#ef4444' : quota.tone === 'warn' ? '#f59e0b' : BRAND);
  }, [quota]);

  useEffect(()=>{
    const st=stateRef.current;
    if(!st || tools.options.locked || (!focus && !selected))return;
    const item=st.items.get(focus?'t:'+focus:'a:'+selected);
    if(!item || item.it.id!==itemId)return;
    const target=item.orb.position.clone().lerp(item.sp.position,.65);
    const distance=Math.max(7,6/st.camera.aspect);
    st.controls.target.copy(target);
    st.camera.position.copy(target).add(new THREE.Vector3(0,0,distance));
    st.controls.update();st.moved=true;setCamMoved(true);
  },[focus,selected,itemId]);
  const zoomBy = (factor:number)=>{if(!tools.options.locked) tools.camera.current?.(factor<1?'in':'out')};
  const resetCam = ()=>{if(!tools.options.locked) stateRef.current?.fit()};
  return (
    <FlowShell
      flow={flow} historyMode={historyMode} onSelect={onSelect}
      onFocus={onFocus}
      onOpenTimeline={onOpenTimeline}
      onZoomIn={() => zoomBy(0.84)}
      onZoomOut={() => zoomBy(1.18)}
      onResetZoom={resetCam}
      showReset={camMoved}
    >
      {fail
        ? <div className="q3d-fail">{fail}</div>
        : <div ref={hostRef} className="fmap-3d-host" aria-label="3D Orbital Flow connection map. Drag to orbit, scroll to zoom, click any category or node to inspect."><canvas className="flow-overview" hidden={!camMoved} ref={mini} aria-hidden width={200} height={200}/></div>}
    </FlowShell>
  );
}
