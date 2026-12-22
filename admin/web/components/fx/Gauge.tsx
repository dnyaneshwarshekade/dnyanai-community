'use client';
// 270-degree dial for a 0-100 value. Colour follows --t from the parent (ok / warn / bad).

export default function Gauge({ pct, label }: { pct: number; label: string }) {
  const v = Math.max(0, Math.min(100, pct));
  return (
    <svg className="fx-gauge" viewBox="0 0 64 64" role="meter" aria-label={label} aria-valuenow={Math.round(v)} aria-valuemin={0} aria-valuemax={100}>
      <circle className="fx-g-ticks" cx="32" cy="32" r="30" pathLength={100} transform="rotate(135 32 32)" />
      <circle className="fx-g-track" cx="32" cy="32" r="24" pathLength={100} transform="rotate(135 32 32)" />
      <circle className="fx-g-fill" cx="32" cy="32" r="24" pathLength={100} transform="rotate(135 32 32)" style={{ strokeDasharray: `${v * 0.75} 100` }} />
      <g className="fx-g-needle" style={{ transform: `rotate(${135 + v * 2.7}deg)` }}><line x1="50" y1="32" x2="61" y2="32" /></g>
      <text x="32" y="33">{Math.round(v)}<tspan>%</tspan></text>
    </svg>
  );
}
