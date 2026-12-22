'use client';
// One full-canvas WebGL fragment shader, no libraries.
// Draws only while the canvas is on screen and the tab is visible, holds a still frame under
// prefers-reduced-motion, and does nothing at all if WebGL is unavailable.
import { useEffect, useRef, useState } from 'react';

const VERTEX = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}';

type Uniform = number | [number, number];

export function useShaderCanvas(fragment: string, uniforms: (seconds: number, width: number, height: number) => Record<string, Uniform>, { fps = 60, maxDpr = 1.5 } = {}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  const read = useRef(uniforms);
  read.current = uniforms;

  useEffect(() => {
    const canvas = ref.current;
    const gl = canvas?.getContext('webgl', { alpha: true, premultipliedAlpha: false, powerPreference: 'low-power' });
    if (!canvas || !gl) return;

    let program: WebGLProgram | null = null;
    let locations = new Map<string, WebGLUniformLocation | null>();
    const build = () => {
      const p = gl.createProgram()!;
      for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]] as const) {
        const s = gl.createShader(type)!;
        gl.shaderSource(s, source);
        gl.compileShader(s);
        gl.attachShader(p, s);
        gl.deleteShader(s);
      }
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { console.warn('fx shader:', gl.getProgramInfoLog(p)); return false; }
      gl.useProgram(p);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const at = gl.getAttribLocation(p, 'p');
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
      program = p;
      locations = new Map();
      return true;
    };
    if (!build()) return;
    setReady(true);

    const still = matchMedia('(prefers-reduced-motion: reduce)');
    let frame = 0, visible = false, last = 0;
    const start = performance.now();

    const draw = (now: number) => {
      if (!program || !canvas.width) return;
      gl.viewport(0, 0, canvas.width, canvas.height);
      const values = read.current(still.matches ? 8 : (now - start) / 1000, canvas.width, canvas.height);
      for (const [name, v] of Object.entries(values)) {
        if (!locations.has(name)) locations.set(name, gl.getUniformLocation(program, name));
        const at = locations.get(name)!;
        if (typeof v === 'number') gl.uniform1f(at, v); else gl.uniform2f(at, v[0], v[1]);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    const loop = (now: number) => {
      frame = 0;
      if (now - last >= 1000 / fps - 2) { last = now; draw(now); }
      play();
    };
    const play = () => { if (!frame && visible && !document.hidden && !still.matches) frame = requestAnimationFrame(loop); };
    const pause = () => { cancelAnimationFrame(frame); frame = 0; };
    const refresh = () => { pause(); if (visible && !document.hidden) { draw(performance.now()); play(); } };

    const size = new ResizeObserver(() => {
      const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
      canvas.width = Math.round(canvas.clientWidth * dpr);
      canvas.height = Math.round(canvas.clientHeight * dpr);
      refresh();
    });
    // also covers display:none (e.g. the background in light theme)
    const seen = new IntersectionObserver(([e]) => { visible = e.isIntersecting; refresh(); });
    const lost = (e: Event) => { e.preventDefault(); pause(); program = null; };
    const restored = () => { if (build()) refresh(); };
    size.observe(canvas);
    seen.observe(canvas);
    document.addEventListener('visibilitychange', refresh);
    still.addEventListener('change', refresh);
    canvas.addEventListener('webglcontextlost', lost);
    canvas.addEventListener('webglcontextrestored', restored);
    return () => {
      pause();
      size.disconnect();
      seen.disconnect();
      document.removeEventListener('visibilitychange', refresh);
      still.removeEventListener('change', refresh);
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', restored);
      if (program) gl.deleteProgram(program);
    };
  }, [fragment, fps, maxDpr]);

  return { ref, ready };
}
