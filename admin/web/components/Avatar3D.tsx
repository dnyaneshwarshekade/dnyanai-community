'use client';
// Dnyan AI avatar with a CSS 3D treatment: perspective tilt that follows the pointer, a slow float,
// a specular highlight and a ground shadow. `live` adds a pulsing glow (agents working).
// Pure CSS transforms, so it stays inside the CSP and costs nothing when idle; motion is off under prefers-reduced-motion.
import { useRef, type PointerEvent } from 'react';
import { cx } from '@/lib/format';

export default function Avatar3D({ size = 28, live = false, tilt = false, className, title = 'Dnyan AI' }: {
  size?: number | string; live?: boolean; tilt?: boolean; className?: string; title?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const move = (e: PointerEvent) => {
    if (!tilt || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - 0.5, y = (e.clientY - r.top) / r.height - 0.5;
    ref.current.style.setProperty('--rx', `${(-y * 28).toFixed(1)}deg`);
    ref.current.style.setProperty('--ry', `${(x * 32).toFixed(1)}deg`);
    ref.current.style.setProperty('--gx', `${(50 + x * 60).toFixed(0)}%`);
    ref.current.style.setProperty('--gy', `${(40 + y * 60).toFixed(0)}%`);
  };
  const leave = () => { ref.current?.style.setProperty('--rx', '0deg'); ref.current?.style.setProperty('--ry', '0deg'); };
  return (
    <span ref={ref} className={cx('av3d', live && 'live', tilt && 'tilt', className)} style={{ width: size, height: size }}
      onPointerMove={move} onPointerLeave={leave} role="img" aria-label={title} title={title}>
      <span className="av3d-glow" aria-hidden />
      <span className="av3d-body">
        <img src="/mark.svg" alt="" draggable={false} />
        <span className="av3d-shine" aria-hidden />
      </span>
      <span className="av3d-shadow" aria-hidden />
    </span>
  );
}
