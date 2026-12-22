'use client';
// Dnyan AI mascot as a real 3D character (three.js, built from primitives, no model file).
//   - Every angle works: front, back, left, right, top of the head, or a free 3rd-person orbit.
//   - The face (eyes, lids, brows, mouth, blush, tears) is drawn on a canvas mapped onto the front of the head,
//     so an emotion is just a set of numbers (see FACES) and switching is instant.
//   - Activities (sleeping, reading, watching, tea, thinking, waving) add props and motion around the head.
// Loaded with next/dynamic (ssr:false) so three.js only downloads where the bot is shown.
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export type Emotion = 'neutral' | 'happy' | 'laugh' | 'wink' | 'love' | 'surprised' | 'thinking' | 'focused' | 'sad' | 'worried' | 'angry' | 'sleepy' | 'asleep';
export type Activity = 'none' | 'sleeping' | 'reading' | 'watching' | 'tea' | 'thinking' | 'wave';
export type BotView = 'third' | 'front' | 'back' | 'left' | 'right' | 'top';

export const EMOTIONS: [Emotion, string][] = [
  ['neutral', 'Neutral'], ['happy', 'Happy'], ['laugh', 'Laughing'], ['wink', 'Wink'], ['love', 'Love'], ['surprised', 'Surprised'], ['thinking', 'Thinking'],
  ['focused', 'Focused'], ['sad', 'Sad'], ['worried', 'Worried'], ['angry', 'Angry'], ['sleepy', 'Sleepy'], ['asleep', 'Asleep'],
];
export const ACTIVITIES: [Activity, string][] = [
  ['none', 'Idle'], ['sleeping', 'Sleeping'], ['reading', 'Reading a book'], ['watching', 'Watching a screen'], ['tea', 'Having tea'], ['thinking', 'Thinking'], ['wave', 'Waving'],
];
export const VIEWS: [BotView, string][] = [['third', '3rd person'], ['front', 'Front'], ['back', 'Back'], ['left', 'Left'], ['right', 'Right'], ['top', 'Top of head']];
/** The emotion an activity shows when no emotion is forced. */
export const ACTIVITY_EMOTION: Record<Activity, Emotion> = { none: 'neutral', sleeping: 'asleep', reading: 'focused', watching: 'happy', tea: 'happy', thinking: 'thinking', wave: 'laugh' };

// ---------- face spec ----------
type EyeShape = 'round' | 'arc' | 'closed' | 'heart' | 'x';
type Mouth = 'smile' | 'grin' | 'flat' | 'frown' | 'o' | 'wavy' | 'smirk' | 'small' | 'open';
type Face = {
  lidT: number; lidB: number;        // 0 = open, 1 = closed (upper / lower lid)
  eye: EyeShape; pupil: number;      // pupil scale
  brow: number; browY: number;       // brow angle (deg, + = inner end down, angry) and lift (deg)
  mouth: Mouth; blush?: boolean; tear?: boolean; winkL?: boolean;
  look?: [number, number];           // default gaze (-1..1)
};
const FACES: Record<Emotion, Face> = {
  neutral: { lidT: 0.06, lidB: 0, eye: 'round', pupil: 1, brow: 0, browY: 0, mouth: 'smile' },
  happy: { lidT: 0, lidB: 0.22, eye: 'round', pupil: 1.05, brow: -5, browY: 2, mouth: 'grin', blush: true },
  laugh: { lidT: 0, lidB: 0, eye: 'arc', pupil: 1, brow: -6, browY: 3, mouth: 'open', blush: true },
  wink: { lidT: 0, lidB: 0.15, eye: 'round', pupil: 1, brow: -4, browY: 2, mouth: 'smirk', winkL: true, blush: true },
  love: { lidT: 0, lidB: 0, eye: 'heart', pupil: 1, brow: -6, browY: 3, mouth: 'grin', blush: true },
  surprised: { lidT: 0, lidB: 0, eye: 'round', pupil: 0.62, brow: -3, browY: 6, mouth: 'o' },
  thinking: { lidT: 0.22, lidB: 0, eye: 'round', pupil: 0.95, brow: 6, browY: 1, mouth: 'smirk', look: [0.55, 0.6] },
  focused: { lidT: 0.34, lidB: 0.12, eye: 'round', pupil: 0.9, brow: 7, browY: -1, mouth: 'flat' },
  sad: { lidT: 0.32, lidB: 0, eye: 'round', pupil: 1.1, brow: -15, browY: 1, mouth: 'frown', tear: true, look: [0, -0.35] },
  worried: { lidT: 0.08, lidB: 0, eye: 'round', pupil: 0.85, brow: -13, browY: 3, mouth: 'wavy' },
  angry: { lidT: 0.32, lidB: 0.08, eye: 'round', pupil: 0.8, brow: 20, browY: -2, mouth: 'frown' },
  sleepy: { lidT: 0.62, lidB: 0.12, eye: 'round', pupil: 0.9, brow: -4, browY: -1, mouth: 'small', look: [0, -0.3] },
  asleep: { lidT: 1, lidB: 0, eye: 'closed', pupil: 1, brow: -3, browY: -1, mouth: 'o' },
};

// ---------- palette (from the 2D avatar) ----------
const C = { head: 0xfbeee0, frame: 0xf26b1d, orange: 0xf97316, deep: 0xc2410c, green: 0x22c55e, white: 0xffffff, dark: 0x1f2937 };
const CSS = { head: '#fbeee0', iris: '#f97316', irisDeep: '#c2410c', pupil: '#1c1410', line: '#c2410c', mouth: '#ea580c', mouthIn: '#7c2d12', tongue: '#fb7185', blush: 'rgba(251,113,133,.38)', tear: '#60a5fa', heart: '#ef4444' };

