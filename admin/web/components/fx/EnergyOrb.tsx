'use client';
// Glowing energy sphere (ThreeUI "Energy Orb"). The star field around it is plain CSS.
import { NXA_ENERGY_ORB_CONFIGURABLE_FRAGMENT_SHADER as FRAGMENT } from './shaders';
import { useShaderCanvas } from './useShaderCanvas';
import { cx } from '@/lib/format';

export default function EnergyOrb() {
  const { ref, ready } = useShaderCanvas(FRAGMENT, (t, w, h) => ({
    uT: t, uR: [w, h], uSmokeScale: 1, uSmokeStrength: 1, uSmokeSpeed: 1, uHue: 0, uSaturation: 1, uGlow: 1,
  }), { fps: 30, maxDpr: 1 });
  return (
    <div className={cx('fx-orb', ready && 'on')} aria-hidden="true">
      <div className="fx-stars" />
      <canvas ref={ref} />
    </div>
  );
}
