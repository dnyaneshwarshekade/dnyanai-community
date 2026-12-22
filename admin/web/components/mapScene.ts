import * as THREE from 'three';
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { MapControls } from './MapTools';
import type { MapOptions } from '@/lib/mapGraph';

export function heat(count: number, max: number) {
  return new THREE.Color().setHSL(0.61 * (1 - Math.sqrt(count / Math.max(1, max))), 0.9, 0.6);
}

export function direction(curve: THREE.Curve<THREE.Vector3>, color: THREE.ColorRepresentation, size: number) {
  const cone = new THREE.Mesh(
    new THREE.ConeGeometry(size * 0.46, size, 8),
    new THREE.MeshBasicMaterial({ color, transparent: true }),
  );
  cone.position.copy(curve.getPointAt(0.72));
  cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), curve.getTangentAt(0.72));
  return cone;
}

export function sceneTools(
  name: string,
  tools: MapControls,
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  controls: OrbitControls,
  fit: () => void,
  moved: () => void,
) {
  const key = 'connection-camera-' + name;
  tools.camera.current = (action) => {
    if (action === 'fit') return fit();
    if (action === 'save') {
      localStorage.setItem(key, JSON.stringify([camera.position.toArray(), controls.target.toArray()]));
    } else if (action === 'restore') {
      const saved = JSON.parse(localStorage.getItem(key) || 'null');
      if (
        !Array.isArray(saved) ||
        saved.length !== 2 ||
        !saved.every((v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite))
      )
        throw Error('Save a view first');
      moved();
      camera.position.fromArray(saved[0]);
      controls.target.fromArray(saved[1]);
      controls.update();
    } else if (action === 'png') {
      renderer.render(scene, camera);
      renderer.domElement.toBlob((blob) => {
        if (!blob) return;
        const a = document.createElement('a');
        a.download = name + '-map.png';
        a.href = URL.createObjectURL(blob);
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      });
    } else {
      moved();
      camera.position
        .sub(controls.target)
        .multiplyScalar(action === 'in' ? 0.84 : 1.18)
        .add(controls.target);
      controls.update();
    }
  };
  let start = performance.now(),
    frames = 0,
    ratio = Math.min(devicePixelRatio, 2);
  return (quality: MapOptions['quality']) => {
    const now = performance.now();
    frames++;
    if (now - start > 1500) {
      const fps = (frames * 1000) / (now - start);
      if (fps < 40) ratio = Math.max(0.75, ratio - 0.25);
      if (fps > 56) ratio = Math.min(devicePixelRatio, 2, ratio + 0.25);
      frames = 0;
      start = now;
    }
    const next = quality === 'Adaptive' ? ratio : quality === 'Low' ? 1 : Math.min(devicePixelRatio, 2);
    if (next !== renderer.getPixelRatio()) renderer.setPixelRatio(next);
  };
}

// Project camera-facing sprites into normalized device coordinates in priority order.
export function placeLabels(camera: THREE.PerspectiveCamera, labels: THREE.Sprite[]) {
  const boxes: number[][] = [];
  const point = new THREE.Vector3();
  camera.updateMatrixWorld();
  for (const label of labels) {
    label.getWorldPosition(point).applyMatrix4(camera.matrixWorldInverse);
    const depth = -point.z;
    point.applyMatrix4(camera.projectionMatrix);
    const w = (label.scale.x * camera.projectionMatrix.elements[0]) / (2 * depth) + 0.006;
    const h = (label.scale.y * camera.projectionMatrix.elements[5]) / (2 * depth) + 0.006;
    const { x, y } = point;
    label.visible =
      depth > 0 &&
      Math.abs(x) + w < 1 &&
      Math.abs(y) + h < 1 &&
      !boxes.some(([a, b, c, d]) => Math.abs(x - a) < w + c && Math.abs(y - b) < h + d);
    if (label.visible) boxes.push([x, y, w, h]);
  }
}

export function trailOpacity(lastAt: string, now: number) {
  return 0.16 + 0.72 * Math.exp(-Math.max(0, now - Date.parse(lastAt)) / 3600000);
}

export function flowOverview(
  canvas: HTMLCanvasElement,
  items: Map<string, any>,
  pick: THREE.Object3D[],
  controls: OrbitControls,
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const extent = Math.max(10, ...pick.map((obj) => Math.abs(obj.position.y) + 1));
  const scale = 90 / extent;
  const point = (x: number, y: number, r: number, color: string) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(100 + x * scale, 100 - y * scale, r, 0, Math.PI * 2);
    ctx.fill();
  };
  ctx.clearRect(0, 0, 200, 200);
  point(-6.6, 0, 9, '#f97316');
  for (const obj of pick) if (obj.userData.kind === 'cat') point(obj.position.x, obj.position.y, 4, '#cbd5e1');
  for (const { orb, active, col } of items.values())
    point(orb.position.x, orb.position.y, active ? 7 : 4, active ? '#fff' : col);
  const center = controls.target;
  ctx.strokeStyle = '#fdba74';
  ctx.lineWidth = 2;
  ctx.strokeRect(90 + center.x * scale, 90 - center.y * scale, 20, 20);
}