// face canvas covers azimuth -55..55 deg and elevation +45..-45 deg of the head sphere (equirectangular)
const AZ = 55, EL = 45, FW = 1024, FH = 768;
const EYE_AZ = 21, EYE_EL = 6, IRIS = 9.6, MOUTH_EL = -29;
const deg = (d: number) => (d * Math.PI) / 180;
const reduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

function drawFace(ctx: CanvasRenderingContext2D, f: Face, look: [number, number], blink: number, mouthOpen: number) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, FW, FH);
  // draw in degree space, y up
  ctx.setTransform(FW / (2 * AZ), 0, 0, -FH / (2 * EL), FW / 2, FH / 2);
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';

  const eye = (side: -1 | 1) => {
    const cx = side * EYE_AZ, cy = EYE_EL;
    const winked = f.winkL && side === -1;
    const shape: EyeShape = winked ? 'closed' : blink > 0.5 && (f.eye === 'round' || f.eye === 'heart') ? 'closed' : f.eye;
    if (shape === 'arc') { // ^ laughing
      ctx.strokeStyle = CSS.line; ctx.lineWidth = 2.1;
      ctx.beginPath(); ctx.moveTo(cx - 7, cy - 2.5); ctx.quadraticCurveTo(cx, cy + 9, cx + 7, cy - 2.5); ctx.stroke(); return;
    }
    if (shape === 'closed') { // ‿ closed, content
      ctx.strokeStyle = CSS.line; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(cx - 7.5, cy + 1); ctx.quadraticCurveTo(cx, cy - 5.5, cx + 7.5, cy + 1); ctx.stroke();
      if (f.eye === 'closed') { ctx.lineWidth = 1.1; for (const k of [-5, 0, 5]) { ctx.beginPath(); ctx.moveTo(cx + k, cy - 2.6 + Math.abs(k) * 0.3); ctx.lineTo(cx + k * 1.15, cy - 5 + Math.abs(k) * 0.3); ctx.stroke(); } }
      return;
    }
    if (shape === 'x') {
      ctx.strokeStyle = CSS.line; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(cx - 5, cy - 5); ctx.lineTo(cx + 5, cy + 5); ctx.moveTo(cx - 5, cy + 5); ctx.lineTo(cx + 5, cy - 5); ctx.stroke(); return;
    }
    if (shape === 'heart') {
      const s = 1.05;
      ctx.fillStyle = CSS.heart;
      ctx.beginPath(); ctx.moveTo(cx, cy - 8 * s);
      ctx.bezierCurveTo(cx - 12 * s, cy + 1 * s, cx - 6 * s, cy + 9 * s, cx, cy + 4 * s);
      ctx.bezierCurveTo(cx + 6 * s, cy + 9 * s, cx + 12 * s, cy + 1 * s, cx, cy - 8 * s); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,.75)'; ctx.beginPath(); ctx.ellipse(cx - 3.5, cy + 3.2, 1.6, 1.1, 0.5, 0, Math.PI * 2); ctx.fill();
      return;
    }
    // round: iris, pupil, highlights, then lids (head-coloured) clipped to the eye
    const lx = look[0] * 3.4, ly = look[1] * 3;
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, IRIS + 0.6, 0, Math.PI * 2); ctx.clip();
    const g = ctx.createRadialGradient(cx + lx * 0.4, cy + ly * 0.4 + 2, 1, cx, cy, IRIS);
    g.addColorStop(0, '#fdba74'); g.addColorStop(0.55, CSS.iris); g.addColorStop(1, CSS.irisDeep);
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, IRIS, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = CSS.pupil; ctx.beginPath(); ctx.arc(cx + lx, cy + ly, 5.1 * f.pupil, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(cx + lx - 2.1 * f.pupil, cy + ly + 2.2 * f.pupil, 1.7 * f.pupil, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(cx + lx + 1.9 * f.pupil, cy + ly - 1.8 * f.pupil, 0.8 * f.pupil, 0, Math.PI * 2); ctx.fill();
    const top = Math.min(1, Math.max(f.lidT, blink)), bot = f.lidB;
    ctx.fillStyle = CSS.head; ctx.strokeStyle = CSS.line; ctx.lineWidth = 1.3;
    if (top > 0.01) {
      const yL = cy + IRIS - 2 * IRIS * top;           // lid edge height at the centre
      const tilt = (side === -1 ? -1 : 1) * f.brow * 0.06; // angry/sad lids follow the brows
      ctx.beginPath(); ctx.moveTo(cx - IRIS - 1, cy + IRIS + 2); ctx.lineTo(cx - IRIS - 1, yL - tilt * 4);
      ctx.quadraticCurveTo(cx, yL - 2.2 * (1 - top), cx + IRIS + 1, yL + tilt * 4); ctx.lineTo(cx + IRIS + 1, cy + IRIS + 2); ctx.closePath(); ctx.fill();
      ctx.beginPath(); ctx.moveTo(cx - IRIS - 1, yL - tilt * 4); ctx.quadraticCurveTo(cx, yL - 2.2 * (1 - top), cx + IRIS + 1, yL + tilt * 4); ctx.stroke();
    }
    if (bot > 0.01) {
      const yB = cy - IRIS + 2 * IRIS * bot;
      ctx.beginPath(); ctx.moveTo(cx - IRIS - 1, cy - IRIS - 2); ctx.lineTo(cx - IRIS - 1, yB); ctx.quadraticCurveTo(cx, yB + 2.5, cx + IRIS + 1, yB);
      ctx.lineTo(cx + IRIS + 1, cy - IRIS - 2); ctx.closePath(); ctx.fill();
      ctx.beginPath(); ctx.moveTo(cx - IRIS - 1, yB); ctx.quadraticCurveTo(cx, yB + 2.5, cx + IRIS + 1, yB); ctx.stroke();
    }
    ctx.restore();
    ctx.strokeStyle = CSS.irisDeep; ctx.lineWidth = 0.9; ctx.beginPath(); ctx.arc(cx, cy, IRIS, 0, Math.PI * 2); ctx.stroke();
  };
  eye(-1); eye(1);

  // brows, above the frames
  ctx.strokeStyle = CSS.line; ctx.lineWidth = 2.2;
  for (const side of [-1, 1] as const) {
    const cx = side * EYE_AZ, cy = EYE_EL + 18.5 + f.browY;
    const a = deg(f.brow) * -side; // inner end (towards centre) goes down for + angles
    const dx = Math.cos(a) * 6.5, dy = Math.sin(a) * 6.5;
    ctx.beginPath(); ctx.moveTo(cx - dx, cy - dy); ctx.quadraticCurveTo(cx, cy + 1.2, cx + dx, cy + dy); ctx.stroke();
  }

  if (f.blush) { ctx.fillStyle = CSS.blush; for (const s of [-1, 1]) { ctx.beginPath(); ctx.ellipse(s * 33, -13, 6, 3.2, 0, 0, Math.PI * 2); ctx.fill(); } }
  if (f.tear) {
    ctx.fillStyle = CSS.tear; const tx = EYE_AZ + 5, ty = EYE_EL - 13;
    ctx.beginPath(); ctx.moveTo(tx, ty + 4); ctx.quadraticCurveTo(tx + 3, ty - 1, tx, ty - 3); ctx.quadraticCurveTo(tx - 3, ty - 1, tx, ty + 4); ctx.fill();
  }

  // mouth
  const my = MOUTH_EL;
  ctx.strokeStyle = CSS.mouth; ctx.lineWidth = 2.1;
  const open = (w: number, h: number, round = false) => {
    ctx.fillStyle = CSS.mouthIn; ctx.beginPath();
    if (round) ctx.ellipse(0, my, w, h, 0, 0, Math.PI * 2);
    else { ctx.moveTo(-w, my + 2); ctx.quadraticCurveTo(0, my + 2.6, w, my + 2); ctx.quadraticCurveTo(w * 0.8, my - h * 1.6, 0, my - h * 1.6); ctx.quadraticCurveTo(-w * 0.8, my - h * 1.6, -w, my + 2); }
    ctx.fill(); ctx.save(); ctx.clip();
    ctx.fillStyle = CSS.tongue; ctx.beginPath(); ctx.ellipse(0, my - h * 1.5, w * 0.55, h * 0.7, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    ctx.stroke();
  };
  switch (f.mouth) {
    case 'smile': ctx.beginPath(); ctx.moveTo(-15, my + 3); ctx.quadraticCurveTo(0, my - 9, 15, my + 3); ctx.stroke(); break;
    case 'grin': open(14, 3.6 + mouthOpen * 2); break;
    case 'open': open(15, 5 + mouthOpen * 3); break;
    case 'flat': ctx.beginPath(); ctx.moveTo(-9, my - 1); ctx.lineTo(9, my - 1); ctx.stroke(); break;
    case 'frown': ctx.beginPath(); ctx.moveTo(-11, my - 4); ctx.quadraticCurveTo(0, my + 4, 11, my - 4); ctx.stroke(); break;
    case 'o': open(3.4 + mouthOpen, 4.2 + mouthOpen, true); break;
    case 'small': ctx.beginPath(); ctx.moveTo(-5, my); ctx.quadraticCurveTo(0, my - 3, 5, my); ctx.stroke(); break;
    case 'smirk': ctx.beginPath(); ctx.moveTo(-10, my - 1); ctx.quadraticCurveTo(3, my - 4, 12, my + 3.5); ctx.stroke(); break;
    case 'wavy': ctx.beginPath(); ctx.moveTo(-11, my - 1); for (let x = -11; x <= 11; x += 1) ctx.lineTo(x, my - 1 + Math.sin((x + 11) * 0.85) * 1.6); ctx.stroke(); break;
  }
}

// ---------- geometry helpers ----------
function roundRect(w: number, h: number, r: number) {
  const s = new THREE.Shape(), x = -w / 2, y = -h / 2;
  s.moveTo(x + r, y); s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r); s.lineTo(x + w, y + h - r);
  s.quadraticCurveTo(x + w, y + h, x + w - r, y + h); s.lineTo(x + r, y + h); s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y); return s;
}
function frameGeo(w: number, h: number, r: number, t: number, depth: number) {
  const outer = roundRect(w, h, r); const inner = roundRect(w - 2 * t, h - 2 * t, Math.max(0.02, r - t));
  outer.holes.push(new THREE.Path(inner.getPoints(24).reverse()));
  return new THREE.ExtrudeGeometry(outer, { depth, bevelEnabled: true, bevelThickness: 0.012, bevelSize: 0.012, bevelSegments: 2, curveSegments: 16 });
}
function textSprite(text: string, color: string, px = 96) {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const x = c.getContext('2d')!; x.font = `800 ${px}px ui-sans-serif, system-ui`; x.textAlign = 'center'; x.textBaseline = 'middle';
  x.lineWidth = 8; x.strokeStyle = 'rgba(15,23,42,.55)'; x.strokeText(text, 64, 68); x.fillStyle = color; x.fillText(text, 64, 68);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return new THREE.Sprite(new THREE.SpriteMaterial({ map: t, transparent: true, depthWrite: false }));
}
function softDisc(color: string, size = 128) {
  const c = document.createElement('canvas'); c.width = c.height = size; const x = c.getContext('2d')!;
  const g = x.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2); g.addColorStop(0, color); g.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = g; x.fillRect(0, 0, size, size); const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

