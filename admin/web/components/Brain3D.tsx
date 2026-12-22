'use client';
// Dnyanbrain in 3D (three.js, loaded only on the Dnyanbrain tab).
//   - a translucent, slowly breathing brain surface (two hemispheres with gyri, cerebellum, brainstem) made of points
//   - every memory is a neuron (one GPU point each): colour by kind / project / topic, recent memories bigger and brighter
//   - each topic owns a region with a glowing hub, a label and dendrites to its neurons; pulses run along them ("thinking")
//   - recall firing: pulses shoot from the brainstem to the recalled neurons, which flash and show their titles
// Drag to rotate, scroll/pinch to zoom, hover for a tooltip, click a neuron to open it, click a topic label to fly there.
// Brain shape constants mirror ~/apps/dnyanbrain/map.js (the server places neurons inside this shape).
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export type BrainMap = {
  version: string; memories: number;
  nodes: { id: string[]; xyz: number[]; topic: number[]; kind: number[]; project: number[]; ts: number[]; title: string[] };
  topics: { id: number; label: string; words: string[]; size: number; region: string; anchor: number[]; kinds: Record<string, number>; projects: Record<string, number>; newest: number }[];
  kinds: string[]; projects: string[];
};
export type ColorBy = 'kind' | 'project' | 'topic';
export type Fire = { ids: string[]; key: number; label?: string };

export const KIND_COLOR: Record<string, string> = {
  chat: '#38bdf8', conversation: '#a78bfa', commit: '#f472b6', task: '#fbbf24', result: '#4ade80',
  fact: '#fb923c', correction: '#fb7185', lesson: '#facc15', profile: '#2dd4bf', other: '#94a3b8',
};
const PALETTE = ['#38bdf8', '#f472b6', '#a3e635', '#fbbf24', '#a78bfa', '#2dd4bf', '#fb923c', '#f87171', '#60a5fa', '#e879f9', '#4ade80', '#facc15', '#22d3ee', '#c084fc'];
export const topicColor = (i: number) => PALETTE[i % PALETTE.length];
export const projectColor = (i: number) => PALETTE[(i * 5 + 3) % PALETTE.length];
const HEMI = { cx: 0.42, cy: 0.05, cz: 0, rx: 0.62, ry: 0.72, rz: 1.0, gap: 0.035 };
const CEREB = { cx: 0, cy: -0.56, cz: -0.72, rx: 0.58, ry: 0.3, rz: 0.36 };
const STEM_TOP = new THREE.Vector3(0, -0.42, -0.32);
const reduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const clip = (s: string, n: number) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
const dayAgo = (ts: number) => (Date.now() / 1000 - ts) / 86400;

