'use client';
// 3D connection map (three.js, loaded only when the 3D view is opened).
//   3rd person: orbit camera around the whole constellation, drag/zoom, click to follow.
//   1st person: you are the agent: the camera sits on the agent and looks out along its links.
//               Drag to look, WASD / arrows to move, [ ] or ←/→ to jump to the previous / next agent, Esc for 3rd person.
// Live agents carry a floating "screen" that shows what they are doing now (redrawn every second).
// Live links carry photons; targets shared by several agents get spinning "entanglement" rings.
// Always drawn on a dark "space" background so it reads the same in light and dark theme.
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { trailOpacity, direction, heat, placeLabels, sceneTools } from './mapScene';
import type { MapControls } from './MapTools';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { KIND_LABEL, STATUS_LABEL, isLive } from './QuantumMap';
import { buildDnyanHead, type Emotion } from './DnyanBot3D';

type Agent = any; type Target = any; type Link = any;
export type View3D = 'third' | 'first';

const KIND_COLOR: Record<string, string> = {
  aws: '#fbbf24', server: '#60a5fa', mcp: '#b19cf9', web: '#2dd4bf', files: '#94a3b8', git: '#f472b6', shell: '#a1a1aa',
  docker: '#38bdf8', db: '#a3e635', whatsapp: '#4ade80', human: '#fb7185', agent: '#c084fc', t3: '#fb923c', skill: '#facc15', service: '#818cf8',
};
const STATUS_COLOR: Record<string, string> = { working: '#34d399', thinking: '#60a5fa', asking: '#fbbf24', done: '#2dd4bf', failed: '#fb7185', stopped: '#fb7185', idle: '#94a3b8' };
const BRAND = '#f97316';
const TAU = Math.PI * 2;
const reduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const clip = (s: string, n: number) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0) / 4294967295; };
const elapsed = (t?: string) => {
  if (!t) return '';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(t)) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(ss).padStart(2, '0')}`;
};

// ---------- canvas helpers ----------
let glowTex: THREE.Texture | null = null;
function glow() {
  if (glowTex) return glowTex;
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d')!; const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(0.25, 'rgba(255,255,255,.55)'); r.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = r; g.fillRect(0, 0, 128, 128);
  glowTex = new THREE.CanvasTexture(c); glowTex.colorSpace = THREE.SRGBColorSpace;
  return glowTex;
}
function glowSprite(color: string, scale: number, opacity = 1) {
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow(), color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false }));
  s.scale.setScalar(scale);
  return s;
}
function textSprite(text: string, { color = '#e5e7eb', size = 26, weight = 600, scale = 0.011 } = {}) {
  const c = document.createElement('canvas'); const g = c.getContext('2d')!;
  const font = `${weight} ${size}px "Open Sans", system-ui, sans-serif`;
  g.font = font;
  const w = Math.ceil(g.measureText(text).width) + 20, h = size + 16;
  c.width = w * 2; c.height = h * 2; g.scale(2, 2); g.font = font; g.textBaseline = 'middle';
  g.lineJoin = 'round'; g.lineWidth = 5; g.strokeStyle = 'rgba(5,8,15,.85)'; g.strokeText(text, 10, h / 2);
  g.fillStyle = color; g.fillText(text, 10, h / 2);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, transparent: true, depthWrite: false }));
  s.scale.set(w * scale, h * scale, 1); s.userData.base = s.scale.clone();
  return s;
}
function wrap(g: CanvasRenderingContext2D, text: string, maxW: number, maxLines: number) {
  const words = String(text || '').split(/\s+/); const lines: string[] = []; let cur = '';
  for (const w of words) {
    const t = cur ? cur + ' ' + w : w;
    if (g.measureText(t).width > maxW && cur) { lines.push(cur); cur = w; if (lines.length === maxLines) break; } else cur = t;
  }
  if (lines.length < maxLines && cur) lines.push(cur);
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) lines[maxLines - 1] = clip(lines[maxLines - 1], Math.max(4, lines[maxLines - 1].length - 1)) + '…';
  return lines;
}

/** The floating task screen: what a live agent is doing right now. */
function drawScreen(c: HTMLCanvasElement, a: Agent) {
  const W = 640, H = 360; const g = c.getContext('2d')!;
  const col = STATUS_COLOR[a.status] || '#94a3b8';
  g.clearRect(0, 0, W, H);
  g.fillStyle = 'rgba(8,12,22,.92)'; g.beginPath(); g.roundRect(4, 4, W - 8, H - 8, 22); g.fill();
  g.lineWidth = 4; g.strokeStyle = col; g.stroke();
  g.fillStyle = 'rgba(255,255,255,.035)'; for (let y = 10; y < H - 10; y += 4) g.fillRect(8, y, W - 16, 1); // scanlines
  g.fillStyle = col; g.beginPath(); g.arc(34, 38, 9, 0, TAU); g.fill();
  g.font = '700 20px "Open Sans", sans-serif'; g.textBaseline = 'middle';
  g.fillText((STATUS_LABEL[a.status] || a.status).toUpperCase(), 52, 38);
  g.textAlign = 'right'; g.fillStyle = '#e5e7eb'; g.font = '700 24px Menlo, Consolas, monospace';
  g.fillText(a.doing?.since ? elapsed(a.doing.since) : '', W - 26, 38); g.textAlign = 'left';
  g.fillStyle = '#f8fafc'; g.font = '700 28px "Open Sans", sans-serif'; g.fillText(clip(a.title, 38), 26, 82);
  g.fillStyle = '#94a3b8'; g.font = '500 18px "Open Sans", sans-serif';
  const prov: Record<string, string> = { claudeAgent: 'Claude', antigravity: 'Antigravity', antigravity_2: 'Antigravity 2', codex: 'Codex' };
  g.fillText(clip(`${a.project || ''} · ${prov[a.provider] || a.provider || '?'}${a.model ? ' ' + a.model.replace(/^claude-/, '') : ''}${a.risk ? ' · RESTRICTED' : ''}`, 64), 26, 112);
  g.fillStyle = '#64748b'; g.font = '700 15px "Open Sans", sans-serif';
  const heading = a.asking?.length ? 'ASKING YOU · ANSWER IN T3' : a.alert === 'stuck' ? 'STUCK? NOTHING NEW FOR 10+ MIN' : a.alert === 'failed' ? 'FAILED' : isLive(a.status) ? 'DOING NOW' : a.result?.text ? 'RESULT' : 'LAST ACTION';
  if (a.alert === 'stuck' || a.alert === 'failed') g.fillStyle = ALERT_COLOR[a.alert];
  g.fillText(heading, 26, 146);
  g.font = '500 22px "Open Sans", sans-serif'; g.fillStyle = a.asking?.length ? '#fbbf24' : '#e2e8f0';
  const txt = a.asking?.length ? (a.asking[0].questions?.[0]?.question || a.asking[0].label)
    : a.doing ? `${a.doing.verb}: ${a.doing.label}`
      : isLive(a.status) ? (a.lastAction?.label || '') : (a.result?.text || a.lastAction?.label || '');
  wrap(g, txt, W - 52, 3).forEach((l, i) => g.fillText(l, 26, 176 + i * 30));
  const tg = a.doing?.target || a.lastAction?.target;
  if (tg) {
    const tc = KIND_COLOR[tg.kind] || '#94a3b8';
    g.font = '600 18px "Open Sans", sans-serif'; const label = '→ ' + clip(tg.label, 34); const tw = g.measureText(label).width + 28;
    g.fillStyle = tc + '33'; g.beginPath(); g.roundRect(26, 268, tw, 32, 16); g.fill(); g.strokeStyle = tc; g.lineWidth = 2; g.stroke();
    g.fillStyle = '#f1f5f9'; g.fillText(label, 40, 285);
  }
  const strip = (a.strip || []).slice(0, 30);
  strip.forEach((s: any, i: number) => {
    g.fillStyle = KIND_COLOR[s.tk] || (s.kind === 'ask' ? '#fbbf24' : s.kind === 'error' ? '#fb7185' : s.kind === 'result' ? '#4ade80' : '#475569');
    const hh = s.kind === 'ask' || s.kind === 'error' || s.kind === 'result' ? 22 : 13;
    g.fillRect(26 + i * 19.5, 336 - hh, 14, hh);
  });
}

const ALERT_COLOR: Record<string, string> = { failed: '#fb7185', stuck: '#fbbf24', asking: '#fbbf24' };
const RISK_COLOR = '#ef4444';
let shieldTex: THREE.Texture | null = null;
function shieldSprite(scale = 0.7) {
  if (!shieldTex) {
    const c = document.createElement('canvas'); c.width = c.height = 128; const g = c.getContext('2d')!;
    g.beginPath(); g.moveTo(64, 8); g.lineTo(112, 26); g.lineTo(112, 62); g.bezierCurveTo(112, 92, 90, 112, 64, 122); g.bezierCurveTo(38, 112, 16, 92, 16, 62); g.lineTo(16, 26); g.closePath();
    g.fillStyle = RISK_COLOR; g.fill(); g.lineWidth = 7; g.strokeStyle = '#fff1f2'; g.stroke();
    g.fillStyle = '#fff'; g.font = '900 64px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('!', 64, 68);
    shieldTex = new THREE.CanvasTexture(c); shieldTex.colorSpace = THREE.SRGBColorSpace;
  }
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: shieldTex, transparent: true, depthWrite: false })); sp.scale.setScalar(scale); return sp;
}

// ---------- layout (same idea as the 2D map, plus height bands per target kind) ----------
const CORE_SCALE = 1.5;             // Dnyan head radius in world units
const CORE_KEEP = 3.4;              // nothing (agents, links, photons) passes closer than this to the core
const AGENT_R0 = 5.2, AGENT_GAP = 2.9, AGENT_STEP = 3.1;
/** Control point for a link curve that bends around the core instead of through it. */
function bendAround(a: THREE.Vector3, b: THREE.Vector3) {
  const mid = a.clone().add(b).multiplyScalar(0.5);
  const ax = a.x, az = a.z, dx = b.x - a.x, dz = b.z - a.z, len2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, -(ax * dx + az * dz) / len2));
  const cx = ax + dx * t, cz = az + dz * t, close = Math.hypot(cx, cz); // closest approach of the chord to the core (XZ)
  if (close < CORE_KEEP + 0.6) {
    let ux = cx, uz = cz; if (Math.hypot(ux, uz) < 1e-3) { ux = -dz; uz = dx; }
    const l = Math.hypot(ux, uz) || 1; ux /= l; uz /= l;
    // the curve passes through (mid + ctrl)/2 at t = .5, so the control point goes twice as far out
    const want = 2 * (CORE_KEEP + 1.4);
    mid.x = ux * want; mid.z = uz * want;
  }
  mid.y += 1.2 + a.distanceTo(b) * 0.08;
  return mid;
}
function layout(agents: Agent[], targets: Target[]) {
  // up to 10 agents: live first (keeps the live agent's screen front-right); more: grouped by project into arcs
  const ordered = agents.length > 10
    ? [...agents].sort((a, z) => (a.project || '').localeCompare(z.project || '') || (Number(isLive(z.status)) - Number(isLive(a.status))))
    : [...agents].sort((a, z) => Number(isLive(z.status)) - Number(isLive(a.status)));
  const n = ordered.length;
  // agents never sit inside the core: concentric rings from AGENT_R0 out, each holding as many as fit at AGENT_GAP spacing
  const rings: number[] = []; { let left = n, r = AGENT_R0; while (left > 0) { const cap = Math.max(3, Math.floor((TAU * r) / AGENT_GAP)); rings.push(Math.min(cap, left)); left -= cap; r += AGENT_STEP; } }
  const aPos = new Map<string, THREE.Vector3>(); const aAng = new Map<string, number>();
  let i0 = 0;
  rings.forEach((count, k) => {
    const r = AGENT_R0 + k * AGENT_STEP, off = k % 2 ? Math.PI / Math.max(count, 1) : 0;
    for (let j = 0; j < count; j++) {
      const a = ordered[i0 + j]; const ang = 0.3 + off + (TAU * j) / count; // first (live) agent sits front-right, so its task screen never covers the core
      aAng.set(a.threadId, ang);
      aPos.set(a.threadId, new THREE.Vector3(r * Math.cos(ang), k === 0 ? 0 : (k % 2 ? 0.9 : -0.9), r * Math.sin(ang)));
    }
    i0 += count;
  });
  const R1 = AGENT_R0 + Math.max(0, rings.length - 1) * AGENT_STEP;
  const kinds = [...new Set(targets.map(t => t.kind))].sort();
  const R2 = R1 + 8.5;
  const want = targets.map((t, i) => {
    let sx = 0, sy = 0;
    for (const id of t.agents) { const a = aAng.get(id); if (a != null) { sx += Math.cos(a); sy += Math.sin(a); } }
    return Math.hypot(sx, sy) < 1e-6 ? (TAU * i) / Math.max(targets.length, 1) : Math.atan2(sy, sx);
  });
  // spread on the ring (sorted, min gap), then re-centre
  const idx = want.map((w, i) => [w, i] as const).sort((a, b) => a[0] - b[0]);
  const gap = Math.min(TAU / Math.max(targets.length, 1), 0.45) * 0.9;
  const f = idx.map(([w]) => w);
  for (let i = 1; i < f.length; i++) f[i] = Math.max(f[i], f[i - 1] + gap);
  const shift = f.length ? f.reduce((s, v, i) => s + (v - idx[i][0]), 0) / f.length : 0;
  const tPos = new Map<string, THREE.Vector3>();
  idx.forEach(([, orig], i) => {
    const t = targets[orig]; const ang = f[i] - shift;
    const band = kinds.indexOf(t.kind) - (kinds.length - 1) / 2;
    const r = R2 + (hash(t.id) - 0.5) * 2.2;
    tPos.set(t.id, new THREE.Vector3(r * Math.cos(ang), band * 1.5 + (hash(t.id + 'y') - 0.5) * 1.2, r * Math.sin(ang)));
  });
  return { ordered, aPos, tPos, R1, R2 };
}

type Props = {
  tools:MapControls;
  agents: Agent[]; targets: Target[]; links: Link[]; agentLinks: { from: string; to: string }[];
  selected: string | null; focus: string | null; view: View3D; tour: boolean;
  onSelect: (id: string | null) => void; onFocus: (id: string | null) => void; onView: (v: View3D) => void; hostLabel?: string;
  fitSignal?: number; follow?: boolean; quota?: { pct: number; label: string; tone: string } | null;
};

export default function QuantumMap3D(p: Props) {
  const host = useRef<HTMLDivElement>(null);
  const miniRef = useRef<HTMLCanvasElement>(null);
  const props = useRef(p); props.current = p;
  const api = useRef<any>(null);
  const [fail, setFail] = useState('');
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const [hud, setHud] = useState<Agent | null>(null);

  // ---------- init once ----------
  useEffect(() => {
    const el = host.current!;
    let renderer: THREE.WebGLRenderer;
    try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' }); }
    catch { setFail('This browser cannot open a WebGL context. Use the 2D view.'); return; }
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    el.appendChild(renderer.domElement);
    renderer.domElement.className = 'q3d-canvas';

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x05070d, 0.012);
    const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 400);
    camera.position.set(0, 11, 30);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true; controls.dampingFactor = 0.08; controls.minDistance = 6; controls.maxDistance = 80;
    controls.maxPolarAngle = Math.PI * 0.86; controls.autoRotate = false; controls.autoRotateSpeed = 0.55;

    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const key = new THREE.DirectionalLight(0xffffff, 1.1); key.position.set(10, 20, 12); scene.add(key);
    const coreLight = new THREE.PointLight(BRAND, 30, 40, 1.6); coreLight.position.set(0, 3.5, 0); scene.add(coreLight);

    // starfield
    const starGeo = new THREE.BufferGeometry(); const N = 1600; const pos = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      const u = hash('s' + i) * 2 - 1, th = hash('t' + i) * TAU, r = 70 + hash('r' + i) * 90, s = Math.sqrt(1 - u * u);
      pos.set([r * s * Math.cos(th), r * u, r * s * Math.sin(th)], i * 3);
    }
    starGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const stars = new THREE.Points(starGeo, new THREE.PointsMaterial({ color: 0xaab8ff, size: 0.35, transparent: true, opacity: 0.75, depthWrite: false }));
    scene.add(stars);

    // core: Dnyan AI avatar + rings
    const core = new THREE.Group(); scene.add(core);
    core.add(glowSprite(BRAND, 10, 0.3));
    const dnyan = buildDnyanHead();
    const avatar = new THREE.Group(); avatar.add(dnyan.head); avatar.scale.setScalar(CORE_SCALE); core.add(avatar);
    const coreFill = new THREE.HemisphereLight(0xfff7ed, 0x1e293b, 0.6); scene.add(coreFill);
    const ringMat = new THREE.MeshBasicMaterial({ color: BRAND, transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false });
    const ring1 = new THREE.Mesh(new THREE.TorusGeometry(3.0, 0.035, 8, 96), ringMat); ring1.rotation.x = Math.PI / 2.4; core.add(ring1);
    const ring2 = new THREE.Mesh(new THREE.TorusGeometry(3.4, 0.025, 8, 96), ringMat); ring2.rotation.y = Math.PI / 3; core.add(ring2);
    const coreHit = new THREE.Mesh(new THREE.SphereGeometry(1.7, 16, 12), new THREE.MeshBasicMaterial({ visible: false }));
    coreHit.userData = { type: 'core', key: null, tip: 'Dnyan AI' }; core.add(coreHit);
    const hostLbl = textSprite(props.current.hostLabel || 'localhost', { color: '#fdba74', size: 22 }); hostLbl.position.set(0, -2.9, 0); core.add(hostLbl);

    const grid = new THREE.PolarGridHelper(26, 16, 8, 96, 0x2b3a5c, 0x1c2840);
    (grid.material as THREE.Material).transparent = true; (grid.material as THREE.Material).opacity = 0.35; grid.position.y = -4; scene.add(grid);

    const world = new THREE.Group(); scene.add(world);
    const state: any = {
      renderer, scene, camera, controls, world, grid, sig: '', pick: [] as THREE.Object3D[], photons: [] as any[], pulses: [] as any[],
      spins: [] as THREE.Object3D[], screens: [] as any[], nodes: new Map<string, any>(), linkObjs: [] as any[], layout: null as any,
      goal: new THREE.Vector3(), fp: { agent: null as string | null, yaw: 0, pitch: 0, eye: new THREE.Vector3(), keys: new Set<string>(), drag: null as any },
      hover: null as string | null, visible: true, tourAt: 0, tourIdx: 0, lastScreenDraw: 0, userMoved: false, fitR: 0, fitDist: 0, home: new THREE.Vector3(),
      look: { idx: 0, at: 0 }, blinkAt: 0, nextBlink: 0, coreHit, ringMat, arcLabels: [] as any[], mini: null as HTMLCanvasElement | null,
    };
    api.current = state; state.mini = miniRef.current;

    const resize = () => {
      const w = el.clientWidth, h = el.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false); camera.aspect = w / h;
      // keep the horizontal view under ~84° so wide, short panels don't fisheye-stretch the edges
      camera.fov = Math.min(55, (2 * Math.atan(Math.tan((84 * Math.PI) / 360) / camera.aspect) * 180) / Math.PI);
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(() => { resize(); fit(false); }); ro.observe(el); resize();
    controls.addEventListener('start', () => { state.userMoved = true; props.current.tools.manual(); });
    // frame the whole constellation (until the user zooms or orbits; double-click empty space to re-frame)
    function fit(force: boolean) {
      const L = state.layout; if (!L || props.current.view !== 'third') return;
      if (state.userMoved && !force) return;
      // project every node (+ task screens and the core's antennae) and find the distance where they fill ~85 % of the view
      const pts: THREE.Vector3[] = [new THREE.Vector3(0, 3.2, 0), new THREE.Vector3(0, -3.2, 0)];
      for (const a of L.ordered as Agent[]) { const v = L.aPos.get(a.threadId); pts.push(v.clone().add(new THREE.Vector3(0, -1.6, 0))); pts.push(v.clone().add(new THREE.Vector3(0, isLive(a.status) ? 4.5 : 1, 0))); }
      for (const v of L.tPos.values() as Iterable<THREE.Vector3>) { pts.push(v.clone().add(new THREE.Vector3(0, 1.2, 0))); pts.push(v.clone().add(new THREE.Vector3(0, -0.8, 0))); }
      // orbit around the middle of everything (core included), not always the core: a lopsided scene then fills the view
      let x0 = -3.2, x1 = 3.2, z0 = -3.2, z1 = 3.2; for (const q of pts) { x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); z0 = Math.min(z0, q.z); z1 = Math.max(z1, q.z); }
      state.home.set((x0 + x1) / 2, 0, (z0 + z1) / 2);
      const centre = state.home;
      const cam = camera.clone(); const dir = camera.position.clone().sub(controls.target); if (dir.lengthSq() < 1e-6) dir.set(0, 11, 30); dir.normalize();
      // the orbit framing must hold from every side: test 8 azimuths at the current elevation
      const el = Math.asin(Math.max(-0.95, Math.min(0.95, dir.y)));
      const dirs = Array.from({ length: 8 }, (_, i) => { const az = (TAU * i) / 8; return new THREE.Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)); });
      const fits = (d: number) => {
        for (const dv of dirs) {
          cam.position.copy(centre).addScaledVector(dv, d); cam.lookAt(centre); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
          for (const q of pts) { const n = q.clone().project(cam); if (n.z > 1 || Math.abs(n.x) > 0.92 || Math.abs(n.y) > 0.88) return false; }
        }
        return true;
      };
      let lo = 6, hi = 220; for (let i = 0; i < 22; i++) { const mid = (lo + hi) / 2; if (fits(mid)) hi = mid; else lo = mid; }
      state.fitDist = hi;
      controls.maxDistance = Math.max(80, state.fitDist * 1.8);
      if (force) state.userMoved = false;
    }
    state.fit = fit;
    const quality = sceneTools('quantum',p.tools,renderer,scene,camera,controls,()=>fit(true),()=>{state.userMoved=true;});

    const io = new IntersectionObserver(([e]) => { state.visible = e.isIntersecting; }); io.observe(el);

    // ---------- picking ----------
    const ray = new THREE.Raycaster(); const ndc = new THREE.Vector2();
    const pickAt = (ev: PointerEvent | MouseEvent) => {
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = ray.intersectObjects(state.pick, false).find(h=>h.object.visible && h.object.parent?.visible);
      return hit?.object?.userData || null;
    };
    let lastMove = 0; let down: { x: number; y: number } | null = null;
    const onMove = (ev: PointerEvent) => {
      const P = props.current;
      if (P.view === 'first' && state.fp.drag) {
        state.fp.yaw -= (ev.clientX - state.fp.drag.x) * 0.004; state.fp.pitch -= (ev.clientY - state.fp.drag.y) * 0.004;
        state.fp.pitch = Math.max(-1.3, Math.min(1.3, state.fp.pitch)); state.fp.drag = { x: ev.clientX, y: ev.clientY };
        return;
      }
      if (Date.now() - lastMove < 40) return; lastMove = Date.now();
      const u = pickAt(ev); const r = el.getBoundingClientRect();
      const key = u?.key || null;
      if (key !== state.hover) { state.hover = key; applyHighlight(); }
      setTip(u ? { x: ev.clientX - r.left, y: ev.clientY - r.top, text: u.tip } : null);
      renderer.domElement.style.cursor = u ? 'pointer' : P.view === 'first' ? 'grab' : 'default';
    };
    const onDown = (ev: PointerEvent) => {
      down = { x: ev.clientX, y: ev.clientY }; controls.autoRotate = false;
      if (props.current.view === 'first') { state.fp.drag = { x: ev.clientX, y: ev.clientY }; renderer.domElement.setPointerCapture(ev.pointerId); }
    };
    const onUp = (ev: PointerEvent) => {
      state.fp.drag = null;
      if (down && Math.hypot(ev.clientX - down.x, ev.clientY - down.y) < 5) {
        const u = pickAt(ev); const P = props.current;
        if (u?.type === 'link') P.onSelect(u.key.slice(2));
        else if (u?.type === 'agent') { if (P.view === 'first') { state.fp.agent = u.id; enterFirst(true); } else P.onSelect(P.selected === u.id ? null : u.id); }
        else if (u?.type === 'target') P.onFocus(P.focus === u.id ? null : u.id);
        else if (!u && P.view === 'third') { P.onSelect(null); P.onFocus(null); }
      }
      down = null;
      setTimeout(() => { controls.autoRotate = !reduced() && props.current.view === 'third' && !props.current.selected; }, 4000);
    };
    const onDbl = (ev: MouseEvent) => { if (!props.current.tools.options.locked && !pickAt(ev) && props.current.view === 'third') { props.current.onSelect(null); fit(true); } };
    renderer.domElement.addEventListener('dblclick', onDbl);
    const onLeave = () => { state.fp.drag=null;down=null;setTip(null); if (state.hover) { state.hover = null; applyHighlight(); } };
    renderer.domElement.addEventListener('pointermove', onMove);
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);
    renderer.domElement.addEventListener('pointerleave', onLeave);

    // ---------- keyboard (only while the map has focus) ----------
    const onKey = (ev: KeyboardEvent) => {
      const P = props.current; if(P.tools.options.locked) return; const k = ev.key.toLowerCase();
      if (ev.type === 'keyup') { state.fp.keys.delete(k); return; }
      if (P.view !== 'first') { if (k === 'f') P.onView('first'); return; }
      if (k === 'escape') { P.onView('third'); ev.preventDefault(); return; }
      if (k === ']' || k === 'arrowright' && ev.shiftKey) { cycle(1); ev.preventDefault(); return; }
      if (k === '[' || k === 'arrowleft' && ev.shiftKey) { cycle(-1); ev.preventDefault(); return; }
      if (['w', 'a', 's', 'd', 'q', 'e', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) { state.fp.keys.add(k); ev.preventDefault(); }
    };
    const clearKeys=()=>state.fp.keys.clear();
    el.addEventListener('blur',clearKeys);
    el.addEventListener('keydown', onKey); el.addEventListener('keyup', onKey);

    // ---------- helpers that need the scene ----------
    function cycle(d: number) {
      const L = state.layout; if (!L?.ordered.length) return;
      const ids = L.ordered.map((a: Agent) => a.threadId);
      const i = Math.max(0, ids.indexOf(state.fp.agent));
      state.fp.agent = ids[(i + d + ids.length) % ids.length];
      enterFirst(true);
    }
    function enterFirst(reaim: boolean) {
      const L = state.layout; if (!L) return;
      const P = props.current;
      if (!state.fp.agent || !L.aPos.has(state.fp.agent)) state.fp.agent = (P.selected && L.aPos.has(P.selected) ? P.selected : L.ordered[0]?.threadId) || null;
      const id = state.fp.agent; if (!id) return;
      const ap: THREE.Vector3 = L.aPos.get(id);
      const out = ap.clone().setY(0); if (out.lengthSq() < 1e-4) out.set(0, 0, 1); out.normalize();
      state.fp.eye.copy(ap).addScaledVector(out, 0.9).add(new THREE.Vector3(0, 0.75, 0));
      if (reaim) {
        // look toward the weighted centre of this agent's targets (busiest first), else straight out
        const look = new THREE.Vector3(); let wsum = 0;
        for (const l of P.links) if (l.agent === id) { const tp = L.tPos.get(l.target); if (tp) { const w = (l.active ? 4 : 1) * Math.sqrt(l.count); look.addScaledVector(tp, w); wsum += w; } }
        const dir = wsum ? look.divideScalar(wsum).sub(state.fp.eye).normalize() : out;
        state.fp.yaw = Math.atan2(dir.x, dir.z); state.fp.pitch = Math.asin(Math.max(-0.9, Math.min(0.9, dir.y)));
      }
      setHud(P.agents.find(a => a.threadId === id) || null);
      applyHighlight();
    }
    state.enterFirst = enterFirst; state.cycle = cycle;

    function applyHighlight() {
      const P = props.current;
      const active = state.hover || (P.focus ? 't:' + P.focus : P.view === 'first' && state.fp.agent ? 'a:' + state.fp.agent : P.selected ? 'a:' + P.selected : null);
      let rel: Set<string> | null = null;
      if (active && (!P.tools.tracing || state.hover)) {
        rel = new Set([active]);
        for (const l of P.links) { if (active === 'a:' + l.agent) rel.add('t:' + l.target); if (active === 't:' + l.target) rel.add('a:' + l.agent); }
        for (const l of P.agentLinks) { if (active === 'a:' + l.from) rel.add('a:' + l.to); if (active === 'a:' + l.to) rel.add('a:' + l.from); }
      }
      for (const [k, n] of state.nodes) {
        const on = !rel || rel.has(k);
        n.mat.opacity = on ? 1 : 0.15; if (n.halo) n.halo.material.opacity = on ? n.haloBase : 0.05;
        if (n.label) { n.label.material.opacity = on ? 1 : 0.2; n.label.visible = n.labelAlways || (!!rel && rel.has(k)); }
      }
      for (const o of state.linkObjs) {
        const on = !rel || (rel.has('a:' + o.agent) && rel.has('t:' + o.target) && (active === 'a:' + o.agent || active === 't:' + o.target));
        o.arrow.material.opacity=on?1:.06;
        o.tube.visible=o.active || P.tools.options.trails || P.tools.options.heat;
        o.trail.visible=!o.tube.visible;
        o.trail.material.opacity=on?o.base:.04;
        o.mat.opacity = on ? (P.tools.options.trails && !o.active?trailOpacity(o.lastAt,P.tools.clock):o.base) : 0.05; for (const ph of o.photons) ph.visible = on;
      }
      // in 1st person, hide your own body and screen
      for (const [k, n] of state.nodes) if (n.type === 'agent') n.group.visible = !(P.view === 'first' && k === 'a:' + state.fp.agent);
    }
    state.applyHighlight = applyHighlight;

    // ---------- loop ----------
    const clock = new THREE.Clock(); let raf = 0; const tmpQ = new THREE.Quaternion(); const tmpM = new THREE.Matrix4();
    const dirV = new THREE.Vector3(); const upV = new THREE.Vector3(0, 1, 0);
    const frame = () => {
      raf = requestAnimationFrame(frame);
      if (!state.visible || document.hidden) { clock.getDelta(); return; }
      const dt = Math.min(clock.getDelta(), 0.05); const t = clock.elapsedTime; const P = props.current;
      const opt = P.tools.options;
      const still = reduced() || opt.paused || !opt.effects;
      quality(opt.quality);
      stars.visible=opt.effects;
      controls.autoRotate=false;
      controls.enableDamping=!still;
      controls.enabled=!opt.locked && P.view==='third';
      if (!still) {
        ring1.rotation.z += dt * 0.6; ring2.rotation.x += dt * 0.35; avatar.position.y = Math.sin(t * 1.4) * 0.12;
        stars.rotation.y += dt * 0.004;
        for (const s of state.spins) s.rotation.z += dt * 1.2;
        for (const pu of state.pulses) { const k = 1 + Math.sin(t * pu.speed + pu.phase) * pu.amp; pu.obj.scale.setScalar(pu.base * k); }
        for (const ph of state.photons) { ph.t = (ph.t + dt * ph.speed) % 1; ph.curve.getPointAt(ph.t, ph.obj.position); }
      }
      // Dnyan at the core: watches the selected agent, else glances between live agents, else looks at you
      if (!still) {
        const L = state.layout; let tgt: THREE.Vector3 | null = null;
        if (P.selected && L?.aPos.get(P.selected)) tgt = L.aPos.get(P.selected);
        else if (P.focus && L?.tPos.get(P.focus)) tgt = L.tPos.get(P.focus);
        else {
          const live = (L?.ordered || []).filter((a: Agent) => isLive(a.status));
          if (live.length) { if (Date.now() - state.look.at > 4000) { state.look.at = Date.now(); state.look.idx = (state.look.idx + 1) % live.length; } tgt = L.aPos.get(live[state.look.idx % live.length].threadId); }
        }
        const goal = tgt ? tgt.clone() : camera.position.clone();
        const yaw = Math.atan2(goal.x, goal.z), pitch = Math.atan2(goal.y - avatar.position.y * CORE_SCALE, Math.hypot(goal.x, goal.z));
        let d = yaw - avatar.rotation.y; d = Math.atan2(Math.sin(d), Math.cos(d));
        avatar.rotation.y += d * (still ? 1 : Math.min(1, dt * 2.2));
        avatar.rotation.x += (-Math.max(-0.5, Math.min(0.5, pitch)) - avatar.rotation.x) * (still ? 1 : Math.min(1, dt * 2.2));
        const ag: Agent[] = P.agents || [];
        const emo: Emotion = ag.some(a => a.asking?.length) ? 'surprised' : ag.some(a => a.status === 'failed') && !ag.some(a => isLive(a.status)) ? 'worried'
          : P.selected ? 'happy' : ag.some(a => isLive(a.status)) ? (Math.floor(t / 9) % 3 === 2 ? 'happy' : 'focused') : 'neutral';
        const now = performance.now(); if (!still && now > state.nextBlink) { state.blinkAt = now; state.nextBlink = now + 2200 + Math.random() * 3600; }
        dnyan.setFace(emo, [Math.max(-1, Math.min(1, d * 0.8)), 0.1], now - state.blinkAt < 130 ? 1 : 0, 0);
        dnyan.antennae.forEach((a, i) => { a.rotation.z = (i ? 1 : -1) * -0.32 + (still ? 0 : Math.sin(t * 2.2 + i) * 0.06); });
      }
      // smooth auto-framing in 3rd person
      if (!opt.locked && P.view === 'third' && !state.userMoved && state.fitDist && !P.selected && !P.focus && !P.tour) {
        const off = camera.position.clone().sub(controls.target); const len = off.length();
        if (Math.abs(len - state.fitDist) > 0.05) camera.position.copy(controls.target).addScaledVector(off.normalize(), len + (state.fitDist - len) * (still ? 1 : 0.06));
      }
      // labels keep a readable size when zoomed out (grow with distance, never shrink below their base)
      if (!state.labelTick || ++state.labelTick % 3 === 0) {
        state.labelTick = state.labelTick || 1;
        const wp = new THREE.Vector3();
        const pinned = P.focus?'t:'+P.focus:P.selected?'a:'+P.selected:'';
        const labels:THREE.Sprite[]=[];
        for (const [key,n] of state.nodes) {
          const label=n.label;
          const priority=key===pinned || key===state.hover;
          label.visible=n.group.visible && (priority || (label.material.opacity===1 &&
            (opt.labels==='Detailed' || n.live || n.active || (opt.labels==='Auto' && n.labelAlways))));
          if (!label.visible) continue;
          label.getWorldPosition(wp);
          label.scale.copy(label.userData.base).multiplyScalar(Math.max(1, Math.min(3, camera.position.distanceTo(wp)/24)));
          if(priority) labels.unshift(label); else labels.push(label);
        }
        for(const label of state.arcLabels) {
          label.visible=opt.labels!=='Sparse';
          if(label.visible) labels.push(label);
        }
        placeLabels(camera,labels);
      }
      // mini-map while zoomed in or in 1st person
      if (state.mini && Date.now() - (state.miniAt || 0) > 150) { state.miniAt = Date.now(); drawMini(state, camera, controls, P); }
      // task screens face the camera; redraw once a second (timers)
      const redraw = Date.now() - state.lastScreenDraw > 1000;
      for (const sc of state.screens) {
        sc.group.visible=sc.id===P.selected || (!P.selected && !P.focus && opt.labels!=='Sparse' && (opt.labels==='Detailed'||state.screens.length<=4));
        sc.group.quaternion.copy(camera.quaternion);
        if (redraw) { const a = P.agents.find(x => x.threadId === sc.id); if (a) { drawScreen(sc.canvas, a); sc.tex.needsUpdate = true; } }
      }
      if (redraw) state.lastScreenDraw = Date.now();

      // tour: jump to the next agent every 8 s
      if (!opt.locked && !opt.paused && P.tour && state.layout?.ordered.length && Date.now() - state.tourAt > 8000) {
        state.tourAt = Date.now();
        const ids = state.layout.ordered.map((a: Agent) => a.threadId);
        state.tourIdx = (state.tourIdx + 1) % ids.length;
        if (P.view === 'first') { state.fp.agent = ids[state.tourIdx]; enterFirst(true); }
        else state.goal.copy(state.layout.aPos.get(ids[state.tourIdx]));
      }

      if (opt.locked) { controls.enabled=false; } else if (P.view === 'third') {
        if (!P.tour) {
          const L = state.layout;
          let fl: THREE.Vector3 | null = null;
          if (P.follow && !P.selected && !P.focus && L) {
            // follow live: the agent with the newest action
            let best = '', bestAt = '';
            for (const a of P.agents) { const at = a.doing?.since || a.lastAction?.at || ''; if (isLive(a.status) && at > bestAt) { bestAt = at; best = a.threadId; } }
            if (best) fl = L.aPos.get(best) || null;
          }
          const g = (P.selected && L?.aPos.get(P.selected)) || (P.focus && L?.tPos.get(P.focus)) || fl || null;
          if(g || !state.userMoved) state.goal.copy(g || state.home); else state.goal.copy(controls.target);
        }
        const delta = state.goal.clone().sub(controls.target).multiplyScalar(still?1:1-Math.exp(-dt*10));
        controls.target.add(delta); camera.position.add(delta);
        controls.update();
      } else {
        controls.enabled = false;
        const fp = state.fp; const sp = dt * 6;
        const fwd = new THREE.Vector3(Math.sin(fp.yaw), 0, Math.cos(fp.yaw)); const right = new THREE.Vector3(fwd.z, 0, -fwd.x);
        if (fp.keys.has('w') || fp.keys.has('arrowup')) fp.eye.addScaledVector(fwd, sp);
        if (fp.keys.has('s') || fp.keys.has('arrowdown')) fp.eye.addScaledVector(fwd, -sp);
        if (fp.keys.has('a') || fp.keys.has('arrowleft')) fp.eye.addScaledVector(right, sp);
        if (fp.keys.has('d') || fp.keys.has('arrowright')) fp.eye.addScaledVector(right, -sp);
        if (fp.keys.has('e')) fp.eye.y += sp; if (fp.keys.has('q')) fp.eye.y -= sp;
        camera.position.lerp(fp.eye, still ? 1 : 0.08);
        dirV.set(Math.sin(fp.yaw) * Math.cos(fp.pitch), Math.sin(fp.pitch), Math.cos(fp.yaw) * Math.cos(fp.pitch));
        tmpM.lookAt(camera.position, camera.position.clone().add(dirV), upV);
        tmpQ.setFromRotationMatrix(tmpM);
        camera.quaternion.slerp(tmpQ, still ? 1 : 0.12);
      }
      renderer.render(scene, camera);
    };
    frame();

    return () => {
      p.tools.camera.current=null; cancelAnimationFrame(raf); ro.disconnect(); io.disconnect();
      el.removeEventListener('blur',clearKeys);
      el.removeEventListener('keydown', onKey); el.removeEventListener('keyup', onKey); renderer.domElement.removeEventListener('dblclick', onDbl);
      clearWorld(state); controls.dispose();
      scene.traverse((o: any) => { o.geometry?.dispose?.(); const m = o.material; (Array.isArray(m) ? m : m ? [m] : []).forEach((x: any) => { x.map?.dispose?.(); x.dispose?.(); }); });
      renderer.dispose(); renderer.domElement.remove(); api.current = null;
    };
  }, []);

  // ---------- (re)build the constellation when the data changes ----------
  useEffect(() => {
    const st = api.current; if (!st) return;
    // structure (what exists and which links are live) rebuilds the scene; everything else (status, counts, selection) updates in place
    const sig = JSON.stringify([p.tools.options.heat,p.tools.options.trails,p.tools.options.heat || p.tools.options.trails ? p.links.map(l=>[l.count,l.lastAt]):null,p.agents.map(a => a.threadId).sort(), p.targets.map(t => t.id).sort(), p.links.map(l => l.agent + '>' + l.target).sort(), p.agentLinks.map(l => l.from + '>' + l.to).sort()]);
    if (sig !== st.sig) {
      const first = !st.layout; st.sig = sig; build(st, p); st.fit?.(first); if (p.view === 'first') st.enterFirst(false);
      st.builds = (st.builds || 0) + 1; if (host.current) host.current.dataset.builds = String(st.builds);
    } else refresh(st, p);
    st.applyHighlight();
    if (p.view === 'first' && st.fp.agent) setHud(p.agents.find(a => a.threadId === st.fp.agent) || null);
  }, [p.agents, p.targets, p.links, p.agentLinks, p.selected,p.tools.options.heat,p.tools.options.trails]);
  useEffect(() => { if (p.fitSignal) { api.current?.fit?.(true); } }, [p.fitSignal]);
  // core rings follow the lowest remaining provider quota; hover the core for details
  useEffect(() => {
    const st = api.current; if (!st) return;
    const q = p.quota; st.ringMat.color.set(!q ? BRAND : q.tone === 'bad' ? '#ef4444' : q.tone === 'warn' ? '#f59e0b' : BRAND);
    st.coreHit.userData.tip = q ? `Dnyan AI · lowest quota ${q.pct}% (${q.label})` : 'Dnyan AI';
  }, [p.quota]);

  useEffect(() => {
    const st = api.current; if (!st) return;
    if (p.view === 'first') { st.fp.agent = p.selected || st.fp.agent; st.enterFirst(true); host.current?.focus(); }
    else {
      setHud(null);
      st.controls.autoRotate = false;
      // come back out to an overview position
      if (st.camera.position.length() < 12) st.camera.position.set(0, 11, (st.layout?.R2 || 14) + 16);
      st.applyHighlight();
    }
  }, [p.view]);
  useEffect(() => { const st = api.current; if (!st) return; if (p.view === 'first' && p.selected) { st.fp.agent = p.selected; st.enterFirst(true); } st.controls.autoRotate = false; st.applyHighlight(); }, [p.selected, p.focus]);

  if (fail) return <div className="q3d-fail">{fail}</div>;
  return (
    <div ref={host} className={`q3d ${p.view}`} tabIndex={0} aria-label="3D connection map. In 1st person: drag to look, W A S D to move, [ and ] to switch agent, Escape for 3rd person.">
      <canvas ref={miniRef} className="q3d-mini" width={300} height={300} aria-hidden />
      {tip && <div className="q3d-tip" style={{ left: tip.x + 14, top: tip.y + 10 }}>{tip.text}</div>}
      {p.view === 'first' && (
        <>
          <div className="q3d-cross" aria-hidden />
          <div className="q3d-hud">
            {hud ? <>
              <div className="q3d-hud-top"><span className={`orb s-${hud.status}`} /> <strong>{clip(hud.title, 48)}</strong> <span className="q3d-hud-st">{STATUS_LABEL[hud.status] || hud.status}</span></div>
              <div className="q3d-hud-now">{hud.asking?.length ? '❓ ' + clip(hud.asking[0].questions?.[0]?.question || hud.asking[0].label, 120)
                : hud.doing ? `${hud.doing.verb}: ${clip(hud.doing.label, 120)}` : hud.lastAction ? 'Last: ' + clip(hud.lastAction.label, 120) : 'No activity in this window'}</div>
              <div className="q3d-hud-links">{(hud.accessing || []).slice(0, 6).map((t: any) => <span key={t.id} className={`tchip k-${t.kind}`}><span className="tdot" />{clip(t.label, 22)}<span className="tcount">{t.count}</span></span>)}</div>
            </> : <span>No agent</span>}
          </div>
          <div className="q3d-keys">
            <button className="btn small" onClick={() => api.current?.cycle(-1)}>◀ Prev agent</button>
            <span>Drag to look · <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> move · <kbd>Q</kbd>/<kbd>E</kbd> down/up · <kbd>[</kbd> <kbd>]</kbd> agent · <kbd>Esc</kbd> 3rd person</span>
            <button className="btn small" onClick={() => api.current?.cycle(1)}>Next agent ▶</button>
          </div>
        </>
      )}
    </div>
  );
}

// ---------- mini-map ----------
function drawMini(st: any, camera: THREE.PerspectiveCamera, controls: any, P: Props) {
  const c: HTMLCanvasElement = st.mini; const L = st.layout; if (!c || !L) return;
  const zoomed = P.view === 'first' || (st.fitDist && camera.position.distanceTo(controls.target) < st.fitDist * 0.55);
  c.style.opacity = zoomed ? '1' : '0'; if (!zoomed) return;
  const g = c.getContext('2d')!; const S = c.width, H = S / 2;
  let R = 6; for (const v of [...L.aPos.values(), ...L.tPos.values()] as THREE.Vector3[]) R = Math.max(R, Math.hypot(v.x, v.z));
  const k = (H - 14) / R; const X = (v: { x: number }) => H + v.x * k, Z = (v: { z: number }) => H + v.z * k;
  g.clearRect(0, 0, S, S);
  g.fillStyle = 'rgba(8,12,22,.82)'; g.beginPath(); g.arc(H, H, H - 2, 0, TAU); g.fill(); g.strokeStyle = 'rgba(249,115,22,.5)'; g.lineWidth = 2; g.stroke();
  for (const t of P.targets) { const v = L.tPos.get(t.id); if (!v) continue; g.fillStyle = (t as any).risk ? RISK_COLOR : KIND_COLOR[t.kind] || '#94a3b8'; g.beginPath(); g.arc(X(v), Z(v), t.active ? 5 : 3.2, 0, TAU); g.fill(); }
  for (const a of P.agents) { const v = L.aPos.get(a.threadId); if (!v) continue; g.fillStyle = STATUS_COLOR[a.status] || '#94a3b8'; g.fillRect(X(v) - 4, Z(v) - 4, 8, 8); }
  g.fillStyle = BRAND; g.beginPath(); g.arc(H, H, 7, 0, TAU); g.fill();
  // camera: position + view direction
  const cp = camera.position; const dir = new THREE.Vector3(); camera.getWorldDirection(dir);
  const cx = Math.max(8, Math.min(S - 8, X(cp))), cz = Math.max(8, Math.min(S - 8, Z(cp))); const ang = Math.atan2(dir.z, dir.x);
  g.save(); g.translate(cx, cz); g.rotate(ang); g.fillStyle = '#ffffff'; g.beginPath(); g.moveTo(12, 0); g.lineTo(-7, -7); g.lineTo(-3, 0); g.lineTo(-7, 7); g.closePath(); g.fill(); g.restore();
  g.strokeStyle = 'rgba(255,255,255,.35)'; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(cx, cz); g.lineTo(X(controls.target), Z(controls.target)); g.stroke(); g.setLineDash([]);
}

// ---------- scene building ----------
function clearWorld(st: any) {
  st.world.traverse((o: any) => {
    o.geometry?.dispose?.();
    const m = o.material; (Array.isArray(m) ? m : m ? [m] : []).forEach((x: any) => { if (x.map && x.map !== glowTex && x.map !== shieldTex) x.map.dispose(); x.dispose?.(); });
  });
  st.world.clear(); st.pick = []; st.photons = []; st.pulses = []; st.spins = []; st.screens = []; st.nodes = new Map(); st.linkObjs = []; st.arcLabels = [];
}

function build(st: any, p: Props) {
  clearWorld(st);
  if (st.coreHit) st.pick.push(st.coreHit);
  const L = layout(p.agents, p.targets); st.layout = L;
  const W = st.world as THREE.Group;
  const tById = new Map(p.targets.map(t => [t.id, t]));
  st.grid.scale.setScalar(Math.max(0.6, (L.R2 + 4) / 26));

  // core → agent beams
  for (const a of L.ordered) {
    const ap = L.aPos.get(a.threadId)!;
    const from = ap.clone().setY(0).normalize().multiplyScalar(CORE_KEEP - 0.3);
    const g = new THREE.BufferGeometry().setFromPoints([from, ap]);
    const m = new THREE.LineBasicMaterial({ color: BRAND, transparent: true, opacity: isLive(a.status) ? 0.55 : 0.18 });
    W.add(new THREE.Line(g, m));
  }
  // agent → agent (delegation)
  for (const l of p.agentLinks) {
    const a = L.aPos.get(l.from), b = L.aPos.get(l.to); if (!a || !b) continue;
    const mid = bendAround(a, b); mid.y += 1.3;
    const c = new THREE.QuadraticBezierCurve3(a, mid, b);
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(c.getPoints(40)), new THREE.LineDashedMaterial({ color: KIND_COLOR.agent, dashSize: 0.4, gapSize: 0.25, transparent: true, opacity: 0.8 }));
    line.computeLineDistances(); W.add(line, direction(c,KIND_COLOR.agent,.48));
  }
  // links
  const maxC = Math.max(1, ...p.links.map(l => l.count)); const now = p.tools.clock;
  for (const l of p.links) {
    const a = L.aPos.get(l.agent), b = L.tPos.get(l.target), tg = tById.get(l.target);
    if (!a || !b || !tg) continue;
    const col = p.tools.options.heat ? '#'+heat(l.count,maxC).getHexString() : KIND_COLOR[tg.kind] || '#94a3b8';
    const mid = bendAround(a, b);
    const curve = new THREE.QuadraticBezierCurve3(a.clone(), mid, b.clone());
    const recent = Math.max(0.25, 1 - (now - Date.parse(l.lastAt)) / (6 * 3600_000));
    const base = l.active ? 0.95 : 0.22 + recent * 0.35;
    const mat = new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: base, depthWrite: false, blending: l.active ? THREE.AdditiveBlending : THREE.NormalBlending });
    const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 32, 0.025 + 0.07 * Math.sqrt(l.count / maxC), 6, false), mat);
    const arrow=direction(curve,col,.45);

    W.add(tube,arrow);
    const trail = new THREE.Line(new THREE.BufferGeometry().setFromPoints(curve.getPoints(40)),new THREE.LineDashedMaterial({color:col,dashSize:.28,gapSize:.18,transparent:true}));
    trail.computeLineDistances();W.add(trail);
    const o = { lastAt:l.lastAt,arrow,trail,tube,agent: l.agent, target: l.target, mat, base, photons: [] as THREE.Object3D[], curve, col, active: false, recent };
    const data={type:'link',key:'a:'+l.agent,tip:l.count+' calls → '+tg.label+' · '+new Date(l.lastAt).toLocaleString()};
    tube.userData=data;arrow.userData=data;
    st.pick.push(tube,arrow);
    st.linkObjs.push(o);
    setLinkActive(st, o, !!l.active);
  }
  // targets
  const tRank = new Map([...p.targets].sort((x, y) => y.count - x.count).map((t, i) => [t.id, i]));
  for (const t of p.targets) {
    const pos = L.tPos.get(t.id)!; const col = KIND_COLOR[t.kind] || '#94a3b8';
    const g = new THREE.Group(); g.position.copy(pos); W.add(g);
    const r = 0.22 + Math.min(0.55, Math.log2(t.count + 1) * 0.11);
    const mat = new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: t.active ? 0.9 : 0.35, roughness: 0.35, metalness: 0.2, transparent: true });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(r, 24, 16), mat);
    mesh.userData = { type: 'target', id: t.id, key: 't:' + t.id, tip: `${t.label} · ${KIND_LABEL[t.kind] || t.kind} · ${t.count} uses · ${t.agents.length} agent(s)` };
    g.add(mesh); st.pick.push(mesh);
    const halo = glowSprite(col, r * 6, t.active ? 0.8 : 0.3); g.add(halo);
    const tPulse = { obj: halo, base: r * 6, amp: 0.25, speed: 4, phase: hash(t.id) * 6 }; if (t.active) st.pulses.push(tPulse);
    if (t.agents.length > 1) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(r + 0.32, 0.02, 6, 48), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.8 }));
      ring.rotation.x = Math.PI / 2 + hash(t.id) - 0.5; g.add(ring); st.spins.push(ring);
      const ring2 = ring.clone(); ring2.rotation.x += Math.PI / 2.2; g.add(ring2); st.spins.push(ring2);
    }
    if (t.risk) {
      const rr = new THREE.Mesh(new THREE.TorusGeometry(r + 0.55, 0.04, 8, 56), new THREE.MeshBasicMaterial({ color: RISK_COLOR, transparent: true, opacity: 0.9 }));
      rr.rotation.x = Math.PI / 2; g.add(rr);
      const sh = shieldSprite(0.62); sh.position.set(r + 0.35, r + 0.35, 0); g.add(sh);
    }
    const label = textSprite(clip(t.label, 28), { color: t.risk ? '#fecaca' : t.active ? '#ffffff' : '#cbd5e1', size: 22, weight: t.active || t.risk ? 700 : 500 });
    label.position.set(0, r + 0.55, 0); g.add(label);
    const tAlways = t.active || t.risk || (tRank.get(t.id) ?? 99) < 14; label.visible = tAlways;
    st.nodes.set('t:' + t.id, { type: 'target', group: g, mesh, mat, label, halo, haloBase: t.active ? 0.8 : 0.3, labelAlways: tAlways, active: !!t.active, pulse: tPulse });
  }
  // agents (+ task screens for live ones)
  L.ordered.forEach((a: Agent, rank: number) => {
    const pos = L.aPos.get(a.threadId)!; const col = STATUS_COLOR[a.status] || '#94a3b8'; const live = isLive(a.status);
    const g = new THREE.Group(); g.position.copy(pos); W.add(g);
    const mat = new THREE.MeshStandardMaterial({ color: '#0f172a', emissive: col, emissiveIntensity: live ? 0.9 : 0.4, roughness: 0.25, metalness: 0.6, transparent: true });
    const mesh = new THREE.Mesh(new THREE.IcosahedronGeometry(0.62, 2), mat);
    mesh.userData = { type: 'agent', id: a.threadId, key: 'a:' + a.threadId, tip: `${a.title} · ${a.project} · ${STATUS_LABEL[a.status] || a.status}` };
    g.add(mesh); st.pick.push(mesh);
    const shell = new THREE.Mesh(new THREE.IcosahedronGeometry(0.8, 1), new THREE.MeshBasicMaterial({ color: col, wireframe: true, transparent: true, opacity: 0.35 }));
    g.add(shell); st.spins.push(shell);
    const halo = glowSprite(col, 3, live ? 0.7 : 0.25); g.add(halo);
    const aPulse = { obj: halo, base: 3, amp: 0.18, speed: 3, phase: hash(a.threadId) * 6 }; if (live) st.pulses.push(aPulse);
    const label = textSprite(clip(a.title, 24), { color: '#f8fafc', size: 24, weight: 700 });
    label.position.set(0, -1.25, 0); g.add(label);
    const aAlways = live || p.selected === a.threadId || L.ordered.length <= 10 || rank < 8; label.visible = aAlways;
    const node = { type: 'agent', group: g, mat, mesh, shell, label, halo, haloBase: live ? 0.7 : 0.25, labelAlways: aAlways, status: a.status, live, pulse: aPulse };
    st.nodes.set('a:' + a.threadId, node);
    if (a.risk) { const sh = shieldSprite(0.55); sh.position.set(0.75, 0.75, 0); g.add(sh); }
    syncAlert(st, node, a.alert || null);
    if (live || p.selected === a.threadId) addScreen(st, a, node);
  });
  // project arc labels (busy maps only)
  if (L.ordered.length > 10) {
    const groups = new Map<string, THREE.Vector3>(); const sizes = new Map<string, number>();
    for (const a of L.ordered as Agent[]) { const k = a.project || 'no project'; const v = L.aPos.get(a.threadId)!.clone().setY(0).normalize(); groups.set(k, (groups.get(k) || new THREE.Vector3()).add(v)); sizes.set(k, (sizes.get(k) || 0) + 1); }
    if (groups.size > 1) for (const [k, v] of groups) {
      if ((sizes.get(k) || 0) < 2 || v.lengthSq() < 1e-4) continue;
      const lbl = textSprite(clip(k, 22) + ` · ${sizes.get(k)}`, { color: '#fdba74', size: 26, weight: 800 });
      lbl.position.copy(v.normalize().multiplyScalar(L.R1 + 2.3)).setY(2.2); W.add(lbl); st.arcLabels.push(lbl);
    }
  }
}

function setLinkActive(st: any, o: any, on: boolean) {
  if (o.active === on && (on ? o.photons.length : true)) return;
  o.active = on; o.base = on ? 0.95 : 0.22 + o.recent * 0.35; o.mat.opacity = o.base;
  o.mat.blending = on ? THREE.AdditiveBlending : THREE.NormalBlending; o.mat.needsUpdate = true;
  if (on) {
    for (let i = 0; i < 3; i++) {
      const ph = glowSprite(o.col, 0.75); const dot = glowSprite('#ffffff', 0.25); ph.add(dot);
      o.curve.getPointAt(i / 3, ph.position); // start on the link (reduced motion never moves them)
      st.world.add(ph); o.photons.push(ph);
      st.photons.push({ obj: ph, curve: o.curve, t: i / 3, speed: 0.35 + hash(o.target + i) * 0.15 });
    }
  } else {
    for (const ph of o.photons) { st.world.remove(ph); ph.traverse((x: any) => x.material?.dispose?.()); }
    st.photons = st.photons.filter((x: any) => !o.photons.includes(x.obj)); o.photons = [];
  }
}
function setPulse(st: any, pulse: any, on: boolean) {
  const i = st.pulses.indexOf(pulse);
  if (on && i < 0) st.pulses.push(pulse); else if (!on && i >= 0) { st.pulses.splice(i, 1); pulse.obj.scale.setScalar(pulse.base); }
}

/** Pulsing ring around an agent: red = failed, amber = stuck or asking you. */
function syncAlert(st: any, n: any, alert: string | null) {
  if (n.alert === alert) return;
  n.alert = alert;
  if (n.alertRing) { setPulse(st, n.alertPulse, false); n.group.remove(n.alertRing); n.alertRing.geometry.dispose(); n.alertRing.material.dispose(); n.alertRing = null; }
  if (!alert) return;
  const ring = new THREE.Mesh(new THREE.TorusGeometry(1.15, 0.06, 8, 64), new THREE.MeshBasicMaterial({ color: ALERT_COLOR[alert] || '#fbbf24', transparent: true, opacity: 0.95, depthWrite: false }));
  ring.rotation.x = Math.PI / 2; n.group.add(ring); n.alertRing = ring;
  n.alertPulse = { obj: ring, base: 1, amp: alert === 'failed' ? 0.12 : 0.08, speed: alert === 'failed' ? 5 : 3, phase: 0 }; setPulse(st, n.alertPulse, true);
}

/** In-place update for status / activity / selection changes (no rebuild). */
function refresh(st: any, p: Props) {
  const targetLabels=new Map(p.targets.map(t=>[t.id,t.label]));
  const lk = new Map(p.links.map(l => [l.agent + '>' + l.target, l]));
  for (const o of st.linkObjs) { const l = lk.get(o.agent + '>' + o.target); if(l){
      o.lastAt=l.lastAt;
      o.tube.userData.tip=l.count+' calls → '+(targetLabels.get(l.target)||l.target)+' · '+new Date(l.lastAt).toLocaleString();
    }
    if (l && !!l.active !== o.active) setLinkActive(st, o, !!l.active); }
  for (const t of p.targets) {
    const n = st.nodes.get('t:' + t.id);
    if(n)n.mesh.userData.tip=t.label+' · '+t.count+' uses · '+t.agents.length+' agents';
    if (!n || n.active === !!t.active) continue;
    n.active = !!t.active; n.mat.emissiveIntensity = n.active ? 0.9 : 0.35; n.haloBase = n.active ? 0.8 : 0.3; n.halo.material.opacity = n.haloBase;
    setPulse(st, n.pulse, n.active); if (n.active) { n.labelAlways = true; n.label.visible = true; }
  }
  for (const a of p.agents) {
    const n = st.nodes.get('a:' + a.threadId); if (!n) continue;
    const live = isLive(a.status);
    if (n.live !== live) { n.live = live; n.mat.emissiveIntensity = live ? 0.9 : 0.4; n.haloBase = live ? 0.7 : 0.25; n.halo.material.opacity = n.haloBase; setPulse(st, n.pulse, live); if (live) { n.labelAlways = true; n.label.visible = true; } }
    if (n.status !== a.status) {
      const col = STATUS_COLOR[a.status] || '#94a3b8'; n.status = a.status;
      n.mat.emissive.set(col); n.shell.material.color.set(col); n.halo.material.color.set(col);
      n.mesh.userData.tip = `${a.title} · ${a.project} · ${STATUS_LABEL[a.status] || a.status}`;
      const sc = st.screens.find((x: any) => x.id === a.threadId); if (sc) { sc.glow.material.color.set(col); sc.stem.material.color.set(col); }
    }
    syncAlert(st, n, a.alert || null);
    const want = isLive(a.status) || p.selected === a.threadId;
    const has = st.screens.some((x: any) => x.id === a.threadId);
    if (want && !has) addScreen(st, a, n);
    else if (!want && has) removeScreen(st, a.threadId);
  }
}
function removeScreen(st: any, id: string) {
  const i = st.screens.findIndex((x: any) => x.id === id); if (i < 0) return;
  const sc = st.screens[i]; st.screens.splice(i, 1);
  st.pick = st.pick.filter((o: any) => o !== sc.mesh);
  for (const o of [sc.group, sc.stem]) { o.parent?.remove(o); o.traverse((x: any) => { x.geometry?.dispose?.(); const m = x.material; if (m) { if (m.map && m.map !== glowTex) m.map.dispose(); m.dispose(); } }); }
}
function addScreen(st: any, a: Agent, n: any) {
  const g = n.group; const col = STATUS_COLOR[a.status] || '#94a3b8';
  {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360; drawScreen(canvas, a);
      const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
      const sg = new THREE.Group(); sg.position.set(0, 3.1, 0); g.add(sg);
      const screen = new THREE.Mesh(new THREE.PlaneGeometry(4.4, 2.475), new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide, depthWrite: false }));
      screen.userData = n.mesh.userData; st.pick.push(screen); sg.add(screen);
      const frameGlow = glowSprite(col, 6, 0.18); frameGlow.position.z = -0.05; sg.add(frameGlow);
      const stem = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0.75, 0), new THREE.Vector3(0, 1.85, 0)]), new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.7 }));
      g.add(stem);
      st.screens.push({ id: a.threadId, group: sg, canvas, tex, mesh: screen, glow: frameGlow, stem });
  }
}