/** Builds the Dnyan AI head (skull, canvas face, glasses, ears, antennae, crown seam, back panel).
 *  Shared by the avatar view and the 3D connection map. Call `setFace` to draw an emotion. */
export function buildDnyanHead() {
    const mat = (color: number, o: Partial<THREE.MeshStandardMaterialParameters> = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.5, metalness: 0.05, ...o });
    const mHead = mat(C.head, { roughness: 0.62 }), mOrange = mat(C.orange, { roughness: 0.4 }), mFrame = mat(C.frame, { roughness: 0.35 }),
      mDeep = mat(C.deep), mGreen = mat(C.green, { emissive: C.green, emissiveIntensity: 0.35, roughness: 0.3 }), mWhite = mat(C.white, { roughness: 0.4 });

    const head = new THREE.Group();                          // tilts / turns
    const skull = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 48), mHead); head.add(skull);

    // face: canvas texture on a spherical cap just above the skull
    const faceCanvas = document.createElement('canvas'); faceCanvas.width = FW; faceCanvas.height = FH;
    const fctx = faceCanvas.getContext('2d')!;
    const faceTex = new THREE.CanvasTexture(faceCanvas); faceTex.colorSpace = THREE.SRGBColorSpace; faceTex.anisotropy = 4;
    const faceGeo = new THREE.SphereGeometry(1.004, 64, 48, deg(90 - AZ), deg(2 * AZ), deg(90 - EL), deg(2 * EL));
    const face = new THREE.Mesh(faceGeo, new THREE.MeshStandardMaterial({ map: faceTex, transparent: true, roughness: 0.6, polygonOffset: true, polygonOffsetFactor: -2 }));
    head.add(face);

    // glasses: two rounded-square frames + bridge + green gem
    const fGeo = frameGeo(0.62, 0.56, 0.15, 0.075, 0.05);
    for (const s of [-1, 1]) {
      const az = deg(EYE_AZ), el = deg(EYE_EL);
      const fr = new THREE.Mesh(fGeo, mFrame);
      fr.position.set(s * Math.sin(az) * 1.02, Math.sin(el) * 1.0, Math.cos(az) * 1.02 - 0.0);
      fr.rotation.y = s * az * 0.9; head.add(fr);
    }
    for (const s of [-1, 1]) {
      const a0 = new THREE.Vector3(s * 0.66, 0.2, 0.8), a1 = new THREE.Vector3(s * 0.9, 0.14, 0.12);
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.05, a0.distanceTo(a1)), mFrame);
      arm.position.copy(a0).add(a1).multiplyScalar(0.5); arm.lookAt(a1); head.add(arm);
    }
    const bridge = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.06, 0.05), mFrame); bridge.position.set(0, 0.2, 1.04); head.add(bridge);
    const gem = new THREE.Mesh(new THREE.SphereGeometry(0.045, 16, 12), mGreen); gem.position.set(0, 0.2, 1.08); head.add(gem);

    // ear pods
    for (const s of [-1, 1]) {
      const ear = new THREE.Group(); ear.position.set(s * 0.97, 0.02, 0); head.add(ear);
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.27, 0.2, 32), mOrange); cyl.rotation.z = Math.PI / 2; ear.add(cyl);
      const cap = new THREE.Mesh(new THREE.SphereGeometry(0.27, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2), mOrange);
      cap.rotation.z = -s * Math.PI / 2; cap.scale.set(1, 0.45, 1); cap.position.x = s * 0.1; ear.add(cap);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.27, 0.025, 8, 40), mDeep); ring.rotation.y = Math.PI / 2; ring.position.x = -s * 0.1; ear.add(ring);
    }

    // antennae (sway as springs)
    const antennae: THREE.Group[] = [];
    for (const s of [-1, 1]) {
      const a = new THREE.Group(); a.position.set(s * 0.38, 0.88, 0.05); a.rotation.z = -s * 0.32; head.add(a);
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 0.08, 20), mOrange); a.add(base);
      const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.72, 10), mOrange); rod.position.y = 0.38; a.add(rod);
      const ball = new THREE.Mesh(new THREE.SphereGeometry(0.16, 24, 16), mWhite); ball.position.y = 0.8; a.add(ball);
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.105, 20, 14), mGreen); dot.position.set(0, 0.8, 0.075); a.add(dot);
      const rim2 = new THREE.Mesh(new THREE.TorusGeometry(0.16, 0.022, 8, 32), mDeep); rim2.position.y = 0.8; a.add(rim2);
      antennae.push(a);
    }

    // top of head: seam ring + vent dots (seen from the top view)
    const seam = new THREE.Mesh(new THREE.TorusGeometry(0.62, 0.012, 8, 72), mat(0xe9d5c0)); seam.rotation.x = Math.PI / 2; seam.position.y = 0.785; head.add(seam);
    // back of head: orange service panel with vent slits and a status LED
    const panelShape = roundRect(0.7, 0.5, 0.1);
    for (let i = 0; i < 3; i++) { panelShape.holes.push(new THREE.Path(roundRect(0.46, 0.05, 0.025).getPoints(12).map(v => new THREE.Vector2(v.x, v.y + 0.12 - i * 0.1)).reverse())); }
    const panel = new THREE.Mesh(new THREE.ExtrudeGeometry(panelShape, { depth: 0.04, bevelEnabled: true, bevelThickness: 0.01, bevelSize: 0.01, bevelSegments: 2 }), mOrange);
    panel.position.set(0, 0.08, -0.955); panel.rotation.y = Math.PI; head.add(panel);
    const led = new THREE.Mesh(new THREE.SphereGeometry(0.035, 12, 10), mGreen); led.position.set(0.26, -0.22, -0.985); head.add(led);
    const tag = textSprite('D', '#f97316', 70); tag.scale.setScalar(0.24); tag.position.set(-0.26, -0.24, -1.0); head.add(tag);

    let sig = '';
    const setFace = (emo: Emotion, look: [number, number] = [0, 0], blink = 0, mouthOpen = 0) => {
      const k = `${emo}|${blink}|${look[0].toFixed(2)}|${look[1].toFixed(2)}|${mouthOpen.toFixed(1)}`;
      if (k === sig) return; sig = k; drawFace(fctx, FACES[emo], look, blink, mouthOpen); faceTex.needsUpdate = true;
    };
    return { head, antennae, faceTex, fctx, setFace, mat, mats: { mHead, mOrange, mFrame, mDeep, mGreen, mWhite } };
}