// ---------- brain surface (decorative) ----------
function brainShell(): THREE.BufferGeometry {
  const pts: number[] = [], col: number[] = [];
  const push = (x: number, y: number, z: number, c: THREE.Color) => { pts.push(x, y, z); col.push(c.r, c.g, c.b); };
  const cortex = new THREE.Color('#7c8cff'), cereb = new THREE.Color('#b388ff'), stem = new THREE.Color('#5eead4');
  const N = 4200, ga = Math.PI * (3 - Math.sqrt(5));
  for (const s of [-1, 1]) for (let i = 0; i < N; i++) {
    const y = 1 - (i / (N - 1)) * 2, r = Math.sqrt(1 - y * y), th = ga * i;
    const d = new THREE.Vector3(Math.cos(th) * r, y, Math.sin(th) * r);
    if (d.x * s < -0.55) continue;                        // medial wall: leave the fissure open
    const a = Math.atan2(d.z, d.x), b = Math.acos(d.y);
    const gyri = 0.05 * Math.sin(11 * a + 3 * b) * Math.sin(9 * b) + 0.025 * Math.sin(23 * a - 5 * b);
    const x = s * HEMI.cx + d.x * HEMI.rx * (1 + gyri), yy = HEMI.cy + d.y * HEMI.ry * (1 + gyri), z = HEMI.cz + d.z * HEMI.rz * (1 + gyri);
    if (x * s < HEMI.gap * 0.6) continue;
    if (yy < -0.45 && z < -0.35) continue;                // tuck under the occipital lobe for the cerebellum
    push(x, yy, z, cortex);
  }
  for (let i = 0; i < 1600; i++) {
    const y = 1 - (i / 1599) * 2, r = Math.sqrt(1 - y * y), th = ga * i;
    const d = new THREE.Vector3(Math.cos(th) * r, y, Math.sin(th) * r), f = 1 + 0.06 * Math.sin(30 * d.y);
    push(CEREB.cx + d.x * CEREB.rx * f, CEREB.cy + d.y * CEREB.ry * f, CEREB.cz + d.z * CEREB.rz * f, cereb);
  }
  for (let i = 0; i < 420; i++) {
    const t = i / 420, a = i * 2.4, rad = 0.11 - t * 0.03;
    push(Math.cos(a) * rad, -0.42 - t * 0.75, -0.32 - t * 0.12 + Math.sin(a) * rad, stem);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return g;
}

// soft round point sprite shader: per-point size + flash, gentle twinkle
const nodeVert = `
  attribute float aSize; attribute float aFlash; attribute float aPhase; attribute vec3 aColor;
  uniform float uTime; uniform float uPx; uniform float uTwinkle;
  varying vec3 vColor; varying float vFlash;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float tw = 1.0 + uTwinkle * 0.18 * sin(uTime * 1.7 + aPhase);
    gl_PointSize = (aSize * tw + aFlash * 14.0) * uPx * (2.6 / -mv.z);
    vColor = mix(aColor, vec3(1.0), aFlash * 0.65); vFlash = aFlash;
    gl_Position = aSize > 0.0 ? projectionMatrix * mv : vec4(2., 2., 2., 1.);
  }`;
const nodeFrag = `
  varying vec3 vColor; varying float vFlash;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    if (d > 0.5) discard;
    float core = smoothstep(0.5, 0.0, d);
    gl_FragColor = vec4(vColor * (0.55 + core * 0.9), core * (0.75 + vFlash * 0.25));
  }`;

let glowTex: THREE.Texture | null = null;
function glow() {
  if (glowTex) return glowTex;
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d')!, r = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(0.3, 'rgba(255,255,255,.45)'); r.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = r; g.fillRect(0, 0, 64, 64);
  glowTex = new THREE.CanvasTexture(c); glowTex.colorSpace = THREE.SRGBColorSpace;
  return glowTex;
}
const sprite = (color: string, scale: number, opacity = 1) => {
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow(), color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false }));
  s.scale.setScalar(scale); return s;
};

type Pulse = { s: THREE.Sprite; from: THREE.Vector3; to: THREE.Vector3; t0: number; dur: number; hit?: number };