const CAM: Record<Exclude<BotView, 'third'>, [number, number, number]> = {
  front: [0, 0.25, 6.2], back: [0, 0.45, -6.2], left: [-6.2, 0.3, 0.01], right: [6.2, 0.3, 0.01], top: [0, 6.3, 1.2],
};

export type BotProps = {
  emotion?: Emotion | 'auto';
  activity?: Activity;
  view?: BotView;
  interactive?: boolean;   // drag to orbit / scroll to zoom
  followPointer?: boolean; // eyes track the mouse when idle
  className?: string;
  label?: string;
  onPoke?: () => void;     // clicked the bot
};

export default function DnyanBot3D(p: BotProps) {
  const host = useRef<HTMLDivElement>(null);
  const props = useRef(p); props.current = p;
  const [fail, setFail] = useState(false);

  useEffect(() => {
    const el = host.current!;
    let renderer: THREE.WebGLRenderer;
    try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true }); } catch { setFail(true); return; }
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.className = 'dbot-canvas';
    el.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 100);
    camera.position.set(4.1, 1.8, 5.3);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true; controls.dampingFactor = 0.08; controls.enablePan = false;
    controls.minDistance = 3; controls.maxDistance = 12; controls.target.set(0, 0.15, 0);
    controls.autoRotateSpeed = 0.9;

    scene.add(new THREE.HemisphereLight(0xfff7ed, 0x334155, 1.25));
    const key = new THREE.DirectionalLight(0xffffff, 1.6); key.position.set(3, 5, 4); scene.add(key);
    const rim = new THREE.DirectionalLight(0xfb923c, 1.4); rim.position.set(-4, 2, -4); scene.add(rim);
    const fill = new THREE.DirectionalLight(0x93c5fd, 0.35); fill.position.set(-3, -1, 3); scene.add(fill);

    const { head, antennae, faceTex, fctx, mat, mats: { mOrange } } = buildDnyanHead();
    const bot = new THREE.Group(); scene.add(bot);          // floats / bobs
    bot.add(head);
    // hands (floating mittens)
    const handGeo = new THREE.SphereGeometry(0.19, 24, 16);
    const handL = new THREE.Mesh(handGeo, mOrange), handR = new THREE.Mesh(handGeo, mOrange);
    handL.scale.set(1, 0.85, 0.8); handR.scale.set(1, 0.85, 0.8); bot.add(handL, handR);
    const restL = new THREE.Vector3(-1.05, -0.95, 0.35), restR = new THREE.Vector3(1.05, -0.95, 0.35);
    handL.position.copy(restL); handR.position.copy(restR);

    // ground shadow
    const shadow = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 2.6), new THREE.MeshBasicMaterial({ map: softDisc('rgba(0,0,0,.55)'), transparent: true, depthWrite: false }));
    shadow.rotation.x = -Math.PI / 2; shadow.position.y = -1.55; scene.add(shadow);

    // ----- props -----
    const props3 = new THREE.Group(); bot.add(props3);
    // book
    const book = new THREE.Group(); props3.add(book);
    const coverMat = mat(0x2563eb, { roughness: 0.6 }), pageMat = mat(0xfffbf2, { roughness: 0.9 });
    for (const s of [-1, 1]) {
      const half = new THREE.Group(); half.rotation.y = s * 0.28; book.add(half);
      const cover = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.82, 0.03), coverMat); cover.position.set(s * 0.31, 0, -0.02); half.add(cover);
      const pages = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.78, 0.06), pageMat); pages.position.set(s * 0.3, 0, 0.025); half.add(pages);
      for (let i = 0; i < 6; i++) { const line = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.018), new THREE.MeshBasicMaterial({ color: 0xcbd5e1 })); line.position.set(s * 0.3, 0.25 - i * 0.1, 0.056); half.add(line); }
    }
    const flip = new THREE.Group(); book.add(flip);
    const flipPage = new THREE.Mesh(new THREE.PlaneGeometry(0.58, 0.78), new THREE.MeshStandardMaterial({ color: 0xfffbf2, side: THREE.DoubleSide, roughness: 0.9 }));
    flipPage.position.x = 0.3; flip.position.z = 0.06; flip.add(flipPage);
    book.position.set(0, -0.92, 1.25); book.rotation.x = -1.05;
    // screen
    const screen = new THREE.Group(); props3.add(screen);
    const scrCanvas = document.createElement('canvas'); scrCanvas.width = 320; scrCanvas.height = 200;
    const sctx = scrCanvas.getContext('2d')!; const scrTex = new THREE.CanvasTexture(scrCanvas); scrTex.colorSpace = THREE.SRGBColorSpace;
    const bezel = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.98, 0.06), mat(0x111827, { roughness: 0.3 })); screen.add(bezel);
    const disp = new THREE.Mesh(new THREE.PlaneGeometry(1.38, 0.86), new THREE.MeshBasicMaterial({ map: scrTex })); disp.position.z = 0.032; screen.add(disp);
    const stand = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.5, 8), mat(0x374151)); stand.position.y = -0.7; screen.add(stand);
    screen.position.set(1.85, 0.05, 1.35); screen.rotation.y = -0.95;
    // tea mug
    const mug = new THREE.Group(); props3.add(mug);
    const cup = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.15, 0.32, 28, 1, true), mat(0xffffff, { side: THREE.DoubleSide })); mug.add(cup);
    const cupBottom = new THREE.Mesh(new THREE.CircleGeometry(0.15, 24), mat(0xffffff)); cupBottom.rotation.x = -Math.PI / 2; cupBottom.position.y = -0.16; mug.add(cupBottom);
    const tea = new THREE.Mesh(new THREE.CircleGeometry(0.16, 24), mat(0x9a3412, { roughness: 0.2 })); tea.rotation.x = -Math.PI / 2; tea.position.y = 0.1; mug.add(tea);
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.025, 8, 20, Math.PI * 1.3), mat(0xffffff)); handle.position.x = 0.19; handle.rotation.z = -Math.PI * 0.65; mug.add(handle);
    const band = new THREE.Mesh(new THREE.CylinderGeometry(0.172, 0.165, 0.06, 28, 1, true), mOrange); band.position.y = 0.02; mug.add(band);
    // floating sprites: Zzz, steam, bulb, question, hearts
    const zs = [0, 1, 2].map(i => { const s = textSprite('Z', '#93c5fd', 92 - i * 10); props3.add(s); return s; });
    const steamTex = softDisc('rgba(255,255,255,.7)', 64);
    const steam = [0, 1, 2, 3].map(() => { const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: steamTex, transparent: true, depthWrite: false })); props3.add(s); return s; });
    const bulb = textSprite('💡', '#fde047', 88); bulb.scale.setScalar(0.55); props3.add(bulb);
    const qmark = textSprite('?', '#fbbf24', 100); qmark.scale.setScalar(0.42); props3.add(qmark);
    const hearts = [0, 1, 2].map(() => { const s = textSprite('♥', '#f43f5e', 96); s.scale.setScalar(0.3); props3.add(s); return s; });

    // ----- interaction -----
    const ray = new THREE.Raycaster(); const ndc = new THREE.Vector2(); const pointer = { x: 0, y: 0, at: 0 };
    let down: { x: number; y: number } | null = null;
    const onMove = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      pointer.x = ((e.clientX - r.left) / r.width) * 2 - 1; pointer.y = -(((e.clientY - r.top) / r.height) * 2 - 1); pointer.at = performance.now();
    };
    const onDown = (e: PointerEvent) => { down = { x: e.clientX, y: e.clientY }; };
    const onUp = (e: PointerEvent) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) { down = null; return; }
      down = null;
      const r = el.getBoundingClientRect(); ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1));
      ray.setFromCamera(ndc, camera);
      if (ray.intersectObject(bot, true).length) { poke = performance.now(); props.current.onPoke?.(); }
    };
    el.addEventListener('pointermove', onMove); el.addEventListener('pointerdown', onDown); el.addEventListener('pointerup', onUp);
    window.addEventListener('pointermove', onMove);

    // ----- state -----
    let poke = 0, nextBlink = performance.now() + 2500, blinkUntil = 0, faceSig = '', lastView: BotView | '' = '', camGoal: THREE.Spherical | null = null, visible = true, raf = 0;
    const sph = new THREE.Spherical();
    const look: [number, number] = [0, 0];
    const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
    const v3 = new THREE.Vector3();

    const io = new IntersectionObserver(es => { visible = es[0]?.isIntersecting ?? true; if (visible && !raf) raf = requestAnimationFrame(tick); }, { threshold: 0.01 });
    io.observe(el);
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth || 1, h = el.clientHeight || 1;
      renderer.setSize(w, h, false); camera.aspect = w / h;
      // keep the whole bot in frame on tall/narrow hosts
      camera.fov = w / h < 0.9 ? 46 : 36; camera.updateProjectionMatrix();
    });
    ro.observe(el);

    const drawScreen = (t: number) => {
      sctx.fillStyle = '#0b1220'; sctx.fillRect(0, 0, 320, 200);
      sctx.fillStyle = '#f97316'; sctx.font = '700 15px ui-monospace, monospace'; sctx.fillText('localhost · all quiet', 14, 26);
      for (let i = 0; i < 14; i++) {
        const h = 30 + 50 * (0.5 + 0.5 * Math.sin(t * 1.3 + i * 0.7)) * (0.6 + 0.4 * Math.sin(i * 1.7));
        sctx.fillStyle = i % 5 === 0 ? '#22c55e' : '#38bdf8'; sctx.fillRect(16 + i * 21, 180 - h, 14, h);
      }
      sctx.strokeStyle = '#fbbf24'; sctx.lineWidth = 2; sctx.beginPath();
      for (let x = 0; x <= 290; x += 6) sctx.lineTo(16 + x, 70 + Math.sin(t * 2 + x * 0.05) * 14); sctx.stroke();
      scrTex.needsUpdate = true;
    };

    const t0 = performance.now();
    function tick(now: number) {
      raf = 0;
      if (!visible || document.hidden) return; // resumes via observer / visibilitychange
      raf = requestAnimationFrame(tick);
      const P = props.current, rm = reduced();
      const t = (now - t0) / 1000;
      const poked = now - poke < 1800;
      const act: Activity = poked ? 'wave' : (P.activity || 'none');
      const emo: Emotion = poked ? 'laugh' : P.emotion && P.emotion !== 'auto' ? P.emotion : ACTIVITY_EMOTION[act];
      const F = FACES[emo];

      // camera
      const view = P.view || 'third';
      if (view !== lastView) { lastView = view; camGoal = view === 'third' ? new THREE.Spherical().setFromVector3(v3.set(4.1, 1.8, 5.3)) : new THREE.Spherical().setFromVector3(v3.set(...CAM[view])); }
      controls.enabled = P.interactive !== false;
      controls.autoRotate = view === 'third' && !rm && P.interactive !== false && act !== 'watching' && act !== 'reading';
      if (camGoal) {
        // fly around the head on a sphere (never through it), shortest way round
        sph.setFromVector3(v3.copy(camera.position).sub(controls.target));
        let dT = camGoal.theta - sph.theta; dT = Math.atan2(Math.sin(dT), Math.cos(dT));
        const kk = rm ? 1 : 0.09;
        sph.theta += dT * kk; sph.phi += (camGoal.phi - sph.phi) * kk; sph.radius += (camGoal.radius - sph.radius) * kk; sph.makeSafe();
        camera.position.setFromSpherical(sph).add(controls.target); camera.lookAt(controls.target);
        if (Math.abs(dT) < 0.002 && Math.abs(camGoal.phi - sph.phi) < 0.002 && Math.abs(camGoal.radius - sph.radius) < 0.005) camGoal = null;
      }
      controls.update();

      // motion
      const bobAmp = rm ? 0 : act === 'sleeping' ? 0.035 : 0.06;
      bot.position.y = Math.sin(t * (act === 'sleeping' ? 0.9 : 1.6)) * bobAmp;
      let hx = 0, hy = 0, hz = 0;
      const gaze: [number, number] = F.look ? [...F.look] as [number, number] : [0, 0];
      const L = restL.clone(), R = restR.clone();
      book.visible = act === 'reading'; screen.visible = act === 'watching'; mug.visible = act === 'tea';
      zs.forEach(z => (z.visible = act === 'sleeping')); steam.forEach(s => (s.visible = act === 'tea'));
      bulb.visible = act === 'thinking' && (t % 8) > 5; qmark.visible = act === 'thinking' && (t % 8) <= 5;
      hearts.forEach(h => (h.visible = emo === 'love'));
      let mouthOpen = 0;

      if (act === 'sleeping') {
        hz = 0.22; hx = 0.18 + Math.sin(t * 0.9) * 0.03;
        zs.forEach((z, i) => { const k = ((t * 0.35 + i / 3) % 1); z.position.set(0.7 + k * 0.7, 0.9 + k * 1.1, 0.2); z.scale.setScalar(0.18 + k * 0.28); (z.material as THREE.SpriteMaterial).opacity = Math.sin(k * Math.PI); });
        L.set(-0.95, -1.15, 0.25); R.set(0.95, -1.15, 0.25);
        mouthOpen = 0.6 + Math.sin(t * 0.9) * 0.6;
      } else if (act === 'reading') {
        hx = 0.32; hy = Math.sin(t * 0.6) * 0.06;
        const line = (t * 0.5) % 1; gaze[0] = -0.6 + line * 1.2; gaze[1] = -0.75;
        const fl = (t % 7) / 7; flip.rotation.y = fl > 0.82 ? -Math.PI * Math.min(1, (fl - 0.82) / 0.14) : 0; flipPage.visible = fl > 0.82;
        L.set(-0.6, -1.0, 1.25); R.set(0.6, -1.0, 1.25);
        if ((t % 20) > 16) { gaze[0] = 0; gaze[1] = -0.2; }
      } else if (act === 'watching') {
        hy = 0.62; hx = 0.05; gaze[0] = 0.75; gaze[1] = -0.05;
        drawScreen(t);
        const phase = t % 14; if (phase > 9 && phase < 11.5) { mouthOpen = 1 + Math.sin(t * 18) * 0.8; }
        L.set(-0.9, -0.9, 0.6); R.set(0.95, -0.95, 0.7);
      } else if (act === 'tea') {
        const sip = (t % 6) / 6; const lift = sip > 0.55 && sip < 0.85 ? Math.sin(((sip - 0.55) / 0.3) * Math.PI) : 0;
        R.set(0.75 - lift * 0.35, -0.85 + lift * 0.45, 0.95 + lift * 0.35);
        mug.position.copy(R).add(v3.set(-0.05, 0.22, 0.05)); mug.rotation.z = lift * 0.7;
        hx = lift * -0.15; gaze[0] = 0.25; gaze[1] = -0.4 + lift * 0.3;
        steam.forEach((s, i) => { const k = (t * 0.45 + i / 4) % 1; s.position.set(mug.position.x + Math.sin(t * 2 + i) * 0.05, mug.position.y + 0.2 + k * 0.7, mug.position.z); s.scale.setScalar(0.12 + k * 0.25); (s.material as THREE.SpriteMaterial).opacity = (1 - k) * (lift ? 0.2 : 0.65); });
      } else if (act === 'thinking') {
        hz = -0.12; hx = -0.08; R.set(0.42, -0.98, 0.95);
        const lit = (t % 8) > 5; if (lit) { gaze[0] = 0; gaze[1] = 0.2; }
        bulb.position.set(0.55, 1.95 + Math.sin(t * 3) * 0.04, 0.2); qmark.position.set(0.6, 1.9 + Math.sin(t * 2) * 0.06, 0.2);
      } else if (act === 'wave') {
        R.set(1.2, 0.35 + Math.sin(t * 9) * 0.12, 0.45 + Math.sin(t * 9) * 0.1); hz = Math.sin(t * 4.5) * 0.08;
      } else if (P.followPointer !== false && now - pointer.at < 4000) {
        const px = Math.max(-1, Math.min(1, pointer.x)), py = Math.max(-1, Math.min(1, pointer.y));
        gaze[0] = px; gaze[1] = py; hy = px * 0.35; hx = -py * 0.18;
      } else if (!rm) {
        // idle: glance around now and then
        const g = Math.floor(t / 3.2); gaze[0] = Math.sin(g * 12.9898) * 0.6; gaze[1] = Math.cos(g * 78.233) * 0.35; hy = Math.sin(t * 0.4) * 0.15;
      }
      if (emo === 'love') hearts.forEach((h, i) => { const k = (t * 0.4 + i / 3) % 1; h.position.set(Math.sin(i * 2.1) * 0.9, 1.0 + k * 1.1, 0.3); (h.material as THREE.SpriteMaterial).opacity = Math.sin(k * Math.PI); });
      if (emo === 'sad' || emo === 'worried') hx += 0.12;
      if (emo === 'angry') hx += 0.05 + (rm ? 0 : Math.sin(t * 30) * 0.004);
      if (emo === 'surprised') bot.position.y += 0.06;

      const k = rm ? 1 : 0.08;
      head.rotation.x = lerp(head.rotation.x, hx, k); head.rotation.y = lerp(head.rotation.y, hy, k); head.rotation.z = lerp(head.rotation.z, hz, k);
      handL.position.lerp(L, rm ? 1 : 0.12); handR.position.lerp(R, rm ? 1 : 0.12);
      handL.position.y += rm ? 0 : Math.sin(t * 1.6 + 1) * 0.0015; handR.position.y += rm ? 0 : Math.sin(t * 1.6) * 0.0015;
      antennae.forEach((a, i) => { const s = i ? 1 : -1; a.rotation.z = -s * 0.32 + (rm ? 0 : Math.sin(t * 2.2 + i) * 0.06 - head.rotation.z * 0.4); a.rotation.x = rm ? 0 : Math.sin(t * 1.7 + i * 2) * 0.05 - head.rotation.x * 0.3; });
      shadow.scale.setScalar(1 - bot.position.y * 0.6);

      // face: blink + smooth gaze, redraw only when something visible changed
      if (now > nextBlink && !rm) { blinkUntil = now + 130; nextBlink = now + 2200 + Math.random() * 3800; }
      const blink = now < blinkUntil && act !== 'sleeping' ? 1 : 0;
      look[0] = lerp(look[0], gaze[0], 0.15); look[1] = lerp(look[1], gaze[1], 0.15);
      const sig = `${emo}|${blink}|${look[0].toFixed(2)}|${look[1].toFixed(2)}|${mouthOpen.toFixed(1)}`;
      if (sig !== faceSig) { faceSig = sig; drawFace(fctx, F, look, blink, mouthOpen); faceTex.needsUpdate = true; }

      renderer.render(scene, camera);
    }
    const onVis = () => { if (!document.hidden && visible && !raf) raf = requestAnimationFrame(tick); };
    document.addEventListener('visibilitychange', onVis);
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf); raf = 0; io.disconnect(); ro.disconnect(); controls.dispose();
      document.removeEventListener('visibilitychange', onVis); window.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointermove', onMove); el.removeEventListener('pointerdown', onDown); el.removeEventListener('pointerup', onUp);
      scene.traverse((o: any) => { o.geometry?.dispose?.(); const m = o.material; (Array.isArray(m) ? m : m ? [m] : []).forEach((x: any) => { x.map?.dispose?.(); x.dispose?.(); }); });
      renderer.dispose(); renderer.domElement.remove();
    };
  }, []);

  if (fail) return <div className={`dbot dbot-fallback ${p.className || ''}`}><img src="/mark.svg" alt={p.label || 'Dnyan AI'} /></div>;
  return <div ref={host} className={`dbot ${p.className || ''}`} role="img" aria-label={p.label || 'Dnyan AI, 3D'} />;
}