export default function Brain3D({ map, colorBy, hiddenKinds, fire, focusTopic, selectedId, onSelect, visible, onFallback }: {
  map: BrainMap; colorBy: ColorBy; hiddenKinds: Set<string>; fire: Fire | null; focusTopic: { id: number; key: number } | null;
  visible?: Set<number>; onFallback?: () => void; selectedId: string | null; onSelect: (id: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const api = useRef<any>({});
  const [rotating, setRotating] = useState(false);
  const [labels, setLabels] = useState(true);
  const [fail, setFail] = useState('');
  const onSelectRef = useRef(onSelect); onSelectRef.current = onSelect;

  // ---------- scene (rebuilt when the map version changes) ----------
  useEffect(() => {
    const el = host.current; if (!el) return;
    let renderer: THREE.WebGLRenderer;
    try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' }); }
    catch { setFail('WebGL is not available in this browser.'); return; }
    const px = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(px); renderer.setClearColor('#05060d'); renderer.domElement.className = 'q3d-canvas';
    const lost = () => setFail('3D rendering stopped.');
    renderer.domElement.addEventListener('webglcontextlost', lost);
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene(); scene.fog = new THREE.FogExp2('#05060d', 0.16);
    const camera = new THREE.PerspectiveCamera(42, 1, 0.02, 50); camera.position.set(1.9, 0.75, 2.4);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true; controls.dampingFactor = 0.08; controls.minDistance = 0.9; controls.maxDistance = 6; controls.target.set(0, -0.08, -0.05);
    controls.autoRotate = false; controls.saveState(); controls.autoRotateSpeed = 0.55;
    const still = reduced();

    // stars
    const star = new THREE.BufferGeometry(); const sp: number[] = [];
    for (let i = 0; i < 900; i++) { const v = new THREE.Vector3().randomDirection().multiplyScalar(8 + Math.random() * 10); sp.push(v.x, v.y, v.z); }
    star.setAttribute('position', new THREE.Float32BufferAttribute(sp, 3));
    scene.add(new THREE.Points(star, new THREE.PointsMaterial({ size: 0.03, color: '#64748b', transparent: true, opacity: 0.6, depthWrite: false })));

    const brain = new THREE.Group(); scene.add(brain);
    const shellGeo = brainShell();
    const shellMat = new THREE.PointsMaterial({ size: 0.011, vertexColors: true, transparent: true, opacity: 0.32, blending: THREE.AdditiveBlending, depthWrite: false });
    const shell = new THREE.Points(shellGeo, shellMat); brain.add(shell);

    // neurons
    const n = map.nodes.id.length;
    const pos = new Float32Array(map.nodes.xyz);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const aColor = new THREE.BufferAttribute(new Float32Array(n * 3), 3), aSize = new THREE.BufferAttribute(new Float32Array(n), 1);
    const aFlash = new THREE.BufferAttribute(new Float32Array(n), 1), aPhase = new THREE.BufferAttribute(Float32Array.from({ length: n }, () => Math.random() * 6.28), 1);
    geo.setAttribute('aColor', aColor); geo.setAttribute('aSize', aSize); geo.setAttribute('aFlash', aFlash); geo.setAttribute('aPhase', aPhase);
    const uniforms = { uTime: { value: 0 }, uPx: { value: px }, uTwinkle: { value: still ? 0 : 1 } };
    const mat = new THREE.ShaderMaterial({ uniforms, vertexShader: nodeVert, fragmentShader: nodeFrag, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
    const neurons = new THREE.Points(geo, mat); brain.add(neurons);

    // topic hubs + dendrites
    const hubs: THREE.Sprite[] = [], seg: number[] = [], segCol: number[] = [], dendrites: [number, number][] = [];
    const members: number[][] = map.topics.map(() => []);
    for (let i = 0; i < n; i++) members[map.nodes.topic[i]]?.push(i);
    map.topics.forEach((t, ti) => {
      const a = new THREE.Vector3(...(t.anchor as [number, number, number]));
      const h = sprite(topicColor(ti), 0.16 + 0.12 * Math.sqrt(t.size / Math.max(...map.topics.map(x => x.size), 1)), 0.85); h.position.copy(a); brain.add(h); hubs.push(h);
      const m = members[ti], step = Math.max(1, Math.floor(m.length / 36)), c = new THREE.Color(topicColor(ti));
      for (let k = 0; k < m.length; k += step) {
        const i = m[k]; seg.push(a.x, a.y, a.z, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]); segCol.push(c.r, c.g, c.b, c.r, c.g, c.b); dendrites.push([ti, i]);
      }
    });
    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(seg, 3)); lineGeo.setAttribute('color', new THREE.Float32BufferAttribute(segCol, 3));
    const lines = new THREE.LineSegments(lineGeo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.09, blending: THREE.AdditiveBlending, depthWrite: false }));
    brain.add(lines);
    const ring = sprite('#ffffff', 0.09, 0); brain.add(ring);

    // pulses (pool)
    const pool: THREE.Sprite[] = Array.from({ length: 70 }, () => { const s = sprite('#ffffff', 0.05, 0); s.visible = false; brain.add(s); return s; });
    const pulses: Pulse[] = [];
    const flashes = new Map<number, number>(); // node index -> flash start time
    const spawn = (from: THREE.Vector3, to: THREE.Vector3, color: string, dur: number, delay = 0, hit?: number) => {
      const s = pool.find(p => !p.visible); if (!s) return;
      (s.material as THREE.SpriteMaterial).color.set(color); s.visible = true; s.position.copy(from); (s.material as THREE.SpriteMaterial).opacity = 0;
      pulses.push({ s, from: from.clone(), to: to.clone(), t0: performance.now() + delay, dur, hit });
    };
    const nodeVec = (i: number) => new THREE.Vector3(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);

    // ---------- colours / sizes ----------
    const activeTopics = new Set<number>();
    const paint = (by: ColorBy, hidden: Set<string>, allowed?:Set<number>) => {
      activeTopics.clear();
      const c = new THREE.Color();
      for (let i = 0; i < n; i++) {
        const kind = map.kinds[map.nodes.kind[i]] || 'other';
        c.set(by === 'kind' ? (KIND_COLOR[kind] || KIND_COLOR.other) : by === 'topic' ? topicColor(map.nodes.topic[i]) : projectColor(map.nodes.project[i]));
        aColor.setXYZ(i, c.r, c.g, c.b);
        const age = dayAgo(map.nodes.ts[i]);
        const hide = hidden.has(kind) || (allowed && !allowed.has(i));
        if (!hide) activeTopics.add(map.nodes.topic[i]);
        aSize.setX(i, hide ? 0 : 2.1 + (age < 1 ? 2.6 : age < 7 ? 1.3 : 0) + (['fact', 'correction', 'lesson'].includes(kind) ? 0.9 : 0));
      }
      hubs.forEach((hub, i) => { hub.visible = activeTopics.has(i); });
      const indices: number[] = [];
      dendrites.forEach(([,i],k) => { if (aSize.getX(i) > 0) indices.push(2*k, 2*k+1); });
      lineGeo.setIndex(indices);
      for (const pulse of pulses) pulse.s.visible = false;
      pulses.length = 0;
      aColor.needsUpdate = true; aSize.needsUpdate = true;
    };

    // ---------- picking ----------
    const ray = new THREE.Raycaster(); ray.params.Points = { threshold: 0.022 };
    const mouse = new THREE.Vector2(); let hover = -1, down: [number, number] | null = null, lastMove: PointerEvent | null = null;
    const pick = (e: PointerEvent): number => {
      const r = renderer.domElement.getBoundingClientRect();
      mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(mouse, camera);
      const hits = ray.intersectObject(neurons).filter(h => h.index != null && aSize.getX(h.index) > 0);
      return hits.length ? hits[0].index! : -1;
    };
    const onMove = (e: PointerEvent) => { lastMove = e; };
    const onDown = (e: PointerEvent) => { down = [e.clientX, e.clientY]; };
    const onUp = (e: PointerEvent) => {
      if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5) { const i = pick(e); if (i >= 0) onSelectRef.current(map.nodes.id[i]); }
      down = null;
    };
    const onLeave = () => { lastMove = null; hover = -1; if (tipRef.current) tipRef.current.style.display = 'none'; };
    renderer.domElement.addEventListener('pointermove', onMove);
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);
    renderer.domElement.addEventListener('pointerleave', onLeave);
    controls.addEventListener('start', () => { fly = null; setRotating(false); controls.autoRotate = false; });

    // ---------- labels (HTML overlay, projected each frame) ----------
    const labelHost = labelsRef.current!;
    labelHost.innerHTML = '';
    const topicLabels = map.topics.map((t, ti) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'br3-label';
      b.style.setProperty('--c', topicColor(ti)); b.textContent = t.label; b.title = `${t.size} memories · ${t.words.join(', ')}`;
      b.onclick = () => api.current.focus?.(ti); labelHost.appendChild(b); return b;
    });
    let hitLabels: { i: number; el: HTMLDivElement; until: number }[] = [];
    const v = new THREE.Vector3();
    const place = (el: HTMLElement, p: THREE.Vector3, w: number, h: number) => {
      v.copy(p).applyMatrix4(brain.matrixWorld).project(camera);
      const vis = v.z < 1 && Math.abs(v.x) < 1.1 && Math.abs(v.y) < 1.1;
      el.style.display = vis ? '' : 'none';
      if (vis) el.style.transform = `translate(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * h}px) translate(-50%, -130%)`;
    };

    // ---------- camera fly-to ----------
    let fly: { from: THREE.Vector3; to: THREE.Vector3; camFrom: THREE.Vector3; camTo: THREE.Vector3; t0: number } | null = null;
    const flyTo = (target: THREE.Vector3, dist = 1.35) => {
      const dir = camera.position.clone().sub(controls.target).normalize();
      fly = { from: controls.target.clone(), to: target.clone(), camFrom: camera.position.clone(), camTo: target.clone().add(dir.multiplyScalar(dist)), t0: performance.now() };
      setRotating(false); controls.autoRotate = false;
    };
    api.current.focus = (ti: number) => { const t = map.topics[ti]; if (t) flyTo(new THREE.Vector3(...(t.anchor as [number, number, number])), 1.25); };
    api.current.focusNode = (id: string) => { const i = map.nodes.id.indexOf(id); if (i >= 0 && aSize.getX(i) > 0) flyTo(nodeVec(i), 0.85); };
    api.current.rotate = (enabled:boolean) => { controls.autoRotate = enabled; };
    api.current.zoom = (factor:number) => {
      fly = null;
      camera.position.sub(controls.target).multiplyScalar(factor).add(controls.target);
      controls.update();
    };
    api.current.reset = () => { fly = null; controls.reset(); setRotating(false); };
    api.current.paint = paint;
    api.current.select = (id: string | null) => {
      const i = id ? map.nodes.id.indexOf(id) : -1;
      (ring.material as THREE.SpriteMaterial).opacity = i >= 0 && aSize.getX(i) > 0 ? 0.9 : 0;
      if (i >= 0) ring.position.copy(nodeVec(i));
    };
    api.current.fire = (f: Fire) => {
      const idx = f.ids.map(id => map.nodes.id.indexOf(id)).filter(i => i >= 0 && aSize.getX(i) > 0);
      hitLabels.forEach(h => h.el.remove()); hitLabels = [];
      idx.forEach((i, k) => {
        spawn(STEM_TOP, nodeVec(i), '#fde68a', still ? 1 : 1100, k * 140, i);
        if (k < 6) {
          const el = document.createElement('div'); el.className = 'br3-hit'; el.textContent = clip(map.nodes.title[i], 60);
          labelHost.appendChild(el); hitLabels.push({ i, el, until: performance.now() + 14000 + k * 140 });
        }
      });
      if (idx.length) { controls.autoRotate = false; setRotating(false); }
    };
    api.current.ready = true;
    paint(colorBy, hiddenKinds, visible);
    api.current.select(selectedId);

    // ---------- resize / loop ----------
    const size = () => { const w = el.clientWidth, h = el.clientHeight; renderer.setSize(w, h, false); camera.aspect = w / Math.max(h, 1); camera.updateProjectionMatrix(); };
    const ro = new ResizeObserver(size); ro.observe(el); size();
    let raf = 0, lastThink = 0, frame = 0;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (document.hidden) return;
      frame++;
      const t = now / 1000; uniforms.uTime.value = t;
      if (!still) { const b = 1 + 0.006 * Math.sin(t * 1.2); shell.scale.setScalar(b); shellMat.opacity = 0.27 + 0.06 * Math.sin(t * 1.2); }
      if (!still) hubs.forEach((h, i) => { (h.material as THREE.SpriteMaterial).opacity = 0.6 + 0.25 * Math.sin(t * 2 + i); });
      // random "thinking" pulses along dendrites
      if (!still && dendrites.length && now - lastThink > 220) {
        lastThink = now; const [ti, i] = dendrites[Math.floor(Math.random() * dendrites.length)];
        if (aSize.getX(i) > 0) spawn(hubs[ti].position, nodeVec(i), topicColor(ti), 900);
      }
      // move pulses
      for (let k = pulses.length - 1; k >= 0; k--) {
        const p = pulses[k], u = (now - p.t0) / p.dur;
        const m = p.s.material as THREE.SpriteMaterial;
        if (u < 0) continue;
        if (u >= 1) { p.s.visible = false; pulses.splice(k, 1); if (p.hit != null) flashes.set(p.hit, now); continue; }
        const e = u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;
        p.s.position.lerpVectors(p.from, p.to, e); m.opacity = Math.sin(u * Math.PI) * (p.hit != null ? 1 : 0.7);
        p.s.scale.setScalar(p.hit != null ? 0.07 : 0.045);
      }
      // flashes decay over 6 s
      if (flashes.size) {
        for (const [i, t0] of flashes) { const f = Math.max(0, 1 - (now - t0) / 6000); aFlash.setX(i, f); if (!f) flashes.delete(i); }
        aFlash.needsUpdate = true;
      }
      if (fly) {
        const u = still ? 1 : Math.min(1, (now - fly.t0) / 900), e = 1 - (1 - u) ** 3;
        controls.target.lerpVectors(fly.from, fly.to, e); camera.position.lerpVectors(fly.camFrom, fly.camTo, e);
        if (u >= 1) fly = null;
      }
      controls.update();
      // hover every other frame
      if (lastMove && frame % 2 === 0 && !down) {
        const i = pick(lastMove), tip = tipRef.current;
        if (tip) {
          if (i >= 0) {
            if (i !== hover) {
              const kind = map.kinds[map.nodes.kind[i]], proj = map.projects[map.nodes.project[i]];
              tip.innerHTML = '';
              const s = document.createElement('strong'); s.textContent = clip(map.nodes.title[i], 110); tip.appendChild(s);
              const sm = document.createElement('small'); sm.textContent = `${kind} · ${proj} · ${map.topics[map.nodes.topic[i]]?.label || ''} · ${new Date(map.nodes.ts[i] * 1000).toLocaleDateString()}`; tip.appendChild(sm);
            }
            const r = renderer.domElement.getBoundingClientRect();
            tip.style.display = 'block'; tip.style.left = `${lastMove.clientX - r.left + 14}px`; tip.style.top = `${lastMove.clientY - r.top + 14}px`;
            renderer.domElement.style.cursor = 'pointer';
          } else { tip.style.display = 'none'; renderer.domElement.style.cursor = ''; }
        }
        hover = i;
      }
      renderer.render(scene, camera);
      const w = el.clientWidth, h = el.clientHeight;
      brain.updateMatrixWorld();
      topicLabels.forEach((b, ti) => {
        if (!activeTopics.has(ti)) b.style.display = 'none';
        else place(b, hubs[ti].position, w, h);
      });
      hitLabels = hitLabels.filter(hl => { if (!aSize.getX(hl.i) || now > hl.until) { hl.el.remove(); return false; } place(hl.el, nodeVec(hl.i), w, h); return true; });
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf); ro.disconnect(); controls.dispose(); api.current = {};
      renderer.domElement.removeEventListener('pointermove', onMove); renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointerup', onUp); renderer.domElement.removeEventListener('pointerleave', onLeave);
      scene.traverse((o: any) => { o.geometry?.dispose?.(); if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m: any) => m.dispose()); });
      renderer.domElement.removeEventListener('webglcontextlost', lost);
      renderer.dispose(); renderer.domElement.remove(); labelHost.innerHTML = '';
    };
  }, [map.version, fail]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { api.current.paint?.(colorBy, hiddenKinds, visible);
    api.current.select?.(selectedId);
  }, [colorBy, hiddenKinds, visible]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { api.current.rotate?.(rotating); }, [rotating, map.version]);
  useEffect(() => { if (fire && api.current.ready) api.current.fire(fire); }, [fire?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (focusTopic && api.current.ready) api.current.focus(focusTopic.id); }, [focusTopic?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { api.current.select?.(selectedId); if (selectedId) api.current.focusNode?.(selectedId); }, [selectedId]);

  if (fail) return <div className="q3d q3d-fail">{fail} <button className="btn" onClick={onFallback}>Open list</button></div>;
  return (
    <div ref={host} className="q3d br3" tabIndex={0} aria-label="Dnyanbrain 3D view: drag to rotate, scroll to zoom, click a neuron to open the memory">
      <div ref={labelsRef} className="br3-labels" hidden={!labels} />
      <div className="bx-camera" role="group" aria-label="Camera">
        <button aria-label="Zoom in" onClick={()=>api.current.zoom?.(.8)}>+</button>
        <button aria-label="Zoom out" onClick={()=>api.current.zoom?.(1.25)}>−</button>
        <button onClick={()=>api.current.reset?.()}>Reset</button>
        <button aria-pressed={labels} onClick={()=>setLabels(v=>!v)}>Labels</button>
        <button aria-pressed={rotating} onClick={()=>setRotating(v=>!v)}>{rotating?'Pause':'Rotate'}</button>
      </div>
      <div ref={tipRef} className="q3d-tip br3-tip" style={{ display: 'none' }} />
    </div>
  );
}
